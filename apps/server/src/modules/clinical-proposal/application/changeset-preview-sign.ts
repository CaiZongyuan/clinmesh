import {
CHANGESET_PREVIEW_BUDGET_MS,
CHANGESET_PREVIEW_DEGRADED_MESSAGE,
CHANGESET_SAGA_DEFINITION_VERSION,
CLINICAL_PROPOSAL_ERROR_CODES,
clinicalChangesetSignPreviewResultSchema,
previewClinicalChangesetSignInputSchema,
previewClinicalChangesetSignResponseSchema,
signClinicalChangesetDataSchema,
signClinicalChangesetInputSchema,
type ChangesetSignGroupOutcome,
type ChangesetSignPreviewGroupResult,
type ChangesetSignPreviewIssue,
type ClinicalDirectiveKind,
type PreviewClinicalChangesetSignInput,
type PreviewClinicalChangesetSignResponse,
type SignClinicalChangesetInput,
type SignClinicalChangesetResponse
} from '@clinmesh/contracts/clinical-proposal'
import { type ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { v7 as uuidv7 } from 'uuid'
import {
ExpectedVersionConflictError,
resolveActorKind,
withChangesetTelemetry,
withChangesetTelemetryAsync,
type ActorContext,
type CommandEffect
} from '../../../kernel/index.ts'
import {
assertEnabledSubjectKind,
computePreviewPayloadDigest,
hasAdoptedGroupContent,
resolveChangesetAttentionReason
} from '../domain/changeset-rules.ts'
import { ChangesetSignHardBlockError,ClinicalProposalError } from '../domain/errors.ts'
import {
type ClinicalChangesetGroupRow,
type ClinicalChangesetRow
} from '../infra/clinical-proposal-repository.ts'
import {
classifyPreviewExecutionError,
isHardSafetyBlockError,
summarizeSignGroupError,
} from './changeset-sign-errors.ts'
import { runStaticPrecheck } from './static-precheck.ts'

import type { ChangesetExecutionEngine } from './changeset-execution-engine.ts'
import type { ChangesetProjectionService } from './changeset-projection.ts'
import {
ClinicalProposalContext,
PreviewBudgetExceededError,
StaleExternalLeaseError,
conflictsWithNote,
previewDrafts,
projectExternalDownstreamStatus,
signedNoteFields,
type ResolvedSubject
} from './service-context.ts'

export class ChangesetPreviewSignOrchestrator {
  readonly #ctx: ClinicalProposalContext
  readonly #projection: ChangesetProjectionService
  readonly #engine: ChangesetExecutionEngine

  constructor(
    ctx: ClinicalProposalContext,
    projection: ChangesetProjectionService,
    engine: ChangesetExecutionEngine,
  ) {
    this.#ctx = ctx
    this.#projection = projection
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

        const buildStaticPreviewForPlan = (
          plan: (typeof orderedPlans)[number],
          mode: 'static' | 'degraded',
        ): ChangesetSignPreviewGroupResult => {
          const unadoptedCount = previewDrafts(plan.group).length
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
            overridable: issue.severity === 'warning',
            source: issue.source,
          }))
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
            requiresSummaryConfirmation: !!reportReview || orderedPlans.length > 1 || hasAnyIssue || degraded,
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

  async sign(input: {
    readonly context: ActorContext
    readonly body: SignClinicalChangesetInput
    readonly idempotencyKey: string
  }): Promise<SignClinicalChangesetResponse> {
    const parsed = signClinicalChangesetInputSchema.parse(input.body)
    if (this.#ctx.planActions && this.#ctx.plans(input.context).selected(parsed)) {
      const { context, idempotencyKey } = input
      const plans = this.#ctx.plans(context)
      return this.#ctx.commands.execute({ context, idempotencyKey, input: parsed, operation: 'clinical-changeset.sign', contextRequirement: 'current',
        expectedVersions: {}, dataSchema: signClinicalChangesetDataSchema, authorize: plans.human, beforeReplay: plans.human }, () => {
        const { group, effects, runId } = plans.sign(parsed, idempotencyKey)
        this.#ctx.commands.recordAuditEventInCurrentTransaction(context, 'longitudinal.action.apply',
          { runId, payloadDigest: parsed.previewDigest, effects }, 'success', { entityReference: `ClinicalChangesetGroup/${group.group_id}` })
        return { data: { runId, outcome: 'committed' as const, groups: [this.#projection.toSignGroupOutcome(group)],
          changeset: this.#projection.loadChangesetViewOrThrow(context, parsed.subjectKind, parsed.subjectId) }, effects }
      })
    }
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)
    this.#ctx.assertSigningDoctorActor(input.context)

    // 若同幂等键已有已提交回执则直接重放（先于当前主体写权限校验，以便交接或转科后仍可取回已提交回执）
    const replayed = this.#ctx.commands.replayIfExists({
      context: input.context,
      dataSchema: signClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.sign',
    })
    if (replayed !== null) return replayed

    const freezeStamp = this.#ctx.database.mainWriteStamp()
    const subject = this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')

    const practitionerRoleId = input.context.practitionerRoleId!
    const loaded = this.#engine.loadAndValidateSelectedGroupsForSign(
      input.context,
      subject,
      parsed.expectedRev,
      parsed.selectedGroupIds,
      { mapRevConflictToPreviewStale: true },
    )

    // 存在 failed 或对账冻结（ambiguous / frozen）组时拒绝发起新的签批；仅因 downstream-returned 不拒绝
    const unresolvedAttentionGroup = loaded.allGroups.find(
      group => group.status === 'failed' || group.status === 'ambiguous' || group.reconciliation_state === 'frozen',
    )
    if (unresolvedAttentionGroup !== undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_ATTENTION_REQUIRED,
        `待签批变更存在未处理的异常或冻结组（${unresolvedAttentionGroup.group_id}, status=${unresolvedAttentionGroup.status}），须先恢复处理后再签批`,
        409,
        { groupId: unresolvedAttentionGroup.group_id, status: unresolvedAttentionGroup.status },
      )
    }

    const outpatientBaseline = this.#ctx.readOutpatientBaselineIfNeeded(input.context, subject)
    const inpatientBaseline = this.#ctx.readInpatientBaselineIfNeeded(input.context, subject)
    const orderedPlans = await this.#engine.buildSignExecutionPlans(
      subject,
      loaded.selectedGroups,
      outpatientBaseline,
    )
    this.#engine.assertOutpatientSignPrerequisites(subject, orderedPlans, outpatientBaseline)

    const validatedPreview = (row: ClinicalChangesetRow) => {
      const preview = row.last_preview_json === null
        ? undefined
        : clinicalChangesetSignPreviewResultSchema.parse(JSON.parse(row.last_preview_json))
      const currentDigest = preview === undefined
        ? undefined
        : computePreviewPayloadDigest(row.rev, orderedPlans, preview)
      if (
        preview === undefined
        || row.rev !== parsed.expectedRev
        || row.last_preview_rev !== row.rev
        || preview.rev !== row.rev
        || preview.payloadDigest !== parsed.previewDigest
        || currentDigest !== parsed.previewDigest
        || (parsed.expectedVersions !== undefined && !isDeepStrictEqual(parsed.expectedVersions, preview.expectedVersions))
      ) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_PREVIEW_STALE,
          '待签批变更修订号、所选组内容或期望版本与最近一次签批预演不一致，请重新预演后再签批',
          409,
          {
            currentDigest,
            currentRev: row.rev,
            lastPreviewRev: row.last_preview_rev,
            providedDigest: parsed.previewDigest,
          },
        )
      }
      return preview
    }
    const persistedPreview = validatedPreview(loaded.changeset)
    const reportReview = this.reportReview(input.context, subject, orderedPlans)
    if (!isDeepStrictEqual(reportReview, persistedPreview.reportReview)
      || Boolean(reportReview) !== Boolean(parsed.confirmReportReview)) throw this.#ctx.stalePreview()
    const review = reportReview && await this.#ctx.optional.diagnostics!.prepareSameVisitReview(
      input.context, subject.subjectId, reportReview.reports)

    // 检查是否存在空医生内容（仅未采纳草稿不参与签批）
    for (const plan of orderedPlans) {
      if (!hasAdoptedGroupContent(plan.groupKind, plan.payload)) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NO_ADOPTED_CONTENT,
          `组 "${plan.group.group_id}" 尚无已采纳的医生内容，未采纳的智能体草稿不会参与签批`,
          409,
          { groupId: plan.group.group_id },
        )
      }
    }

    const assertNoHardBlock = (preview: typeof persistedPreview) => {
      for (const previewGroup of preview.groups) {
        const hardBlock = previewGroup.issues.find(
          issue => issue.severity === 'hard-block' && !issue.overridable,
        )
        if (hardBlock !== undefined) {
          const medicationCatalogItemIds = hardBlock.code === 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED'
            ? (() => {
                const plan = orderedPlans.find(item => item.group.group_id === previewGroup.groupId)
                const items = Array.isArray(plan?.payload.items) ? plan.payload.items : []
                const rowIds = new Set(
                  previewGroup.issues
                    .filter(issue => issue.code === 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED' && typeof issue.fieldPath === 'string')
                    .map(issue => /^prescription\.items\[([^\]]+)\]$/.exec(issue.fieldPath!)?.[1])
                    .filter((id): id is string => id !== undefined),
                )
                return items
                  .filter((item): item is { rowId: string; catalogItemId: string } => (
                    item !== null
                    && typeof item === 'object'
                    && typeof (item as { rowId?: unknown }).rowId === 'string'
                    && rowIds.has((item as { rowId: string }).rowId)
                    && typeof (item as { catalogItemId?: unknown }).catalogItemId === 'string'
                    && (item as { catalogItemId: string }).catalogItemId.length > 0
                  ))
                  .map(item => item.catalogItemId)
              })()
            : undefined
          throw new ChangesetSignHardBlockError(
            hardBlock.code,
            hardBlock.message,
            {
              groupId: previewGroup.groupId,
              overridable: false,
              ...(medicationCatalogItemIds && medicationCatalogItemIds.length > 0
                ? { medicationCatalogItemIds }
                : {}),
            },
          )
        }
      }
    }
    assertNoHardBlock(persistedPreview)

    const initialExpectedVersions = persistedPreview.expectedVersions
    // 其他就诊写入、重启等使连接级序号失效。只重跑一次，不能覆盖医生看到的预演。
    const matchesPublishedStamp = (stamp: string) => this.#ctx.latestPreview?.changesetId === loaded.changeset.changeset_id
      && this.#ctx.latestPreview.stamp === stamp
    const equivalentPreview = (preview: typeof persistedPreview) =>
      isDeepStrictEqual({ ...preview, checkedAt: persistedPreview.checkedAt }, persistedPreview)
    if (!matchesPublishedStamp(freezeStamp)) {
      this.#ctx.assertExpectedVersionsCurrent(input.context, subject, initialExpectedVersions)
      const fresh = await this.runPreview({
        context: input.context,
        body: {
          subjectKind,
          subjectId: subject.subjectId,
          expectedRev: parsed.expectedRev,
          selectedGroupIds: parsed.selectedGroupIds,
        },
      }, persistedPreview.degraded ? 'replay-degraded' : 'replay')
      if (!equivalentPreview(fresh)) {
        if (this.#ctx.testHooks?.onBeforeClearMatchingPreview) await this.#ctx.testHooks.onBeforeClearMatchingPreview()
        this.#ctx.repository.clearMatchingPreview(input.context, loaded.changeset)
        assertNoHardBlock(fresh)
        throw this.#ctx.stalePreview()
      }
    }
    const preparedByGroupId = await this.#engine.prepareAsyncGroupContexts(
      input.context,
      subject,
      orderedPlans,
    )

    const overridesByGroupId = new Map<string, ClinicalOverrideInput>()
    for (const item of parsed.groupOverrides ?? []) {
      overridesByGroupId.set(item.groupId, item.override)
    }

    const draftingAgentsByGroupId = new Map<string, readonly string[]>()
    for (const plan of orderedPlans) {
      draftingAgentsByGroupId.set(
        plan.group.group_id,
        this.#engine.resolveDraftingAgentActorIds(
          input.context,
          loaded.changeset.changeset_id,
          plan.group.group_id,
          loaded.allGroups,
        ),
      )
    }

    if (this.#ctx.testHooks?.onBeforeFreeze) await this.#ctx.testHooks.onBeforeFreeze()
    const runId = uuidv7()
    const frozenAt = this.#ctx.currentTime(input.context)
    const frozenActingContextJson = JSON.stringify({
      actorId: input.context.actorId,
      actorKind: resolveActorKind(input.context),
      organizationId: input.context.organizationId ?? null,
      practitionerId: input.context.practitionerId ?? null,
      practitionerRoleId,
      roleCode: input.context.roleCode,
    })

    // 短事务冻结每个所选组快照并将变更置为 executing（建立语义锁）
    withChangesetTelemetry(
      this.#ctx.telemetry,
      {
        stage: 'freeze',
        changesetId: loaded.changeset.changeset_id,
        runId,
        subjectKind: subject.subjectKind,
        groupKind: orderedPlans.length === 1 ? orderedPlans[0]!.groupKind : 'batch',
        groupCount: orderedPlans.length,
        workspaceId: input.context.workspaceId,
        epoch: input.context.epoch,
      },
      (recordMeta) => {
        this.#ctx.commands.runInTransaction(() => {
          const currentChangeset = this.#ctx.repository.findOpenChangesetBySubject(
            input.context,
            subject.subjectKind,
            subject.subjectId,
          )
          if (currentChangeset === undefined) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
              '待签批变更不存在或已关闭',
              404,
            )
          }
          if (currentChangeset.status === 'executing') {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
              '待签批变更正在签批执行中，拒绝并发签批',
              409,
            )
          }
          const currentGroups = this.#ctx.repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
          for (const group of currentGroups) {
            if (parsed.selectedGroupIds.includes(group.group_id)) this.#ctx.assertGroupAllowed(group)
          }
          const blockingGroup = currentGroups.find(
            group => group.status === 'failed' || group.status === 'ambiguous' || group.reconciliation_state === 'frozen',
          )
          if (blockingGroup !== undefined) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_ATTENTION_REQUIRED,
              `待签批变更存在未处理的异常或冻结组（${blockingGroup.group_id}, status=${blockingGroup.status}），须先恢复处理后再签批`,
              409,
              { groupId: blockingGroup.group_id, status: blockingGroup.status },
            )
          }
          const currentPreview = validatedPreview(currentChangeset)
          assertNoHardBlock(currentPreview)
          this.#ctx.assertExpectedVersionsCurrent(input.context, subject, initialExpectedVersions)
          const currentStamp = this.#ctx.database.mainWriteStamp()
          if (!equivalentPreview(currentPreview)) throw this.#ctx.stalePreview()
          if (currentStamp !== freezeStamp) {
            if (preparedByGroupId.size > 0 || !matchesPublishedStamp(currentStamp)) throw this.#ctx.stalePreview()
            const currentSubject = this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
            if (currentSubject.patientId !== subject.patientId) throw this.#ctx.stalePreview()
          }
          const frozeChangeset = this.#ctx.repository.freezeChangesetForSign(input.context, {
            changesetId: currentChangeset.changeset_id,
            expectedRev: parsed.expectedRev,
            runId,
            startedAt: frozenAt,
          })
          if (!frozeChangeset) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
              '待签批变更已被其他签批批次锁定',
              409,
            )
          }

          for (const plan of orderedPlans) {
            const effectiveOverride = overridesByGroupId.get(plan.group.group_id) ?? parsed.clinicalOverride
            const groupIdempotencyKey = `changeset:${currentChangeset.changeset_id}:g${plan.group.group_id}:r${currentChangeset.rev}`
            const frozen = this.#ctx.repository.freezeGroupToQueued(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: plan.group.group_id,
              runId,
              sagaDefinitionVersion: CHANGESET_SAGA_DEFINITION_VERSION,
              executionBinding: plan.executionBinding,
              catalogOperationId: plan.catalogOperationId,
              commandOperation: plan.commandOperation,
              executionIdempotencyKey: groupIdempotencyKey,
              frozenPayloadSha256: plan.payloadSha256,
              approvedByActorId: input.context.actorId,
              approvedByPractitionerRoleId: practitionerRoleId,
              approvedAt: frozenAt,
              clinicalOverrideJson: effectiveOverride === undefined ? null : JSON.stringify(effectiveOverride),
            })
            if (!frozen) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_PREVIEW_STALE,
                `待签批组 "${plan.group.group_id}" 状态已变更，请重新预演后再签批`,
                409,
              )
            }
          }
        })
        recordMeta({ outcome: 'frozen' })
      },
    )

    const abortStuckSignRun = (cause?: unknown): void => {
      try {
        this.#ctx.commands.runInTransaction(() => {
          const now = this.#ctx.currentTime(input.context)
          const currentChangeset = this.#ctx.repository.findChangesetById(input.context, loaded.changeset.changeset_id)
          if (
            currentChangeset === undefined
            || currentChangeset.status !== 'executing'
            || currentChangeset.execution_run_id !== runId
          ) {
            return
          }
          const causeSummary = cause === undefined ? undefined : summarizeSignGroupError(cause)
          const groupsBefore = this.#ctx.repository.listGroupsByChangeset(input.context, loaded.changeset.changeset_id)
          const interruptedGroupIds: string[] = []
          for (const group of groupsBefore) {
            if (group.status !== 'executing' || group.run_id !== runId) continue
            if (group.execution_binding === 'external-write-port') {
              const marked = this.#ctx.repository.markExecutingGroupInterruptedExternal(input.context, {
                changesetId: loaded.changeset.changeset_id,
                groupId: group.group_id,
                runId,
                errorJson: JSON.stringify({
                  code: 'CHANGESET_PROCESS_INTERRUPTED',
                  message: causeSummary?.message
                    ? `外部写入执行期间发生非预期异常（${causeSummary.message}），写入结果不明，已进入对账冻结`
                    : '外部写入执行期间发生非预期异常，写入结果不明，已进入对账冻结',
                  reason: 'unexpected-sign-error',
                  httpStatus: 409,
                }),
                updatedAt: now,
              })
              if (marked) interruptedGroupIds.push(group.group_id)
            } else {
              const marked = this.#ctx.repository.markExecutingGroupInterruptedInternal(input.context, {
                changesetId: loaded.changeset.changeset_id,
                groupId: group.group_id,
                runId,
                errorJson: JSON.stringify({
                  code: causeSummary?.code ?? 'CHANGESET_PROCESS_INTERRUPTED',
                  message: causeSummary?.message
                    ? `签批执行期间发生非预期异常（${causeSummary.message}），本组已中止并转入待处理`
                    : '签批执行期间发生非预期异常，本组已中止并转入待处理',
                  reason: 'unexpected-sign-error',
                  httpStatus: causeSummary?.httpStatus ?? 409,
                }),
                updatedAt: now,
              })
              if (marked) interruptedGroupIds.push(group.group_id)
            }
          }
          this.#ctx.repository.revertRunQueuedGroupsToDraft(input.context, {
            changesetId: loaded.changeset.changeset_id,
            runId,
            updatedAt: now,
          })
          const currentGroups = this.#ctx.repository.listGroupsByChangeset(input.context, loaded.changeset.changeset_id)
          const nextAttentionReason = resolveChangesetAttentionReason(currentGroups)
          const nextStatus = nextAttentionReason === null ? 'open' : 'attention-required'
          const completed = this.#ctx.repository.completeExecutionRun(input.context, {
            changesetId: loaded.changeset.changeset_id,
            runId,
            nextStatus,
            attentionReason: nextAttentionReason,
            updatedAt: now,
          })
          if (completed || interruptedGroupIds.length > 0) {
            const abortCode = causeSummary?.code ?? 'CHANGESET_PROCESS_INTERRUPTED'
            this.#ctx.commands.recordAuditEventInCurrentTransaction(
              input.context,
              'clinical-changeset.sign',
              {
                changesetId: loaded.changeset.changeset_id,
                runId,
                interruptedGroupIds,
                code: abortCode,
              },
              'failed',
              {
                action: 'E',
                entityReference: `ClinicalChangeset/${loaded.changeset.changeset_id}`,
                entityRole: 'clinical-changeset-sign',
                details: [
                  { type: 'runId', value: runId },
                  { type: 'code', value: abortCode },
                  { type: 'nextStatus', value: nextStatus },
                  ...(interruptedGroupIds.length > 0
                    ? [{ type: 'interruptedGroupIds', value: interruptedGroupIds.join(',') }]
                    : []),
                ],
              },
            )
          }
        })
      } catch {
        // 保留原始业务错误
      }
    }

    // 逐组顺序执行：按步次且同阶内部先于外部，失败或结果不明即停并保留已提交组
    const workingVersions: Record<string, string> = { ...initialExpectedVersions }
    const groupOutcomes: ChangesetSignGroupOutcome[] = []
    const allEffects: CommandEffect[] = []
    const allWarnings: string[] = []

    try {
      await this.#ctx.testHooks?.onAfterFreeze?.({
        changesetId: loaded.changeset.changeset_id,
        runId,
      })

      const pushRemainingDraftOutcomes = (fromIndex: number) => {
        for (let remainingIndex = fromIndex + 1; remainingIndex < orderedPlans.length; remainingIndex += 1) {
          const remaining = orderedPlans[remainingIndex]!
          groupOutcomes.push({
            groupId: remaining.group.group_id,
            groupKind: remaining.groupKind,
            investigationKind: remaining.group.investigation_kind,
            orderAction: remaining.group.order_action,
            stepNo: remaining.stepNo,
            status: 'draft',
            executionBinding: null,
            catalogOperationId: null,
            commandOperation: null,
            executionIdempotencyKey: null,
            frozenPayloadSha256: null,
            leaseVersion: 0,
            reconciliationState: null,
            directiveReceipt: null,
            receipt: null,
            error: null,
          })
        }
      }

      for (let index = 0; index < orderedPlans.length; index += 1) {
        if (index > 0) this.#ctx.testHooks?.onBetweenGroups?.()
        const plan = orderedPlans[index]!
        const groupIdempotencyKey = `changeset:${loaded.changeset.changeset_id}:g${plan.group.group_id}:r${loaded.changeset.rev}`
        const effectiveOverride = overridesByGroupId.get(plan.group.group_id) ?? parsed.clinicalOverride
        const draftingAgentActorIds = draftingAgentsByGroupId.get(plan.group.group_id) ?? []

        if (plan.executionBinding === 'external-write-port') {
          const leaseVersion = this.#ctx.commands.runInTransaction(() => {
            this.#ctx.assertExpectedVersionsCurrent(input.context, subject, workingVersions)
            this.#engine.assertNonInternalStaticSafetyClear(input.context, subject, plan)
            const started = this.#ctx.repository.markExternalGroupExecuting(input.context, {
              changesetId: loaded.changeset.changeset_id,
              groupId: plan.group.group_id,
              runId,
              attemptActorId: input.context.actorId,
              attemptPractitionerRoleId: practitionerRoleId,
              frozenActingContextJson,
              frozenExpectedVersionsJson: JSON.stringify(workingVersions),
              updatedAt: this.#ctx.currentTime(input.context),
            })
            if (!started.started) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST,
                `外部写端口待签批组 "${plan.group.group_id}" 未处于可执行的排队状态`,
                409,
              )
            }
            return started.leaseVersion
          })

          try {
            const submitted = await withChangesetTelemetryAsync(
              this.#ctx.telemetry,
              {
                stage: 'group_execute',
                changesetId: loaded.changeset.changeset_id,
                runId,
                subjectKind: subject.subjectKind,
                groupId: plan.group.group_id,
                groupKind: plan.groupKind,
                executionBinding: 'external-write-port',
                workspaceId: input.context.workspaceId,
                epoch: input.context.epoch,
              },
              async (recordMeta) => {
                await this.#ctx.testHooks?.onBeforeExternalSubmit?.({
                  changesetId: loaded.changeset.changeset_id,
                  groupId: plan.group.group_id,
                  groupKind: plan.groupKind,
                  idempotencyKey: groupIdempotencyKey,
                  leaseVersion,
                })
                const outcome = await this.#engine.executeExternalWritePortAttempt({
                  returnSource: plan.group.return_source,
                  context: input.context,
                  subject,
                  encounterId: outpatientBaseline?.encounterId ?? inpatientBaseline?.encounterId,
                  changesetId: loaded.changeset.changeset_id,
                  groupId: plan.group.group_id,
                  groupKind: plan.groupKind,
                  investigationKind: plan.group.investigation_kind,
                  orderAction: plan.group.order_action,
                  stepNo: plan.stepNo,
                  payload: plan.payload,
                  catalogOperationId: plan.catalogOperationId,
                  commandOperation: plan.commandOperation,
                  idempotencyKey: groupIdempotencyKey,
                  approvedByActorId: input.context.actorId,
                  approvedAt: frozenAt,
                  leaseVersion,
                })
                recordMeta({
                  outcome: outcome.kind === 'committed'
                    ? 'committed'
                    : outcome.kind === 'ambiguous'
                      ? 'ambiguous_frozen'
                      : 'failed',
                })
                return outcome
              },
            )

            if (submitted.kind === 'committed') {
              const externalAttempt = submitted
              const committedAt = this.#ctx.currentTime(input.context)
              const projectedDownstream = projectExternalDownstreamStatus(externalAttempt.downstreamStatus)
              const applied = this.#ctx.commands.runInTransaction(() => {
                if (plan.group.return_source && !this.#ctx.repository.findPendingReturnSource(input.context, loaded.changeset.changeset_id, plan.group.return_source)) return null
                const updated = this.#ctx.repository.commitExternalGroupWithLease(input.context, {
                  changesetId: loaded.changeset.changeset_id,
                  groupId: plan.group.group_id,
                  leaseVersion,
                  receiptJson: JSON.stringify(externalAttempt.receipt),
                  updatedAt: committedAt,
                  ...(projectedDownstream === undefined ? {} : { downstream: projectedDownstream }),
                })
                if (!updated) return false
                this.#ctx.commands.recordAuditEventInCurrentTransaction(
                  input.context,
                  'clinical-changeset.external-write-committed',
                  {
                    changesetId: loaded.changeset.changeset_id,
                    groupId: plan.group.group_id,
                    idempotencyKey: groupIdempotencyKey,
                    leaseVersion,
                    externalReceiptId: externalAttempt.externalReceiptId,
                    reconciledViaLookup: externalAttempt.reconciledViaLookup,
                  },
                  'success',
                  {
                    action: 'E',
                    entityReference: `ClinicalChangesetGroup/${plan.group.group_id}`,
                    entityRole: 'clinical-changeset-external-write',
                  },
                )
                return true
              })
              if (applied === false) {
                throw new StaleExternalLeaseError(plan.group.group_id, leaseVersion)
              }
              if (applied) {
                allEffects.push({
                  kind: 'updated',
                  reference: `ClinicalChangesetGroup/${plan.group.group_id}`,
                  versionId: String(leaseVersion),
                })
                groupOutcomes.push({
                  groupId: plan.group.group_id,
                  groupKind: plan.groupKind,
                  investigationKind: plan.group.investigation_kind,
                  orderAction: plan.group.order_action,
                  stepNo: plan.stepNo,
                  status: 'committed',
                  executionBinding: 'external-write-port',
                  catalogOperationId: plan.catalogOperationId,
                  commandOperation: plan.commandOperation,
                  executionIdempotencyKey: groupIdempotencyKey,
                  frozenPayloadSha256: plan.payloadSha256,
                  leaseVersion,
                  reconciliationState: null,
                  directiveReceipt: null,
                  receipt: externalAttempt.receipt,
                  error: null,
                })
                continue
              }
            }

            const externalAttempt = submitted.kind === 'committed' ? this.#engine.freezeReturnConflict(submitted) : submitted
            if (externalAttempt.kind === 'ambiguous') {
              groupOutcomes.push({
                groupId: plan.group.group_id,
                groupKind: plan.groupKind,
                investigationKind: plan.group.investigation_kind,
                orderAction: plan.group.order_action,
                stepNo: plan.stepNo,
                status: 'ambiguous',
                executionBinding: 'external-write-port',
                catalogOperationId: plan.catalogOperationId,
                commandOperation: plan.commandOperation,
                executionIdempotencyKey: groupIdempotencyKey,
                frozenPayloadSha256: plan.payloadSha256,
                leaseVersion,
                reconciliationState: 'frozen',
                directiveReceipt: null,
                receipt: externalAttempt.receipt ?? null,
                error: externalAttempt.error,
              })
              pushRemainingDraftOutcomes(index)
              return this.#ctx.commands.execute({
                context: input.context,
                dataSchema: signClinicalChangesetDataSchema,
                expectedVersions: {},
                idempotencyKey: input.idempotencyKey,
                input: parsed,
                operation: 'clinical-changeset.sign',
              }, () => {
                const frozenAtTs = this.#ctx.currentTime(input.context)
                const frozen = this.#ctx.repository.freezeExternalGroupAmbiguousWithLease(input.context, {
                  changesetId: loaded.changeset.changeset_id,
                  groupId: plan.group.group_id,
                  leaseVersion,
                  errorJson: JSON.stringify(externalAttempt.error),
                  updatedAt: frozenAtTs,
                  receiptJson: JSON.stringify(externalAttempt.receipt),
                })
                if (!frozen) {
                  throw new StaleExternalLeaseError(plan.group.group_id, leaseVersion)
                }
                this.#ctx.repository.revertRunQueuedGroupsAndMarkAttention(input.context, {
                  changesetId: loaded.changeset.changeset_id,
                  runId,
                  attentionReason: 'outcome-ambiguous',
                  updatedAt: frozenAtTs,
                })
                this.#ctx.commands.recordAuditEventInCurrentTransaction(
                  input.context,
                  'clinical-changeset.external-write-ambiguous',
                  {
                    changesetId: loaded.changeset.changeset_id,
                    groupId: plan.group.group_id,
                    idempotencyKey: groupIdempotencyKey,
                    leaseVersion,
                    code: externalAttempt.error.code,
                  },
                  'failed',
                  {
                    action: 'E',
                    entityReference: `ClinicalChangesetGroup/${plan.group.group_id}`,
                    entityRole: 'clinical-changeset-external-write',
                  },
                )
                const refreshedView = this.#projection.loadChangesetViewOrThrow(
                  input.context,
                  subject.subjectKind,
                  subject.subjectId,
                )
                return {
                  data: {
                    runId,
                    outcome: 'partial-attention-required' as const,
                    changeset: refreshedView,
                    groups: groupOutcomes,
                  },
                  effects: allEffects,
                  warnings: allWarnings,
                }
              })
            }

            // externalAttempt.kind === 'failed'（明确拒绝或查回执确认未执行，保留原键与绑定）
            groupOutcomes.push({
              groupId: plan.group.group_id,
              groupKind: plan.groupKind,
              investigationKind: plan.group.investigation_kind,
              orderAction: plan.group.order_action,
              stepNo: plan.stepNo,
              status: 'failed',
              executionBinding: 'external-write-port',
              catalogOperationId: plan.catalogOperationId,
              commandOperation: plan.commandOperation,
              executionIdempotencyKey: groupIdempotencyKey,
              frozenPayloadSha256: plan.payloadSha256,
              leaseVersion,
              reconciliationState: null,
              directiveReceipt: null,
              receipt: null,
              error: externalAttempt.error,
            })
            pushRemainingDraftOutcomes(index)
            return this.#ctx.commands.execute({
              context: input.context,
              dataSchema: signClinicalChangesetDataSchema,
              expectedVersions: {},
              idempotencyKey: input.idempotencyKey,
              input: parsed,
              operation: 'clinical-changeset.sign',
            }, () => {
              const failedAtTs = this.#ctx.currentTime(input.context)
              const failed = this.#ctx.repository.failExternalGroupWithLease(input.context, {
                changesetId: loaded.changeset.changeset_id,
                groupId: plan.group.group_id,
                leaseVersion,
                errorJson: JSON.stringify(externalAttempt.error),
                updatedAt: failedAtTs,
              })
              if (!failed) {
                throw new StaleExternalLeaseError(plan.group.group_id, leaseVersion)
              }
              this.#ctx.repository.revertRunQueuedGroupsAndMarkAttention(input.context, {
                changesetId: loaded.changeset.changeset_id,
                runId,
                attentionReason: 'group-failed',
                updatedAt: failedAtTs,
              })
              this.#ctx.commands.recordAuditEventInCurrentTransaction(
                input.context,
                'clinical-changeset.external-write-failed',
                {
                  changesetId: loaded.changeset.changeset_id,
                  groupId: plan.group.group_id,
                  idempotencyKey: groupIdempotencyKey,
                  leaseVersion,
                  code: externalAttempt.error.code,
                },
                'failed',
                {
                  action: 'E',
                  entityReference: `ClinicalChangesetGroup/${plan.group.group_id}`,
                  entityRole: 'clinical-changeset-external-write',
                },
              )
              const refreshedView = this.#projection.loadChangesetViewOrThrow(
                input.context,
                subject.subjectKind,
                subject.subjectId,
              )
              return {
                data: {
                  runId,
                  outcome: 'partial-attention-required' as const,
                  changeset: refreshedView,
                  groups: groupOutcomes,
                },
                effects: allEffects,
                warnings: allWarnings,
              }
            })
          } catch (error) {
            if (error instanceof StaleExternalLeaseError) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST,
                error.message,
                409,
                { groupId: error.groupId, leaseVersion: error.leaseVersion, staleLeaseIgnored: true },
              )
            }
            throw error
          }
        }

        if (plan.executionBinding === 'structured-directive') {
          this.#ctx.commands.runInTransaction(() => {
            this.#ctx.assertExpectedVersionsCurrent(input.context, subject, workingVersions)
            this.#engine.assertNonInternalStaticSafetyClear(input.context, subject, plan)
            const started = this.#ctx.repository.markGroupExecuting(input.context, {
              changesetId: loaded.changeset.changeset_id,
              groupId: plan.group.group_id,
              runId,
              attemptActorId: input.context.actorId,
              attemptPractitionerRoleId: practitionerRoleId,
              frozenActingContextJson,
              frozenExpectedVersionsJson: JSON.stringify(workingVersions),
              updatedAt: this.#ctx.currentTime(input.context),
            })
            if (!started) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST,
                `结构化指令待签批组 "${plan.group.group_id}" 未处于可执行的排队状态`,
                409,
              )
            }
          })

          try {
            let execReceipt: Record<string, unknown> = {}
            const directiveOutcome = withChangesetTelemetry(
              this.#ctx.telemetry,
              {
                stage: 'group_execute',
                changesetId: loaded.changeset.changeset_id,
                runId,
                subjectKind: subject.subjectKind,
                groupId: plan.group.group_id,
                groupKind: plan.groupKind,
                executionBinding: 'structured-directive',
                workspaceId: input.context.workspaceId,
                epoch: input.context.epoch,
              },
              (recordMeta) => {
                const issued = this.#ctx.commands.runInTransaction(
                  () => {
                    const issuedAt = this.#ctx.currentTime(input.context)
                    const directiveId = uuidv7()
                    const directiveKind = plan.groupKind as ClinicalDirectiveKind
                    const structuredSummary = this.#engine.buildDirectiveStructuredSummary({
                      context: input.context,
                      directiveKind,
                      investigationKind: plan.group.investigation_kind,
                      caseId: subject.subjectId,
                      encounterId: outpatientBaseline?.encounterId,
                      patientId: subject.patientId,
                      payload: plan.payload,
                    })
                    this.#ctx.repository.insertDirectiveReceipt(input.context, {
                      directiveId,
                      changesetId: loaded.changeset.changeset_id,
                      groupId: plan.group.group_id,
                      patientId: subject.patientId,
                      directiveKind,
                      authoredByActorId: input.context.actorId,
                      authoredByPractitionerRoleId: practitionerRoleId,
                      structuredSummaryJson: JSON.stringify(structuredSummary),
                      createdAt: issuedAt,
                    })
                    this.#ctx.commands.recordAuditEventInCurrentTransaction(
                      input.context,
                      'clinical-changeset.directive-issued',
                      {
                        changesetId: loaded.changeset.changeset_id,
                        groupId: plan.group.group_id,
                        directiveId,
                        directiveKind,
                        idempotencyKey: groupIdempotencyKey,
                        ...(draftingAgentActorIds.length === 0 ? {} : { draftingAgentActorIds }),
                      },
                      'success',
                      {
                        action: 'E',
                        entityReference: `ClinicalDirectiveReceipt/${directiveId}`,
                        entityRole: 'clinical-directive-receipt',
                      },
                    )
                    const directiveRow = this.#ctx.repository.findDirectiveReceiptById(input.context, directiveId)!
                    const directiveView = this.#ctx.toDirectiveReceiptView(directiveRow, plan.group.investigation_kind)
                    execReceipt = {
                      catalogOperationId: plan.catalogOperationId,
                      commandOperation: plan.commandOperation,
                      idempotencyKey: groupIdempotencyKey,
                      executionBinding: 'structured-directive',
                      directiveId,
                      directiveKind,
                      structuredSummary,
                      copyAcknowledgedAt: null,
                      copyAcknowledgedByActorId: null,
                    }
                    return { directiveId, directiveView }
                  },
                  {
                    beforeCommit: () => {
                      this.#ctx.testHooks?.onBeforeGroupCommit?.({
                        changesetId: loaded.changeset.changeset_id,
                        groupId: plan.group.group_id,
                        groupKind: plan.groupKind,
                        runId,
                      })
                      const fenced = this.#ctx.repository.commitGroupFenced(input.context, {
                        changesetId: loaded.changeset.changeset_id,
                        groupId: plan.group.group_id,
                        runId,
                        attemptActorId: input.context.actorId,
                        attemptPractitionerRoleId: practitionerRoleId,
                        receiptJson: JSON.stringify(execReceipt),
                        updatedAt: this.#ctx.currentTime(input.context),
                      })
                      if (!fenced) {
                        throw new ClinicalProposalError(
                          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST,
                          '提交前栅栏校验失败：结构化指令组执行归属或状态已变更，本组已完整回滚',
                          409,
                          { groupId: plan.group.group_id, runId },
                        )
                      }
                    },
                  },
                )
                recordMeta({ outcome: 'committed' })
                return issued
              },
            )

            allEffects.push({
              kind: 'created',
              reference: `ClinicalDirectiveReceipt/${directiveOutcome.directiveId}`,
              versionId: '1',
            })
            groupOutcomes.push({
              groupId: plan.group.group_id,
              groupKind: plan.groupKind,
              investigationKind: plan.group.investigation_kind,
              orderAction: plan.group.order_action,
              stepNo: plan.stepNo,
              status: 'committed',
              executionBinding: 'structured-directive',
              catalogOperationId: plan.catalogOperationId,
              commandOperation: plan.commandOperation,
              executionIdempotencyKey: groupIdempotencyKey,
              frozenPayloadSha256: plan.payloadSha256,
              leaseVersion: 0,
              reconciliationState: null,
              directiveReceipt: directiveOutcome.directiveView,
              receipt: execReceipt,
              error: null,
            })
            continue
          } catch (error) {
            const errorSummary = summarizeSignGroupError(error)
            const isFencingLost = error instanceof ClinicalProposalError
              && error.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST
            this.#ctx.commands.runInTransaction(() => {
              this.#ctx.repository.failGroupAndRevertQueuedToDraft(input.context, {
                changesetId: loaded.changeset.changeset_id,
                failedGroupId: plan.group.group_id,
                runId,
                errorJson: JSON.stringify(errorSummary),
                attentionReason: isFencingLost ? 'fencing-lost' : 'group-failed',
                updatedAt: this.#ctx.currentTime(input.context),
              })
            })
            throw error
          }
        }

        this.#ctx.commands.runInTransaction(() => {
          const started = this.#ctx.repository.markGroupExecuting(input.context, {
            changesetId: loaded.changeset.changeset_id,
            groupId: plan.group.group_id,
            runId,
            attemptActorId: input.context.actorId,
            attemptPractitionerRoleId: practitionerRoleId,
            frozenActingContextJson,
            frozenExpectedVersionsJson: JSON.stringify(workingVersions),
            updatedAt: this.#ctx.currentTime(input.context),
          })
          if (!started) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST,
              `待签批组 "${plan.group.group_id}" 未处于可执行的排队状态`,
              409,
            )
          }
        })

        try {
          let execReceipt: Record<string, unknown> = {}
          const execResult = withChangesetTelemetry(
            this.#ctx.telemetry,
            {
              stage: 'group_execute',
              changesetId: loaded.changeset.changeset_id,
              runId,
              subjectKind: subject.subjectKind,
              groupId: plan.group.group_id,
              groupKind: plan.groupKind,
              executionBinding: plan.executionBinding,
              workspaceId: input.context.workspaceId,
              epoch: input.context.epoch,
            },
            (recordMeta) => {
              const committedResult = this.#ctx.commands.runInTransaction(
                () => {
                  const result = this.#engine.executeInternalGroup({
                    review: reportReview?.groupId === plan.group.group_id ? review : undefined,
                    context: input.context,
                    subject,
                    outpatientBaseline,
                    inpatientBaseline,
                    plan,
                    expectedVersions: workingVersions,
                    idempotencyKey: groupIdempotencyKey,
                    prepared: preparedByGroupId.get(plan.group.group_id),
                    clinicalOverride: effectiveOverride,
                    draftingAgentActorIds,
                    isPreview: false,
                  })
                  execReceipt = {
                    catalogOperationId: result.catalogOperationId,
                    commandOperation: result.commandOperation,
                    idempotencyKey: groupIdempotencyKey,
                    data: result.data,
                    effects: result.effects,
                  }
                  return result
                },
                {
                  beforeCommit: () => {
                    this.#ctx.testHooks?.onBeforeGroupCommit?.({
                      changesetId: loaded.changeset.changeset_id,
                      groupId: plan.group.group_id,
                      groupKind: plan.groupKind,
                      runId,
                    })
                    const fenced = this.#ctx.repository.commitGroupFenced(input.context, {
                      changesetId: loaded.changeset.changeset_id,
                      groupId: plan.group.group_id,
                      runId,
                      attemptActorId: input.context.actorId,
                      attemptPractitionerRoleId: practitionerRoleId,
                      receiptJson: JSON.stringify(execReceipt),
                      updatedAt: this.#ctx.currentTime(input.context),
                    })
                    if (!fenced) {
                      throw new ClinicalProposalError(
                        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST,
                        '提交前栅栏校验失败：执行归属或组状态已变更，本组已完整回滚',
                        409,
                        { groupId: plan.group.group_id, runId },
                      )
                    }
                  },
                },
              )
              recordMeta({ outcome: 'committed' })
              return committedResult
            },
          )

          for (const [ref, version] of Object.entries(execResult.updatedVersions)) {
            if (ref.startsWith('Composition/')) {
              for (const existingRef of Object.keys(workingVersions)) {
                if (existingRef.startsWith('Composition/') && existingRef !== ref) {
                  delete workingVersions[existingRef]
                }
              }
            }
            workingVersions[ref] = version
          }
          allEffects.push(...execResult.effects)
          allWarnings.push(...execResult.warnings)
          groupOutcomes.push({
            groupId: plan.group.group_id,
            groupKind: plan.groupKind,
            investigationKind: plan.group.investigation_kind,
            orderAction: plan.group.order_action,
            stepNo: plan.stepNo,
            status: 'committed',
            executionBinding: plan.executionBinding,
            catalogOperationId: execResult.catalogOperationId,
            commandOperation: execResult.commandOperation,
            executionIdempotencyKey: groupIdempotencyKey,
            frozenPayloadSha256: plan.payloadSha256,
            leaseVersion: 0,
            reconciliationState: null,
            directiveReceipt: null,
            receipt: execReceipt,
            error: null,
          })
        } catch (error) {
          const errorSummary = summarizeSignGroupError(error)
          const isFencingLost = error instanceof ClinicalProposalError
            && error.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST
          const isVersionConflict = error instanceof ExpectedVersionConflictError
          const isHardSafety = isHardSafetyBlockError(error)

          if (isFencingLost || isVersionConflict || isHardSafety) {
            this.#ctx.commands.runInTransaction(() => {
              this.#ctx.repository.failGroupAndRevertQueuedToDraft(input.context, {
                changesetId: loaded.changeset.changeset_id,
                failedGroupId: plan.group.group_id,
                runId,
                errorJson: JSON.stringify(errorSummary),
                attentionReason: isFencingLost ? 'fencing-lost' : 'group-failed',
                updatedAt: this.#ctx.currentTime(input.context),
              })
              this.#ctx.commands.recordAuditEventInCurrentTransaction(
                input.context,
                'clinical-changeset.sign',
                {
                  changesetId: loaded.changeset.changeset_id,
                  runId,
                  failedGroupId: plan.group.group_id,
                  code: errorSummary.code,
                },
                'failed',
                {
                  action: 'E',
                  entityReference: `ClinicalChangeset/${loaded.changeset.changeset_id}`,
                  entityRole: 'clinical-changeset-sign',
                },
              )
            })
            throw error
          }

          // 其他业务或故障注入失败：本组已完整回滚，记录失败并把同批剩余排队组退回草稿，变更进入 attention-required
          groupOutcomes.push({
            groupId: plan.group.group_id,
            groupKind: plan.groupKind,
            investigationKind: plan.group.investigation_kind,
            orderAction: plan.group.order_action,
            stepNo: plan.stepNo,
            status: 'failed',
            executionBinding: plan.executionBinding,
            catalogOperationId: plan.catalogOperationId,
            commandOperation: plan.commandOperation,
            executionIdempotencyKey: groupIdempotencyKey,
            frozenPayloadSha256: plan.payloadSha256,
            leaseVersion: 0,
            reconciliationState: null,
            directiveReceipt: null,
            receipt: null,
            error: errorSummary,
          })
          pushRemainingDraftOutcomes(index)

          return this.#ctx.commands.execute({
            context: input.context,
            dataSchema: signClinicalChangesetDataSchema,
            expectedVersions: {},
            idempotencyKey: input.idempotencyKey,
            input: parsed,
            operation: 'clinical-changeset.sign',
          }, () => {
            this.#ctx.repository.failGroupAndRevertQueuedToDraft(input.context, {
              changesetId: loaded.changeset.changeset_id,
              failedGroupId: plan.group.group_id,
              runId,
              errorJson: JSON.stringify(errorSummary),
              attentionReason: 'group-failed',
              updatedAt: this.#ctx.currentTime(input.context),
            })
            const refreshedView = this.#projection.loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
            return {
              data: {
                runId,
                outcome: 'partial-attention-required' as const,
                changeset: refreshedView,
                groups: groupOutcomes,
              },
              effects: allEffects,
              warnings: allWarnings,
            }
          })
        }
      }

      // 全部所选组成功提交：若无未处理下游退回则回到 open，否则维持 downstream-returned 待处理态
      return this.#ctx.commands.execute({
        context: input.context,
        dataSchema: signClinicalChangesetDataSchema,
        expectedVersions: {},
        idempotencyKey: input.idempotencyKey,
        input: parsed,
        operation: 'clinical-changeset.sign',
      }, () => {
        const currentGroups = this.#ctx.repository.listGroupsByChangeset(input.context, loaded.changeset.changeset_id)
        const nextAttentionReason = resolveChangesetAttentionReason(currentGroups)
        this.#ctx.repository.completeExecutionRun(input.context, {
          changesetId: loaded.changeset.changeset_id,
          runId,
          nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
          attentionReason: nextAttentionReason,
          updatedAt: this.#ctx.currentTime(input.context),
        })
        const refreshedView = this.#projection.loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
        return {
          data: {
            runId,
            outcome: 'committed' as const,
            changeset: refreshedView,
            groups: groupOutcomes,
          },
          effects: allEffects,
          warnings: allWarnings,
        }
      })
    } catch (error) {
      abortStuckSignRun(error)
      throw error
    }
  }

  // ── Operation 8: clinical-changeset.recover ────────────────────────────────

}
