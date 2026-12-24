import {
CLINICAL_PROPOSAL_ERROR_CODES,
type ChangesetReturnSource,
type ChangesetSignGroupError,
type ClinicalChangesetInvestigationKind,
type ClinicalDirectiveKind,
type EnabledChangesetGroupKind
} from '@clinmesh/contracts/clinical-proposal'
import { examinationServiceSnapshotSchema,imagingServiceSnapshotSchema,pathologyServiceSnapshotSchema } from '@clinmesh/contracts/his'
import {
externalClinicalWriteCapabilitiesSchema,
outboundWriteReceiptLookupResultSchema,
outboundWriteSubmitResultSchema,
type ExternalClinicalWriteCapabilities,
type ExternalClinicalWriteDownstreamState,
type OutboundWriteReceiptLookupResult,
type OutboundWriteSubmitResult
} from '@clinmesh/contracts/narrow-ports'
import { z } from 'zod'
import {
type ActorContext,
type CommandEffect
} from '../../../kernel/index.ts'
import type {
DiagnosticsPreparedBatchContext
} from '../../diagnostics/ports.ts'
import type {
InpatientChangesetSignBaseline
} from '../../inpatient/ports.ts'
import type {
OutpatientChangesetSignBaseline
} from '../../outpatient/ports.ts'
import {
assertEnabledGroupKind,
computeGroupPayloadSha256,
mapGroupToExternalWriteKind,
resolveGroupExecutionBinding,
resolveGroupExecutionMetadata,
sortGroupsForExecution
} from '../domain/changeset-rules.ts'
import { ChangesetSignHardBlockError,ClinicalProposalError } from '../domain/errors.ts'
import {
parseAgentDraftsJson,
parseGroupPayloadJson,
type ClinicalChangesetGroupRow,
type ClinicalChangesetRow
} from '../infra/clinical-proposal-repository.ts'
import { runStaticPrecheck } from './static-precheck.ts'

import {
ClinicalProposalContext,
type InternalGroupInput,
type ResolvedSubject
} from './service-context.ts'

export class ChangesetExecutionEngine {
  readonly #ctx: ClinicalProposalContext

  constructor(ctx: ClinicalProposalContext) {
    this.#ctx = ctx
  }

  assertNonInternalStaticSafetyClear(
    context: ActorContext,
    subject: ResolvedSubject,
    plan: {
      readonly group: ClinicalChangesetGroupRow
      readonly groupKind: EnabledChangesetGroupKind
      readonly payload: Record<string, unknown>
    },
  ): void {
    const staticCheck = runStaticPrecheck({
      context,
      cds: this.#ctx.optional.cds,
      subject: {
        subjectKind: subject.subjectKind,
        subjectId: subject.subjectId,
        patientId: subject.patientId,
        asOf: this.#ctx.currentTime(context),
      },
      groupKind: plan.groupKind,
      investigationKind: plan.group.investigation_kind,
      orderAction: plan.group.order_action,
      candidatePayload: plan.payload,
    })
    const hardBlock = staticCheck.issues.find(issue => issue.severity === 'hard-block')
    if (hardBlock !== undefined) {
      throw new ChangesetSignHardBlockError(
        hardBlock.code,
        hardBlock.message,
        { groupId: plan.group.group_id, overridable: false },
      )
    }
  }


