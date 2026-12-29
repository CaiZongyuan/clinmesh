import {
CHANGESET_PREVIEW_BUDGET_MS,
CHANGESET_PREVIEW_DEGRADED_MESSAGE,
CLINICAL_PROPOSAL_ERROR_CODES,
previewClinicalChangesetSignInputSchema,
previewClinicalChangesetSignResponseSchema,
type ChangesetSignPreviewGroupResult,
type ChangesetSignPreviewIssue,
type PreviewClinicalChangesetSignInput,
type PreviewClinicalChangesetSignResponse
} from '@clinmesh/contracts/clinical-proposal'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
ExpectedVersionConflictError,
withChangesetTelemetryAsync,
type ActorContext
} from '../../../kernel/index.ts'
import {
  resolveChangesetDiagnosisSetPrimaryState,
} from '../../outpatient/ports.ts'
import {
assertEnabledSubjectKind,
computePreviewPayloadDigest,
hasAdoptedGroupContent
} from '../domain/changeset-rules.ts'
import {
type ClinicalChangesetGroupRow
} from '../infra/clinical-proposal-repository.ts'
import {
classifyPreviewExecutionError
} from './changeset-sign-errors.ts'
import { buildPrescriptionSplitPreview } from './prescription-changeset-split.ts'
import { buildOutpatientSameMedicationRefillWarnings, runStaticPrecheck } from './static-precheck.ts'

import type { ChangesetExecutionEngine } from './changeset-execution-engine.ts'
import {
ClinicalProposalContext,
PreviewBudgetExceededError,
conflictsWithNote,
previewDrafts,
signedNoteFields,
type ResolvedSubject
} from './service-context.ts'


export class ChangesetPreviewOrchestrator {
  readonly #ctx: ClinicalProposalContext
  readonly #engine: ChangesetExecutionEngine

  constructor(
    ctx: ClinicalProposalContext,
    engine: ChangesetExecutionEngine,
  ) {
    this.#ctx = ctx
    this.#engine = engine
  }

  async previewSign(input: {
    readonly context: ActorContext
    readonly body: PreviewClinicalChangesetSignInput
  }): Promise<PreviewClinicalChangesetSignResponse> {
    if (this.#ctx.planActions && this.#ctx.plans(input.context).selected(input.body)) {
      let stamp = this.#ctx.database.mainWriteStamp()
      const { result } = this.#ctx.database.withPreviewSnapshot(() => this.#ctx.commands.runSilentPreview(() => {
        const plans = this.#ctx.plans(input.context)
        const { preview } = plans.preview(input.body)
        plans.sign({ ...input.body, previewDigest: preview.payloadDigest }, randomUUID())
        return preview
      }))
      const nowMs = this.#ctx.testHooks?.nowMs ?? (() => performance.now())
      const publish = (preview: PreviewClinicalChangesetSignResponse) => {
        const previewJson = JSON.stringify(preview)
        const started = nowMs()
        return this.#ctx.commands.runInTransaction(() => {
          this.assertPreviewStamp(stamp)
          if (!this.#ctx.repository.saveLastPreview(input.context, { changesetId: preview.changesetId,
            expectedRev: preview.rev, previewJson, previewAt: preview.checkedAt })) throw this.#ctx.stalePreview()
          const elapsed = nowMs() - started
          if (elapsed > CHANGESET_PREVIEW_BUDGET_MS && !preview.degraded) {
            stamp = this.#ctx.database.mainWriteStamp()
            throw new PreviewBudgetExceededError(elapsed)
          }
          return preview
        })
      }
      try { return publish(result) } catch (error) {
        if (!(error instanceof PreviewBudgetExceededError)) throw error
        return publish(this.#ctx.plans(input.context).bindPreview(result, true))
      }
    }
    return this.runPreview(input, 'publish')
  }

  reportReview(context: ActorContext, subject: ResolvedSubject,
    plans: readonly { groupKind: string; group: ClinicalChangesetGroupRow }[]) {
    if (subject.subjectKind !== 'outpatient') return
    const first = plans.find(plan => ['clinical-note', 'prescription-sheet', 'medication-conclusion'].includes(plan.groupKind))
    if (!first) return
    const reports = this.#ctx.optional.diagnostics?.pendingSameVisitReview(context, subject.subjectId)
    if (reports?.length) return { groupId: first.group.group_id, reports }
  }

  async runPreview(input: {
    readonly context: ActorContext
    readonly body: PreviewClinicalChangesetSignInput
  }, mode: 'publish' | 'replay' | 'replay-degraded'): Promise<PreviewClinicalChangesetSignResponse> {
    const parsed = previewClinicalChangesetSignInputSchema.parse(input.body)
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)
    this.#ctx.assertSigningDoctorActor(input.context)

    return withChangesetTelemetryAsync(
      this.#ctx.telemetry,
      {
        stage: 'preview',
        subjectKind,
        groupCount: parsed.selectedGroupIds.length,
        workspaceId: input.context.workspaceId,
        epoch: input.context.epoch,
      },
      async (recordMeta) => this.#ctx.serializeWorkspacePreview(input.context.workspaceId, async () => {
        await this.#ctx.testHooks?.onPreviewEnterWorkspaceLock?.(input.context.workspaceId)
        let stamp = this.#ctx.database.mainWriteStamp()
        const subject = this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')

        const loaded = this.#engine.loadAndValidateSelectedGroupsForSign(
          input.context,
          subject,
          parsed.expectedRev,
          parsed.selectedGroupIds,
        )
        const outpatientBaseline = this.#ctx.readOutpatientBaselineIfNeeded(input.context, subject)
        const inpatientBaseline = this.#ctx.readInpatientBaselineIfNeeded(input.context, subject)
        const orderedPlans = await this.#engine.buildSignExecutionPlans(
          subject,
          loaded.selectedGroups,
          outpatientBaseline,
        )
        const telemetryGroupKind = orderedPlans.length === 1 ? orderedPlans[0]!.groupKind : 'batch'
        recordMeta({
          outcome: 'error',
          changesetId: loaded.changeset.changeset_id,
          groupKind: telemetryGroupKind,
          groupCount: orderedPlans.length,
        })
        this.#engine.assertOutpatientSignPrerequisites(subject, orderedPlans, outpatientBaseline)

        const initialExpectedVersions = this.#engine.resolveInitialExpectedVersions(
          outpatientBaseline,
          inpatientBaseline,
        )
        for (const [reference, expectedVersion] of Object.entries(parsed.expectedVersions ?? {})) {
          const currentVersion = initialExpectedVersions[reference]
          if (currentVersion !== expectedVersion) {
            throw new ExpectedVersionConflictError(
              `资源 ${reference} 与当前签批基线不一致，请刷新后重新预演`,
              { reference, expectedVersion, ...(currentVersion === undefined ? {} : { currentVersion }) },
            )
          }
        }
        const preparedByGroupId = await this.#engine.prepareAsyncGroupContexts(
          input.context,
          subject,
          orderedPlans,
        )
        const reportReview = this.reportReview(input.context, subject, orderedPlans)
        const review = reportReview && await this.#ctx.optional.diagnostics!.prepareSameVisitReview(
          input.context, subject.subjectId, reportReview.reports)
        const checkedAt = this.#ctx.currentTime(input.context)

        // 统计本批之外仍未签批的住院医嘱草稿数，用于出院医嘱预演提示
        const selectedGroupIdSet = new Set(orderedPlans.map(plan => plan.group.group_id))
        const remainingUnsignedInpatientOrderDrafts = subject.subjectKind === 'inpatient'
          ? loaded.allGroups.filter(
              group => group.group_kind === 'inpatient-order'
                && group.status === 'draft'
                && !selectedGroupIdSet.has(group.group_id),
            ).length
          : 0
        const unsignedOrderDraftWarningIssue: ChangesetSignPreviewIssue | undefined = remainingUnsignedInpatientOrderDrafts > 0
          ? {
              severity: 'warning',
              code: 'INPATIENT_UNSIGNED_ORDER_DRAFTS_REMAINING',
              message: `当前住院仍有 ${remainingUnsignedInpatientOrderDrafts} 条未签批的住院医嘱草稿，请确认是否继续开立出院医嘱；患者离院时未签批草稿将自动丢弃`,
              overridable: true,
              source: 'domain',
            }
          : undefined

        const activeOutpatientMedications = subject.subjectKind === 'outpatient'
          && orderedPlans.some(plan => plan.groupKind === 'prescription-sheet')
          ? this.#ctx.optional.pharmacy?.listActiveOutpatientPrescriptionMedications?.(input.context, subject.subjectId)
          : undefined

        const resolvePrescriptionSplit = (plan: (typeof orderedPlans)[number]) => (
          subject.subjectKind === 'outpatient' && plan.groupKind === 'prescription-sheet'
            ? buildPrescriptionSplitPreview(
                plan.payload,
                catalogItemId => this.#ctx.optional.referenceData?.medicationById(input.context, catalogItemId) !== undefined,
              )
            : undefined
        )

        const buildStaticPreviewForPlan = (
          plan: (typeof orderedPlans)[number],
          mode: 'static' | 'degraded',
        ): ChangesetSignPreviewGroupResult => {
          const unadoptedCount = previewDrafts(plan.group).length
          const prescriptionSplit = resolvePrescriptionSplit(plan)
          if (!hasAdoptedGroupContent(plan.groupKind, plan.payload)) {
            return {
              groupId: plan.group.group_id,
              groupKind: plan.groupKind,
              investigationKind: plan.group.investigation_kind,
              orderAction: plan.group.order_action,
              stepNo: plan.stepNo,
              executionBinding: plan.executionBinding,
              catalogOperationId: plan.catalogOperationId,
              commandOperation: plan.commandOperation,
              payloadSha256: plan.payloadSha256,
              status: 'blocked',
              issues: [{
                severity: 'hard-block',
                code: CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NO_ADOPTED_CONTENT,
                message: '该组尚无已采纳的医生内容，未采纳的智能体草稿不会参与签批',
                overridable: false,
                source: 'domain',
              }],
              unadoptedAgentDraftCount: unadoptedCount,
            }
          }
          const staticCheck = runStaticPrecheck({
            context: input.context,
            cds: this.#ctx.optional.cds,
            activeOutpatientMedications,
            subject: {
              subjectKind: subject.subjectKind,
              subjectId: subject.subjectId,
              patientId: subject.patientId,
              asOf: checkedAt,
            },
            groupKind: plan.groupKind,
            investigationKind: plan.group.investigation_kind,
            orderAction: plan.group.order_action,
            candidatePayload: plan.payload,
          })
          const issues: ChangesetSignPreviewIssue[] = staticCheck.issues.map(issue => ({
            severity: issue.severity,
            code: issue.code,
            message: issue.message,
            ...(issue.fieldPath === undefined ? {} : { fieldPath: issue.fieldPath }),
            overridable: issue.severity === 'warning' && issue.code !== 'PRESCRIPTION_SAME_MEDICATION_REFILL',
            source: issue.source,
          }))
          if (
            subject.subjectKind === 'outpatient'
            && plan.groupKind === 'prescription-sheet'
            && outpatientBaseline?.hasDefinitivePrimaryDiagnosis !== undefined
          ) {
            const diagnosisSetPlan = orderedPlans.find(candidate => candidate.groupKind === 'diagnosis-set')
            const effectivePrimaryState: 'missing' | 'preliminary' | 'confirmed' = diagnosisSetPlan !== undefined
              ? resolveChangesetDiagnosisSetPrimaryState(
                  diagnosisSetPlan.payload,
                  outpatientBaseline.requiresSameVisitReview === true,
                )
              : outpatientBaseline.hasDefinitivePrimaryDiagnosis
                ? 'confirmed'
                : outpatientBaseline.hasConfirmedPrimaryDiagnosis
                  ? 'preliminary'
                  : 'missing'
            if (effectivePrimaryState !== 'confirmed') {
              issues.push({
                severity: 'hard-block',
                code: 'DIAGNOSIS_UNCONFIRMED',
                message: effectivePrimaryState === 'preliminary' ? '主诊断仍为初步' : '确认用药结论前须有已确认的主诊断。',
                overridable: false,
                source: 'domain',
              })
            }
          }
          if (plan.groupKind === 'inpatient-discharge' && unsignedOrderDraftWarningIssue !== undefined) {
            issues.push(unsignedOrderDraftWarningIssue)
          }
          const hasHardBlock = issues.some(issue => issue.severity === 'hard-block')
          const hasWarning = issues.some(issue => issue.severity === 'warning')
          return {
            groupId: plan.group.group_id,
            groupKind: plan.groupKind,
            investigationKind: plan.group.investigation_kind,
            orderAction: plan.group.order_action,
            stepNo: plan.stepNo,
            executionBinding: plan.executionBinding,
            catalogOperationId: plan.catalogOperationId,
            commandOperation: plan.commandOperation,
            payloadSha256: plan.payloadSha256,
            status: hasHardBlock
              ? 'blocked'
              : mode === 'degraded'
                ? 'degraded'
                : hasWarning
                  ? 'warning'
                  : 'ready',
            issues,
            unadoptedAgentDraftCount: unadoptedCount,
            ...(prescriptionSplit === undefined ? {} : { prescriptionSplit }),
          }
        }

        // 走 external-write-port 或 structured-directive 的组不参与写事务内真实命令预演，在事务外仅做静态预检与前序门禁检查（A3 / A6）
        const nonInternalResults = new Map<string, ChangesetSignPreviewGroupResult>()
        for (const plan of orderedPlans) {
          if (plan.executionBinding !== 'internal-command') {
            nonInternalResults.set(plan.group.group_id, buildStaticPreviewForPlan(plan, 'static'))
          }
        }
        const internalPlans = orderedPlans.filter(plan => plan.executionBinding === 'internal-command')

        let groupResults: ChangesetSignPreviewGroupResult[]
        if (internalPlans.length === 0) {
          groupResults = orderedPlans.map(plan => nonInternalResults.get(plan.group.group_id)!)
        } else {
          const runGroups = () => {
            const workingVersions: Record<string, string> = { ...initialExpectedVersions }
            const internalResultsById = new Map<string, ChangesetSignPreviewGroupResult>()

            for (let index = 0; index < internalPlans.length; index += 1) {
              const plan = internalPlans[index]!
              this.#ctx.testHooks?.onPreviewGroupStart?.({
                changesetId: loaded.changeset.changeset_id,
                groupId: plan.group.group_id,
                groupKind: plan.groupKind,
                index,
              })

              const unadoptedCount = previewDrafts(plan.group).length
              const prescriptionSplit = resolvePrescriptionSplit(plan)
              if (!hasAdoptedGroupContent(plan.groupKind, plan.payload)) {
                internalResultsById.set(plan.group.group_id, {
                  groupId: plan.group.group_id,
                  groupKind: plan.groupKind,
                  investigationKind: plan.group.investigation_kind,
                  orderAction: plan.group.order_action,
                  stepNo: plan.stepNo,
                  executionBinding: plan.executionBinding,
                  catalogOperationId: plan.catalogOperationId,
                  commandOperation: plan.commandOperation,
                  payloadSha256: plan.payloadSha256,
                  status: 'blocked',
                  issues: [{
                    severity: 'hard-block',
                    code: CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NO_ADOPTED_CONTENT,
                    message: '该组尚无已采纳的医生内容，未采纳的智能体草稿不会参与签批',
                    overridable: false,
                    source: 'domain',
                  }],
                  unadoptedAgentDraftCount: unadoptedCount,
                })
                continue
              }

              try {
                const execResult = this.#ctx.commands.runInTransaction(() => (
                  this.#engine.executeInternalGroup({
                    review: reportReview?.groupId === plan.group.group_id ? review : undefined,
                    context: input.context,
                    subject,
                    outpatientBaseline,
                    inpatientBaseline,
                    plan,
                    expectedVersions: workingVersions,
                    idempotencyKey: `preview:${loaded.changeset.changeset_id}:g${plan.group.group_id}:r${loaded.changeset.rev}`,
                    prepared: preparedByGroupId.get(plan.group.group_id),
                    draftingAgentActorIds: [],
                    isPreview: true,
                  })
                ))
                // 仅在前一组成功时将其产生/更新的资源版本传导给后续组，绝不盲读库中最新版本
                Object.assign(workingVersions, execResult.updatedVersions)
                const extraIssues: ChangesetSignPreviewIssue[] = []
                if (plan.groupKind === 'inpatient-discharge' && unsignedOrderDraftWarningIssue !== undefined) {
                  extraIssues.push(unsignedOrderDraftWarningIssue)
                }
                if (subject.subjectKind === 'outpatient' && plan.groupKind === 'prescription-sheet') {
                  extraIssues.push(...buildOutpatientSameMedicationRefillWarnings(plan.payload, activeOutpatientMedications))
                }
                internalResultsById.set(plan.group.group_id, {
                  groupId: plan.group.group_id,
                  groupKind: plan.groupKind,
                  investigationKind: plan.group.investigation_kind,
                  orderAction: plan.group.order_action,
                  stepNo: plan.stepNo,
                  executionBinding: plan.executionBinding,
                  catalogOperationId: execResult.catalogOperationId,
                  commandOperation: execResult.commandOperation,
                  payloadSha256: plan.payloadSha256,
                  status: extraIssues.length > 0 ? 'warning' : 'ready',
                  issues: extraIssues,
                  unadoptedAgentDraftCount: unadoptedCount,
                  ...(prescriptionSplit === undefined ? {} : { prescriptionSplit }),
                })
              } catch (error) {
                const classified = classifyPreviewExecutionError(error, plan)
                if (classified.rethrow) throw error
                const issues: ChangesetSignPreviewIssue[] = [...classified.issues]
                if (plan.groupKind === 'inpatient-discharge' && unsignedOrderDraftWarningIssue !== undefined) {
                  issues.push(unsignedOrderDraftWarningIssue)
                }
                const hasHardBlock = issues.some(issue => issue.severity === 'hard-block')
                internalResultsById.set(plan.group.group_id, {
                  groupId: plan.group.group_id,
                  groupKind: plan.groupKind,
                  investigationKind: plan.group.investigation_kind,
                  orderAction: plan.group.order_action,
                  stepNo: plan.stepNo,
                  executionBinding: plan.executionBinding,
                  catalogOperationId: plan.catalogOperationId,
                  commandOperation: plan.commandOperation,
                  payloadSha256: plan.payloadSha256,
                  status: hasHardBlock ? 'blocked' : 'warning',
                  issues,
                  unadoptedAgentDraftCount: unadoptedCount,
                  ...(prescriptionSplit === undefined ? {} : { prescriptionSplit }),
                })
              }

            }
            return internalResultsById
          }
          const silentOutcome = this.#ctx.database.withPreviewSnapshot(() => this.#ctx.commands.runSilentPreview(runGroups))
          groupResults = orderedPlans.map(plan => (
            plan.executionBinding === 'internal-command'
              ? silentOutcome.result.get(plan.group.group_id)!
              : nonInternalResults.get(plan.group.group_id)!
          ))
        }

        for (const plan of orderedPlans) {
          if (plan.groupKind !== 'clinical-note') continue
          const signed = signedNoteFields(outpatientBaseline)
          const result = groupResults.find(group => group.groupId === plan.group.group_id)!
          for (const draft of previewDrafts(plan.group)) {
            if (!conflictsWithNote(plan.group, plan.payload, draft, signed)) continue
            result.status = 'blocked'
            result.issues.push({
              severity: 'hard-block', code: 'CLINICAL_NOTE_DRAFT_CONFLICT',
              message: '病历起草与医生原文冲突，请先选择替换或保留',
              fieldPath: draft.fieldPath, overridable: false, source: 'domain',
            })
          }
        }

        const buildResult = (degraded: boolean) => {
          const hasAnyHardBlock = groupResults.some(
            group => group.issues.some(issue => issue.severity === 'hard-block'),
          )
          const hasAnyIssue = groupResults.some(group => group.issues.length > 0)
          const totalUnadoptedDrafts = loaded.allGroups
            .filter(group => group.status === 'draft')
            .reduce((sum, group) => sum + previewDrafts(group).length, 0)

          const hasPrescriptionSplit = groupResults.some(
            group => (group.prescriptionSplit?.prescriptionCount ?? 0) > 1,
          )
          const result = {
            changesetId: loaded.changeset.changeset_id,
            subjectKind: subject.subjectKind,
            subjectId: subject.subjectId,
            rev: loaded.changeset.rev,
            selectedGroupIds: orderedPlans.map(plan => plan.group.group_id),
            expectedVersions: initialExpectedVersions,
            canSign: !hasAnyHardBlock,
            degraded,
            degradedMessage: degraded ? CHANGESET_PREVIEW_DEGRADED_MESSAGE : null,
            ...(reportReview ? { reportReview } : {}),
            requiresSummaryConfirmation: !!reportReview || orderedPlans.length > 1 || hasPrescriptionSplit || hasAnyIssue || degraded,
            unadoptedAgentDraftCount: totalUnadoptedDrafts,
            checkedAt,
            groups: groupResults,
          }
          return previewClinicalChangesetSignResponseSchema.parse({
            ...result,
            payloadDigest: computePreviewPayloadDigest(result.rev, orderedPlans, result),
          })
        }

        // 从申请主库写锁计至提交前；COMMIT 耗时只能纳入基准，不能事后回滚。
        const changesetId = loaded.changeset.changeset_id
        const nowMs = this.#ctx.testHooks?.nowMs ?? (() => performance.now())
        const publish = (preview: PreviewClinicalChangesetSignResponse) => {
          const previewJson = JSON.stringify(preview)
          const started = nowMs()
          this.#ctx.latestPreview = this.#ctx.commands.runInTransaction(() => {
            this.assertPreviewStamp(stamp)
            for (const group of loaded.selectedGroups) this.#ctx.assertGroupAllowed(group)
            if (!this.#ctx.repository.saveLastPreview(input.context, {
              changesetId,
              expectedRev: loaded.changeset.rev,
              previewJson,
              previewAt: checkedAt,
            })) throw this.#ctx.stalePreview()
            const saved = { changesetId, stamp: this.#ctx.database.mainWriteStamp() }
            const lockMs = nowMs() - started
            if (lockMs > CHANGESET_PREVIEW_BUDGET_MS && !preview.degraded) {
              // ROLLBACK 不回退 total_changes()，回滚后仍比较这次写入后的序号。
              stamp = saved.stamp
              throw new PreviewBudgetExceededError(lockMs)
            }
            return saved
          })
        }
        const buildDegradedResult = () => {
          groupResults = orderedPlans.map((plan, index) => {
            const complete = groupResults[index]!
            if (plan.executionBinding !== 'internal-command') return complete
            const fallback = buildStaticPreviewForPlan(plan, 'degraded')
            const issues = [...fallback.issues, ...complete.issues.filter(issue =>
              !fallback.issues.some(other => isDeepStrictEqual(other, issue)),
            )]
            return {
              ...fallback,
              issues,
              status: issues.some(issue => issue.severity === 'hard-block') ? 'blocked' : 'degraded',
            }
          })
          return buildResult(true)
        }
        let previewResult = mode === 'replay-degraded' ? buildDegradedResult() : buildResult(false)
        if (mode === 'publish') {
          try {
            publish(previewResult)
          } catch (error) {
            if (!(error instanceof PreviewBudgetExceededError)) throw error
            previewResult = buildDegradedResult()
            publish(previewResult)
          }
        }
        const { degraded } = previewResult
        const hasAnyHardBlock = !previewResult.canSign
        const hasAnyIssue = groupResults.some(group => group.issues.length > 0)
        recordMeta({
          outcome: degraded ? 'degraded' : hasAnyHardBlock ? 'blocked' : hasAnyIssue ? 'warning' : 'ready',
          changesetId: loaded.changeset.changeset_id,
          groupKind: telemetryGroupKind,
          groupCount: orderedPlans.length,
          degraded,
        })
        return previewResult
      }),
    )
  }


  assertPreviewStamp(stamp: string): void {
    if (stamp !== this.#ctx.database.mainWriteStamp()) throw this.#ctx.stalePreview()
  }

  // ── Operation 7: clinical-changeset.sign ──────────────────────────────

}