  loadAndValidateSelectedGroupsForSign(
    context: ActorContext,
    subject: ResolvedSubject,
    expectedRev: number,
    selectedGroupIds: readonly string[],
    options?: { readonly mapRevConflictToPreviewStale?: boolean | undefined },
  ): {
    readonly changeset: ClinicalChangesetRow
    readonly allGroups: readonly ClinicalChangesetGroupRow[]
    readonly selectedGroups: readonly ClinicalChangesetGroupRow[]
  } {
    if (new Set(selectedGroupIds).size !== selectedGroupIds.length) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
        'selectedGroupIds 不允许包含重复的组编号',
        400,
      )
    }
    const changeset = this.#ctx.repository.findOpenChangesetBySubject(
      context,
      subject.subjectKind,
      subject.subjectId,
    )
    if (changeset === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
        '当前就诊主体不存在未关闭的待签批变更',
        404,
      )
    }
    if (changeset.status === 'executing') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
        '待签批变更正在签批执行中，拒绝并发预演或签批',
        409,
      )
    }
    if (changeset.rev !== expectedRev) {
      throw new ClinicalProposalError(
        options?.mapRevConflictToPreviewStale
          ? CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_PREVIEW_STALE
          : CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
        options?.mapRevConflictToPreviewStale
          ? `待签批变更当前修订号为 ${changeset.rev}，与预演修订号 ${expectedRev} 不一致，请重新预演`
          : `待签批变更当前修订号为 ${changeset.rev}，与期望修订号 ${expectedRev} 不一致`,
        409,
        { currentRev: changeset.rev, expectedRev },
      )
    }
    const allGroups = this.#ctx.repository.listGroupsByChangeset(context, changeset.changeset_id)
    const byId = new Map(allGroups.map(group => [group.group_id, group]))
    const selectedGroups: ClinicalChangesetGroupRow[] = []
    for (const groupId of selectedGroupIds) {
      const group = byId.get(groupId)
      if (group === undefined) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
          `待签批组 "${groupId}" 不存在`,
          404,
          { groupId },
        )
      }
      this.#ctx.assertGroupAllowed(group)
      assertEnabledGroupKind(group.group_kind, subject.subjectKind, {
        investigationKind: group.investigation_kind,
        orderAction: group.order_action,
      })
      if (group.status === 'queued' || group.status === 'executing') {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
          `待签批组 "${groupId}" 正在执行队列中，不可重复签批`,
          409,
          { groupId, status: group.status },
        )
      }
      if (group.status === 'failed' || group.status === 'ambiguous' || group.reconciliation_state === 'frozen') {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_ATTENTION_REQUIRED,
          `待签批组 "${groupId}" 处于待处理或冻结态（status=${group.status}），须先恢复后再签批`,
          409,
          { groupId, status: group.status },
        )
      }
      if (group.status !== 'draft') {
        throw new ClinicalProposalError(
          options?.mapRevConflictToPreviewStale
            ? CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_PREVIEW_STALE
            : CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
          `待签批组 "${groupId}" 处于终态 "${group.status}"，不可再签批`,
          409,
          { groupId, status: group.status },
        )
      }
      if (group.return_source) this.#ctx.repository.requireReturnSource(context, changeset.changeset_id, group.return_source)
      this.#ctx.assertCurrentReports(context, subject.subjectId, group)
      selectedGroups.push(group)
    }
    return { changeset, allGroups, selectedGroups }
  }


  async buildSignExecutionPlans(
    subject: ResolvedSubject,
    selectedGroups: readonly ClinicalChangesetGroupRow[],
    outpatientBaseline: OutpatientChangesetSignBaseline | undefined,
  ): Promise<Array<{
    readonly group: ClinicalChangesetGroupRow
    readonly groupId: string
    readonly groupKind: EnabledChangesetGroupKind
    readonly investigationKind: ClinicalChangesetInvestigationKind | null
    readonly orderAction: 'issue' | 'request-stop' | 'investigation-issue' | null
    readonly stepNo: number
    readonly createdSeq: number
    readonly payload: Record<string, unknown>
    readonly payloadSha256: string
    readonly executionBinding: 'internal-command' | 'external-write-port' | 'structured-directive'
    readonly catalogOperationId: string
    readonly commandOperation: string
  }>> {
    const hasOutpatientModule = this.#ctx.optional.outpatientExecutor !== undefined
    const hasInpatientModule = this.#ctx.optional.inpatientExecutor !== undefined
    const hasDiagnosticsModule = this.#ctx.optional.diagnosticsExecutor !== undefined
    const hasPharmacyModule = this.#ctx.optional.pharmacyExecutor !== undefined
    const externalPort = this.#ctx.optional.resolveExternalClinicalWrite?.()
    const externalWriteProvider = externalPort?.provider ?? 'unconnected'

    // 仅在存在禁用内置模块的组且内核端口已接入外部提供方时查询一次能力声明
    let externalWriteCapabilities: ExternalClinicalWriteCapabilities | undefined
    if (externalPort !== undefined && externalWriteProvider !== 'unconnected') {
      const needsCapabilityLookup = selectedGroups.some(group => {
        const kind = group.group_kind as EnabledChangesetGroupKind
        if (mapGroupToExternalWriteKind(kind, group.order_action) === null) return false
        if (kind === 'investigation-batch') return !hasDiagnosticsModule
        if (kind === 'prescription-sheet' || kind === 'medication-conclusion') return !hasPharmacyModule
        if (kind === 'inpatient-order') {
          return group.order_action === 'investigation-issue' ? !hasDiagnosticsModule : !hasPharmacyModule
        }
        return false
      })
      if (needsCapabilityLookup) {
        externalWriteCapabilities = externalClinicalWriteCapabilitiesSchema.parse(
          await externalPort.getCapabilities(),
        )
      }
    }

    const unsorted = selectedGroups.map(group => {
      const groupKind = group.group_kind as EnabledChangesetGroupKind
      const payload = parseGroupPayloadJson(group.payload_json)
      const payloadSha256 = computeGroupPayloadSha256(payload)
      const executionBinding = resolveGroupExecutionBinding({
        subjectKind: subject.subjectKind,
        groupKind,
        orderAction: group.order_action,
        hasOutpatientModule,
        hasInpatientModule,
        hasDiagnosticsModule,
        hasPharmacyModule,
        externalWriteProvider,
        externalWriteCapabilities,
      })
      const meta = resolveGroupExecutionMetadata(groupKind, {
        investigationKind: group.investigation_kind,
        orderAction: group.order_action,
        hasSignedClinicalNote: outpatientBaseline?.hasSignedClinicalNote ?? false,
        executionBinding,
      })
      return {
        group,
        groupId: group.group_id,
        groupKind,
        investigationKind: group.investigation_kind,
        orderAction: group.order_action,
        stepNo: group.step_no,
        createdSeq: group.created_seq,
        payload,
        payloadSha256,
        executionBinding: meta.executionBinding,
        catalogOperationId: meta.catalogOperationId,
        commandOperation: meta.commandOperation,
      }
    })
    return sortGroupsForExecution(unsorted)
  }

  assertOutpatientSignPrerequisites(
    subject: ResolvedSubject,
    orderedPlans: ReadonlyArray<{ readonly groupKind: EnabledChangesetGroupKind }>,
    baseline: OutpatientChangesetSignBaseline | undefined,
  ): void {
    if (subject.subjectKind !== 'outpatient' || baseline === undefined) return
    const includesOrderGroup = orderedPlans.some(plan => (
      plan.groupKind === 'investigation-batch'
      || plan.groupKind === 'prescription-sheet'
      || plan.groupKind === 'medication-conclusion'
    ))
    if (!includesOrderGroup) return

    const noteSatisfied = baseline.hasSignedClinicalNote
      || orderedPlans.some(plan => plan.groupKind === 'clinical-note')
    const diagnosisSatisfied = baseline.hasConfirmedPrimaryDiagnosis
      || orderedPlans.some(plan => plan.groupKind === 'diagnosis-set')

    if (!noteSatisfied || !diagnosisSatisfied) {
      const missingParts: string[] = []
      if (!noteSatisfied) missingParts.push('首版结构化门诊病历尚未签署')
      if (!diagnosisSatisfied) missingParts.push('门诊主诊断尚未确认')
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_PREREQUISITE_UNSIGNED,
        `签批检查或用药前必须先完成前置临床记录：${missingParts.join('、')}，请先签署或与本批一并选择`,
        409,
        {
          clinicalNoteSigned: baseline.hasSignedClinicalNote,
          primaryDiagnosisConfirmed: baseline.hasConfirmedPrimaryDiagnosis,
        },
      )
    }
  }

  resolveInitialExpectedVersions(
    outpatientBaseline: OutpatientChangesetSignBaseline | undefined,
    inpatientBaseline: InpatientChangesetSignBaseline | undefined,
  ): Record<string, string> {
    if (outpatientBaseline !== undefined) {
      return {
        [`Encounter/${outpatientBaseline.encounterId}`]: outpatientBaseline.encounterVersion,
        ...(outpatientBaseline.latestSignedCompositionId !== undefined
          && outpatientBaseline.latestSignedCompositionVersion !== undefined
          ? {
              [`Composition/${outpatientBaseline.latestSignedCompositionId}`]:
                outpatientBaseline.latestSignedCompositionVersion,
            }
          : {}),
      }
    }
    if (inpatientBaseline !== undefined) {
      return {
        [`Encounter/${inpatientBaseline.encounterId}`]: inpatientBaseline.encounterVersion,
      }
    }
    return {}
  }

  async prepareAsyncGroupContexts(
    context: ActorContext,
    subject: ResolvedSubject,
    orderedPlans: ReadonlyArray<{
      readonly group: ClinicalChangesetGroupRow
      readonly groupKind: EnabledChangesetGroupKind
      readonly executionBinding?: 'internal-command' | 'external-write-port' | 'structured-directive' | undefined
    }>,
  ): Promise<Map<string, DiagnosticsPreparedBatchContext>> {
    const prepared = new Map<string, DiagnosticsPreparedBatchContext>()
    const diagnosticsExecutor = this.#ctx.optional.diagnosticsExecutor
    if (diagnosticsExecutor === undefined) return prepared
    for (const plan of orderedPlans) {
      if (plan.executionBinding !== undefined && plan.executionBinding !== 'internal-command') {
        continue
      }
      if (
        subject.subjectKind === 'outpatient'
        && plan.groupKind === 'investigation-batch'
        && (plan.group.investigation_kind === 'imaging' || plan.group.investigation_kind === 'pathology')
      ) {
        const ctx = await diagnosticsExecutor.prepareOutpatientInvestigationBatch(context, {
          caseId: subject.subjectId,
          investigationKind: plan.group.investigation_kind,
        })
        prepared.set(plan.group.group_id, ctx)
      } else if (
        subject.subjectKind === 'inpatient'
        && plan.groupKind === 'inpatient-order'
        && plan.group.order_action === 'investigation-issue'
      ) {
        const rawPayload = parseGroupPayloadJson(plan.group.payload_json)
        if (rawPayload.investigationKind === 'imaging') {
          const ctx = await diagnosticsExecutor.prepareInpatientInvestigation(context, {
            admissionId: subject.subjectId,
            investigationKind: 'imaging',
          })
          prepared.set(plan.group.group_id, ctx)
        }
      }
    }
    return prepared
  }

  executeInternalGroup(input: InternalGroupInput & {
    readonly review?: ((key: string) => readonly CommandEffect[]) | undefined
  }) {
    const effects = input.review?.(`${input.idempotencyKey}:review`)
    const result = this.executeGroup(input)
    return effects ? { ...result, effects: [...effects, ...result.effects] } : result
  }

  executeGroup(input: InternalGroupInput): {
    readonly catalogOperationId: string
    readonly commandOperation: string
    readonly data: Record<string, unknown>
    readonly effects: readonly CommandEffect[]
    readonly warnings: readonly string[]
    readonly updatedVersions: Readonly<Record<string, string>>
  } {
    const { groupKind, payload, group } = input.plan
    this.#ctx.assertCurrentReports(input.context, input.subject.subjectId, group)
    if (!input.isPreview) {
      this.#ctx.assertExpectedVersionsCurrent(input.context, input.subject, input.expectedVersions)
    }

    if (input.subject.subjectKind === 'inpatient') {
      if (input.inpatientBaseline === undefined) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
          '住院签批执行器尚未装配',
          422,
        )
      }
      if (!input.isPreview) {
        this.#ctx.testHooks?.onBeforeInpatientGroupExecute?.({
          changesetId: group.changeset_id,
          groupId: group.group_id,
          groupKind,
          orderAction: group.order_action,
          idempotencyKey: input.idempotencyKey,
        })
      }
      if (groupKind === 'inpatient-order') {
        if (group.order_action === 'issue') {
          const executor = this.#ctx.optional.pharmacyExecutor
          if (executor === undefined) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
              '住院药房医嘱开立执行器尚未装配',
              422,
            )
          }
          return executor.executeInpatientOrderIssueGroup({
            context: input.context,
            admissionId: input.subject.subjectId,
            payload,
            expectedVersions: input.expectedVersions,
            idempotencyKey: input.idempotencyKey,
            clinicalOverride: input.clinicalOverride,
            draftingAgentActorIds: input.draftingAgentActorIds,
          })
        }
        if (group.order_action === 'request-stop') {
          const executor = this.#ctx.optional.pharmacyExecutor
          if (executor === undefined) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
              '住院停嘱申请执行器尚未装配',
              422,
            )
          }
          return executor.executeInpatientOrderRequestStopGroup({
            context: input.context,
            admissionId: input.subject.subjectId,
            payload,
            expectedVersions: input.expectedVersions,
            idempotencyKey: input.idempotencyKey,
            draftingAgentActorIds: input.draftingAgentActorIds,
          })
        }
        if (group.order_action === 'investigation-issue') {
          const executor = this.#ctx.optional.diagnosticsExecutor
          if (executor === undefined) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
              '住院医技检查开立执行器尚未装配',
              422,
            )
          }
          return executor.executeInpatientInvestigationGroup({
            context: input.context,
            admissionId: input.subject.subjectId,
            payload,
            expectedVersions: input.expectedVersions,
            idempotencyKey: input.idempotencyKey,
            prepared: input.prepared,
            clinicalOverride: input.clinicalOverride,
            draftingAgentActorIds: input.draftingAgentActorIds,
          })
        }
      }

      if (groupKind === 'inpatient-discharge') {
        const executor = this.#ctx.optional.inpatientExecutor
        if (executor === undefined) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
            '住院出院医嘱执行器尚未装配',
            422,
          )
        }
        return executor.executeInpatientDischargeGroup({
          context: input.context,
          admissionId: input.subject.subjectId,
          payload,
          expectedVersions: input.expectedVersions,
          idempotencyKey: input.idempotencyKey,
          clinicalOverride: input.clinicalOverride,
          draftingAgentActorIds: input.draftingAgentActorIds,
        })
      }

      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
        `住院主体不支持组类型 "${groupKind}"（orderAction=${String(group.order_action)}）`,
        422,
      )
    }

    if (input.subject.subjectKind !== 'outpatient' || input.outpatientBaseline === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
        `主体类别 "${input.subject.subjectKind}" 对应的内部执行器尚未启用`,
        422,
      )
    }

    if (groupKind === 'clinical-note') {
      const executor = this.#ctx.optional.outpatientExecutor
      if (executor === undefined) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
          '门诊病历执行器尚未装配',
          422,
        )
      }
      return executor.executeClinicalNoteGroup({
        originSnapshot: {
          groupId: group.group_id,
          fieldOrigins: group.field_origins ?? {},
          omittedDrafts: parseAgentDraftsJson(group.agent_draft_json).map(({ draftId, fieldPath, turnId }) =>
            ({ draftId, fieldPath, turnId })),
        },
        context: input.context,
        caseId: input.subject.subjectId,
        payload,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        draftingAgentActorIds: input.draftingAgentActorIds,
        onBeforeStep: input.isPreview ? undefined : this.#ctx.testHooks?.onBeforeClinicalNoteStep,
      })
    }

    if (groupKind === 'diagnosis-set') {
      const executor = this.#ctx.optional.outpatientExecutor
      if (executor === undefined) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
          '门诊诊断执行器尚未装配',
          422,
        )
      }
      return executor.executeDiagnosisSetGroup({
        context: input.context,
        caseId: input.subject.subjectId,
        payload,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        draftingAgentActorIds: input.draftingAgentActorIds,
      })
    }

    if (groupKind === 'investigation-batch') {
      const executor = this.#ctx.optional.diagnosticsExecutor
      if (executor === undefined || group.investigation_kind === null) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
          '门诊医技检查执行器尚未装配',
          422,
        )
      }
      return executor.executeOutpatientInvestigationBatch({
        context: input.context,
        caseId: input.subject.subjectId,
        encounterId: input.outpatientBaseline.encounterId,
        investigationKind: group.investigation_kind,
        payload,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        prepared: input.prepared,
        clinicalOverride: input.clinicalOverride,
        draftingAgentActorIds: input.draftingAgentActorIds,
        onBeforeItemIssue: input.isPreview ? undefined : this.#ctx.testHooks?.onBeforeInvestigationItem,
      })
    }

    if (groupKind === 'prescription-sheet') {
      const executor = this.#ctx.optional.pharmacyExecutor
      if (executor === undefined) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
          '门诊药房处方执行器尚未装配',
          422,
        )
      }
      return executor.executePrescriptionSheetGroup({
        context: input.context,
        caseId: input.subject.subjectId,
        encounterId: input.outpatientBaseline.encounterId,
        payload,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        clinicalOverride: input.clinicalOverride,
        draftingAgentActorIds: input.draftingAgentActorIds,
      })
    }

    if (groupKind === 'medication-conclusion') {
      const executor = this.#ctx.optional.pharmacyExecutor
      if (executor === undefined) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
          '门诊用药结论执行器尚未装配',
          422,
        )
      }
      return executor.executeMedicationConclusionGroup({
        context: input.context,
        caseId: input.subject.subjectId,
        encounterId: input.outpatientBaseline.encounterId,
        payload,
        expectedVersions: input.expectedVersions,
        idempotencyKey: input.idempotencyKey,
        draftingAgentActorIds: input.draftingAgentActorIds,
      })
    }

    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
      `组类型 "${groupKind}" 尚未装配执行器`,
      422,
    )
  }

  resolveDraftingAgentActorIds(
    context: ActorContext,
    changesetId: string,
    groupId: string,
    allGroups?: readonly ClinicalChangesetGroupRow[],
  ): string[] {
    // 若该组经同事接手创建，沿 superseded_by_group_id 逆向追溯原组以保留智能体起草人 Provenance
    const lineageGroupIds = new Set<string>([groupId])
    if (allGroups !== undefined) {
      let expanded = true
      while (expanded) {
        expanded = false
        for (const candidate of allGroups) {
          if (
            candidate.superseded_by_group_id !== null
            && lineageGroupIds.has(candidate.superseded_by_group_id)
            && !lineageGroupIds.has(candidate.group_id)
          ) {
            lineageGroupIds.add(candidate.group_id)
            expanded = true
          }
        }
      }
    }

    const auditIds = this.#ctx.auditQuery.listAuditIdsByOperation(context, 'clinical-changeset.draft-adopted')
    const agentActorIds = new Set<string>()
    const expectedRef = `ClinicalChangeset/${changesetId}`

    for (const auditId of auditIds) {
      const resource = this.#ctx.tryReadFhirResource(context, 'AuditEvent', auditId)
      if (resource === undefined || !Array.isArray(resource.entity)) continue
      for (const rawEntity of resource.entity) {
        if (typeof rawEntity !== 'object' || rawEntity === null) continue
        const entity = rawEntity as {
          readonly what?: { readonly identifier?: { readonly value?: unknown } }
          readonly detail?: ReadonlyArray<{
            readonly type?: { readonly text?: unknown }
            readonly valueString?: unknown
          }>
        }
        if (entity.what?.identifier?.value !== expectedRef || !Array.isArray(entity.detail)) continue
        const groupProposersDetail = entity.detail.find(d => d.type?.text === 'groupProposers')
        if (typeof groupProposersDetail?.valueString === 'string') {
          try {
            const parsed = JSON.parse(groupProposersDetail.valueString) as unknown
            if (Array.isArray(parsed)) {
              for (const item of parsed) {
                if (
                  typeof item === 'object'
                  && item !== null
                  && typeof (item as { groupId?: unknown }).groupId === 'string'
                  && lineageGroupIds.has((item as { groupId: string }).groupId)
                  && typeof (item as { proposedByActorId?: unknown }).proposedByActorId === 'string'
                ) {
                  agentActorIds.add((item as { proposedByActorId: string }).proposedByActorId)
                }
              }
            }
          } catch {
            // 忽略畸形明细
          }
        }
      }
    }
    return [...agentActorIds]
  }

  buildDirectiveStructuredSummary(input: {
    readonly context: ActorContext
    readonly directiveKind: ClinicalDirectiveKind
    readonly investigationKind: ClinicalChangesetInvestigationKind | null
    readonly caseId: string
    readonly encounterId?: string | undefined
    readonly patientId: string
    readonly payload: Record<string, unknown>
  }): Record<string, unknown> {
    const base = {
      directiveKind: input.directiveKind,
      caseId: input.caseId,
      ...(input.encounterId === undefined ? {} : { encounterId: input.encounterId }),
      patientId: input.patientId,
    }
    const rawItems = z.array(z.record(z.string(), z.unknown())).parse(input.payload.items ?? [])
    const catalog = this.#ctx.optional.catalog
    const { workspaceId, epoch } = input.context
    const hospital = this.#ctx.optional.hospitalCatalog
    const pack = hospital?.getEpochBoundPack(workspaceId, epoch) ?? hospital?.getActivePack(workspaceId)
    const items = rawItems.map(item => {
      if (input.directiveKind === 'prescription-sheet' && typeof item.catalogItemId === 'string') {
        const local = catalog?.findOutpatientMedicationItem(workspaceId, epoch, item.catalogItemId)
        const product = local === undefined ? this.#ctx.optional.referenceData?.medicationById(input.context, item.catalogItemId) : undefined
        return { ...item, display: local?.name_zh ?? product?.genericName ?? pack?.standardMedications.find(medication => medication.id === item.catalogItemId)?.name ?? item.catalogItemId,
          ...(product === undefined ? {} : { strength: product.strength, packageDescription: product.packageDescription, manufacturer: product.manufacturer }),
        }
      }
      if (input.investigationKind === 'laboratory' && typeof item.catalogItemId === 'string') {
        const local = catalog?.findOutpatientCatalogItemById(workspaceId, epoch, item.catalogItemId)
          ?? catalog?.findDoctorOrderableLaboratoryService(workspaceId, epoch, item.catalogItemId)
        const concept = local === undefined ? this.#ctx.optional.referenceData?.laboratoryById(input.context, item.catalogItemId) : undefined
        return { ...item, display: local?.name_zh ?? concept?.display ?? pack?.catalog.investigations.find(investigation => investigation.id === item.catalogItemId)?.name ?? item.catalogItemId }
      }
      if (typeof item.serviceId === 'string' && (input.investigationKind === 'examination' || input.investigationKind === 'imaging' || input.investigationKind === 'pathology')) {
        const kind = input.investigationKind
        const configKey = kind === 'examination' ? 'examinationService' : kind === 'imaging' ? 'imagingService' : 'pathologyService'
        const row = catalog?.findActiveServiceByConfigKey(workspaceId, epoch, item.serviceId, configKey)
        const config = row === undefined ? undefined : z.record(z.string(), z.unknown()).parse(JSON.parse(row.config_json))
        const schema = kind === 'examination' ? examinationServiceSnapshotSchema : kind === 'imaging' ? imagingServiceSnapshotSchema : pathologyServiceSnapshotSchema
        const service = config === undefined ? undefined : schema.parse(config[configKey])
        if (kind !== 'pathology' || typeof item.sourceProcedureReference !== 'string') return { ...item, display: service?.name ?? item.serviceId }
        const evidence = this.#ctx.optional.resolveExternalEvidence?.()?.queryPatientEvidence({ context: { workspaceId, epoch }, subject: { kind: 'outpatient', id: input.caseId, patientId: input.patientId }, scope: 'visible-history-only' })
        const procedure = evidence?.status === 'ready' ? evidence.visibleHistoryRecords.find(record => record.resourceType === 'Procedure' && record.sourceReference === item.sourceProcedureReference) : undefined
        return { ...item, display: service?.name ?? item.serviceId, ...(procedure === undefined ? {} : { sourceProcedureDisplay: `${procedure.title} · ${procedure.clinicalDate}` }) }
      }
      return item
    })
    if (input.directiveKind === 'prescription-sheet') {
      return {
        ...base,
        items,
      }
    }
    if (input.directiveKind === 'medication-conclusion') {
      return {
        ...base,
        decision: input.payload.decision ?? 'no-medication',
        ...(typeof input.payload.reason === 'string' && input.payload.reason.length > 0
          ? { reason: input.payload.reason }
          : {}),
      }
    }
    return {
      ...base,
      investigationKind: input.investigationKind,
      items,
    }
  }

  freezeReturnConflict(submitted: { externalReceiptId: string; receipt: Record<string, unknown> }) {
    return {
      kind: 'ambiguous' as const,
      receipt: submitted.receipt,
      error: { code: 'CHANGESET_GROUP_MISMATCH', reason: 'stale-return-source', httpStatus: 409,
        message: `医院已受理，重签来源已变化，请核对回执 ${submitted.externalReceiptId}，勿重复提交` },
    }
  }

  async executeExternalWritePortAttempt(input: {
    readonly returnSource: ChangesetReturnSource | null
    readonly context: ActorContext
    readonly subject: ResolvedSubject
    readonly encounterId?: string | undefined
    readonly changesetId: string
    readonly groupId: string
    readonly groupKind: EnabledChangesetGroupKind
    readonly investigationKind: ClinicalChangesetInvestigationKind | null
    readonly orderAction: 'issue' | 'request-stop' | 'investigation-issue' | null
    readonly stepNo: number
    readonly payload: Record<string, unknown>
    readonly catalogOperationId: string
    readonly commandOperation: string
    readonly idempotencyKey: string
    readonly approvedByActorId: string
    readonly approvedAt: string
    readonly leaseVersion: number
  }): Promise<
    | {
        readonly kind: 'committed'
        readonly externalReceiptId: string
        readonly reconciledViaLookup: boolean
        readonly downstreamStatus?: ExternalClinicalWriteDownstreamState | undefined
        readonly receipt: Record<string, unknown>
      }
    | {
        readonly kind: 'failed'
        readonly error: ChangesetSignGroupError
      }
    | {
        readonly receipt?: Record<string, unknown>
        readonly kind: 'ambiguous'
        readonly error: ChangesetSignGroupError
      }
  > {
    if (input.returnSource && !this.#ctx.repository.findPendingReturnSource(input.context, input.changesetId, input.returnSource)) {
      return {
        kind: 'failed',
        error: {
          code: 'CHANGESET_GROUP_MISMATCH', message: '重签来源已失效，未发送外部申请',
          reason: 'stale-return-source', httpStatus: 409,
        },
      }
    }
    const externalPort = this.#ctx.optional.resolveExternalClinicalWrite?.()
    const writeKind = mapGroupToExternalWriteKind(input.groupKind, input.orderAction)
    if (externalPort === undefined || externalPort.provider === 'unconnected' || writeKind === null) {
      return {
        kind: 'failed',
        error: {
          code: 'EXTERNAL_WRITE_PORT_UNAVAILABLE',
          message: '外部临床写入端口未接入或不支持当前写入类型',
          reason: 'unconnected-or-unsupported',
          httpStatus: 409,
        },
      }
    }

    const externalPayload: Record<string, unknown> = {
      groupKind: input.groupKind,
      ...(input.investigationKind === null ? {} : { investigationKind: input.investigationKind }),
      ...(input.orderAction === null ? {} : { orderAction: input.orderAction }),
      subjectKind: input.subject.subjectKind,
      subjectId: input.subject.subjectId,
      content: input.payload,
    }

    let submitResult: OutboundWriteSubmitResult | undefined
    let submitThrownError: unknown
    try {
      submitResult = outboundWriteSubmitResultSchema.parse(await externalPort.submitCommand({
        idempotencyKey: input.idempotencyKey,
        changesetId: input.changesetId,
        stepIndex: input.stepNo,
        writeKind,
        patientId: input.subject.patientId,
        ...(input.encounterId === undefined ? {} : { encounterId: input.encounterId }),
        approvedByActorId: input.approvedByActorId,
        approvedAt: input.approvedAt,
        payload: externalPayload,
        leaseVersion: input.leaseVersion,
      }))
    } catch (error) {
      submitThrownError = error
    }

    if (submitResult !== undefined) {
      if (submitResult.status === 'submitted') {
        return {
          kind: 'committed',
          externalReceiptId: submitResult.externalReceiptId,
          reconciledViaLookup: false,
          receipt: {
            catalogOperationId: input.catalogOperationId,
            commandOperation: input.commandOperation,
            idempotencyKey: input.idempotencyKey,
            executionBinding: 'external-write-port',
            leaseVersion: input.leaseVersion,
            provider: submitResult.provider,
            externalReceiptId: submitResult.externalReceiptId,
            acceptedAt: submitResult.acceptedAt,
            ...(submitResult.externalStatus === undefined ? {} : { externalStatus: submitResult.externalStatus }),
            ...(submitResult.replayed === undefined ? {} : { replayed: submitResult.replayed }),
          },
        }
      }

      if (submitResult.status === 'rejected') {
        return {
          kind: 'failed',
          error: {
            code: submitResult.rejectionCode,
            message: submitResult.reason,
            reason: submitResult.retryable ? 'external-rejected-retryable' : 'external-rejected',
            httpStatus: 409,
          },
        }
      }

      if (submitResult.status === 'unsupported') {
        return {
          kind: 'failed',
          error: {
            code: 'EXTERNAL_WRITE_UNSUPPORTED',
            message: submitResult.reason,
            reason: 'external-unsupported',
            httpStatus: 409,
          },
        }
      }
    }

    // 超时、抛出异常或对端返回 unknown：严禁换键重发，先按原确定性幂等键查询对端回执
    let lookupResult: OutboundWriteReceiptLookupResult | undefined
    let lookupThrownError: unknown
    try {
      lookupResult = outboundWriteReceiptLookupResultSchema.parse(await externalPort.lookupReceipt({
        idempotencyKey: input.idempotencyKey,
      }))
    } catch (error) {
      lookupThrownError = error
    }

    if (lookupResult !== undefined) {
      if (lookupResult.status === 'found' && lookupResult.submitStatus === 'submitted') {
        const externalReceiptId = lookupResult.externalReceiptId ?? `ext-reconciled:${input.idempotencyKey}`
        return {
          kind: 'committed',
          externalReceiptId,
          reconciledViaLookup: true,
          ...(lookupResult.downstreamStatus === undefined ? {} : { downstreamStatus: lookupResult.downstreamStatus }),
          receipt: {
            catalogOperationId: input.catalogOperationId,
            commandOperation: input.commandOperation,
            idempotencyKey: input.idempotencyKey,
            executionBinding: 'external-write-port',
            leaseVersion: input.leaseVersion,
            provider: lookupResult.provider,
            externalReceiptId,
            recordedAt: lookupResult.recordedAt,
            reconciledViaLookup: true,
            ...(lookupResult.downstreamStatus === undefined ? {} : { downstreamStatus: lookupResult.downstreamStatus }),
          },
        }
      }

      if (lookupResult.status === 'found' && lookupResult.submitStatus === 'rejected') {
        return {
          kind: 'failed',
          error: {
            code: lookupResult.rejectionCode ?? 'EXTERNAL_WRITE_REJECTED',
            message: lookupResult.reason ?? '经原幂等键查询回执确认对端已拒绝该写入',
            reason: 'lookup-confirmed-rejected',
            httpStatus: 409,
          },
        }
      }

      if (lookupResult.status === 'not-found') {
        return {
          kind: 'failed',
          error: {
            code: submitResult?.status === 'unknown'
              ? `EXTERNAL_WRITE_${submitResult.errorCode.toUpperCase().replaceAll('-', '_')}`
              : 'EXTERNAL_WRITE_NOT_APPLIED',
            message: lookupResult.reason
              ?? (submitResult?.status === 'unknown'
                ? `${submitResult.reason}（经原幂等键查询回执确认对端未执行，可原键重试或放弃）`
                : '外部写入超时或异常，经原幂等键查询回执确认对端未执行，可原键重试或放弃'),
            reason: 'lookup-confirmed-not-applied',
            httpStatus: 409,
          },
        }
      }
    }

    // 回执仍为 pending / unknown / unconnected 或查询失败：保持原键进入 ambiguous + 对账冻结
    const detailMessage = lookupResult?.status === 'pending'
      ? (lookupResult.reason ?? '外部写入对端仍在处理中，已进入对账冻结，须人工核实后登记对账结论')
      : lookupResult?.status === 'unknown' || lookupResult?.status === 'unconnected'
        ? lookupResult.reason
        : lookupThrownError instanceof Error
          ? lookupThrownError.message
          : submitResult?.status === 'unknown'
            ? submitResult.reason
            : submitThrownError instanceof Error
              ? submitThrownError.message
              : '外部写入结果不明且回执查询未决，已进入对账冻结'

    return {
      kind: 'ambiguous',
      error: {
        code: 'EXTERNAL_WRITE_OUTCOME_AMBIGUOUS',
        message: detailMessage,
        reason: lookupResult?.status === 'pending' ? 'external-pending-reconciliation' : 'external-outcome-ambiguous',
        httpStatus: 409,
      },
    }
  }
}
