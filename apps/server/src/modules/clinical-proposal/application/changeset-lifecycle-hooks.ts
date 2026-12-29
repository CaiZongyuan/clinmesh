import {
CLINICAL_PROPOSAL_ERROR_CODES,
downstreamCorrectionSchema,
type ClinicalChangesetInvestigationKind
} from '@clinmesh/contracts/clinical-proposal'
import type { EncounterCompletionItem } from '@clinmesh/contracts/his'
import {
externalClinicalWriteCapabilitiesSchema,
outboundWriteReceiptLookupResultSchema,
type ExternalClinicalWriteStatusEventPayload
} from '@clinmesh/contracts/narrow-ports'
import { z } from 'zod'
import {
InboundMessageProcessingError,
withChangesetTelemetry,
type ActorContext,
type RepositoryContext
} from '../../../kernel/index.ts'
import type {
ClinicalEvidenceReportIngestedHookPayload,
ExternalDocumentEvidenceChangedHookPayload
} from '../../clinical-evidence/ports.ts'
import type {
DiagnosticsReportPublishedHookPayload
} from '../../diagnostics/ports.ts'
import type {
CareTeamTransferBlockReason,
CareTeamTransferBlockerInput
} from '../../identity/ports.ts'
import type { PharmacyDownstreamReturnExtension } from '../../pharmacy/ports.ts'
import {
hasAdoptedGroupContent,
mapGroupKindToCompletionTarget,
mapGroupToExternalWriteKind,
resolveChangesetAttentionReason
} from '../domain/changeset-rules.ts'
import { ClinicalProposalError } from '../domain/errors.ts'
import {
parseGroupPayloadJson
} from '../infra/clinical-proposal-repository.ts'
import type {
ExecutingChangesetStartupRecoverySummary
} from '../ports.ts'

import {
ClinicalProposalContext,
projectExternalDownstreamStatus
} from './service-context.ts'

export class ChangesetLifecycleHooks {
  readonly #ctx: ClinicalProposalContext

  constructor(ctx: ClinicalProposalContext) {
    this.#ctx = ctx
  }

  assertLegacyDraftWritable(input: {
    readonly context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>
    readonly caseId: string
    readonly groupKind: 'clinical-note' | 'diagnosis-set' | 'prescription-sheet' | 'investigation-batch'
    readonly investigationKind?: ClinicalChangesetInvestigationKind | undefined
    readonly operationId: string
  }): void {
    if (
      this.#ctx.repository.ownsOutpatientLegacyDraftGroup(
        input.context,
        input.caseId,
        input.groupKind,
        input.investigationKind,
      )
    ) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_OWNS_DRAFT,
        `当前门诊病例的 ${input.groupKind} 草稿已由待签批变更接管，禁止直接调用旧草稿操作 ${input.operationId}`,
        409,
        {
          caseId: input.caseId,
          groupKind: input.groupKind,
          ...(input.investigationKind === undefined ? {} : { investigationKind: input.investigationKind }),
          operationId: input.operationId,
        },
      )
    }
  }

  onExternalReportIngested(payload: ClinicalEvidenceReportIngestedHookPayload): void {
    if (payload.outcome !== 'created' && payload.outcome !== 'superseded') return
    this.#ctx.repository.markOpenAgentDraftsStaleForPatient(
      { workspaceId: payload.context.workspaceId, epoch: payload.context.epoch },
      payload.patientId,
      `external-report-ingested:${payload.diagnosticReportId}`,
      payload.recordedAt,
    )
  }

  onExternalDocumentChanged(payload: ExternalDocumentEvidenceChangedHookPayload): void {
    const targetRef = payload.supersededDocumentId ?? payload.documentId
    this.#ctx.repository.markOpenAgentDraftsStaleForPatient(
      { workspaceId: payload.context.workspaceId, epoch: payload.context.epoch },
      payload.patientId,
      `external-document-${payload.changeKind}:${targetRef}`,
      payload.recordedAt,
    )
  }


  summarizeReviewedReports(context: ActorContext, caseId: string, actor: ActorContext, recordAudit: (record: () => void) => void): void {
    const { outpatient } = this.#ctx.optional
    const baseline = outpatient?.readSameVisitNoteBaseline?.(context, caseId)
    if (!baseline) return
    const patientId = outpatient?.resolveOutpatientSubjectSummary?.(context, caseId)?.patientId
    if (!patientId) return
    const subject = { subjectKind: 'outpatient' as const, subjectId: caseId, patientId }
    if (!this.#ctx.accessJudgment.evaluateSubjectAccess(context, subject).canWrite) return
    const reviewed = this.#ctx.currentReportSources(context, caseId)
    if (!reviewed) return
    const { sources, historical } = reviewed
    const existing = this.#ctx.repository.findOpenChangesetBySubject(context, 'outpatient', caseId)
    if (existing && (existing.patient_id !== patientId || existing.status === 'executing')) return
    const slot = existing && this.#ctx.repository.findOpenSlotGroup(context, existing.changeset_id, 'clinical-note', null)
    if (slot && (slot.status !== 'draft' || slot.reconciliation_state === 'frozen')) return
    const now = this.#ctx.currentTime(actor)
    const { changesetId, createdNew, expectedRevForBump } = this.#ctx.ensureWritableChangesetForMutation(actor, subject, existing?.rev ?? 0, now)
    const { group } = this.#ctx.resolveOrCreateGroupForEdit(actor, {
      changesetId, subject, groupKind: 'clinical-note', investigationKind: null, orderAction: null,
      now, skipLegacyImport: !baseline.pendingDraft,
    })
    const payload = parseGroupPayloadJson(group.payload_json)
    const previous = baseline.auxiliaryExamination
    const text = sources.map(source => source.line).join('\n')
    const prior = group.report_summary
    for (const source of sources) {
      const same = prior?.sources.find(old => old.reportId === source.reportId && old.version === source.version && old.line === source.line)
      if (same?.decision) source.decision = same.decision
    }
    const auxiliary = payload.auxiliaryExamination ?? previous
    const corrected = prior?.sources.some(source => historical.some(old => old.reportId === source.reportId))
    const reviewFields = (['assessment', 'disposition'] as const).filter(field =>
      prior?.reviewFields?.includes(field) || (corrected && typeof payload[field] === 'string' && payload[field] !== baseline[field]))
    const obsoleteLines = historical.filter(old => typeof auxiliary === 'string' && auxiliary.includes(old.line)
      && (prior?.sources.some(source => source.reportId === old.reportId) || prior?.obsoleteLines?.includes(old.line)))
      .map(old => old.line)
    const updated = this.#ctx.repository.updateDraftGroup(actor, {
      changesetId, groupId: group.group_id, payloadJson: JSON.stringify(payload),
      lockedFieldPathsJson: group.locked_field_paths_json, agentDraftJson: group.agent_draft_json,
      reportSummary: { status: 'suggested', previous, sources, text,
        ...(obsoleteLines.length > 0 && { obsoleteLines }),
        ...(reviewFields.length > 0 && { reviewFields }),
      },
      updatedAt: now,
    })
    if (!updated) throw this.#ctx.stalePreview()
    const rev = this.#ctx.finalizeChangesetRev(actor, changesetId, createdNew, expectedRevForBump, now)
    recordAudit(() => this.#ctx.commands.recordAuditEventInCurrentTransaction(actor, 'clinical-changeset.summarize-reports',
      { changesetId, rev, caseId, apply: false, reportIds: sources.map(item => item.reportId) }, 'success', {
        entityReference: `ClinicalChangesetGroup/${group.group_id}`, entityRole: 'report-summary',
      }))
  }

  onDiagnosticsReportPublished(payload: DiagnosticsReportPublishedHookPayload): void {
    const now = this.#ctx.currentTime(payload.context)
    const scope = { workspaceId: payload.context.workspaceId, epoch: payload.context.epoch }
    const reason = `diagnostics-report-published:${payload.reportReference}`
    const patientId = this.#ctx.requestContexts.findByCaseId(scope, payload.caseId)?.patient_id
      ?? this.#ctx.optional.outpatientScopeLookup?.findCaseScopeByCaseId(scope, payload.caseId)?.patientId
      ?? this.#ctx.optional.inpatientScopeLookup?.findAdmissionPatientScope(scope, payload.caseId)?.patientId
    if (patientId !== undefined) {
      this.#ctx.repository.markOpenAgentDraftsStaleForPatient(scope, patientId, reason, now)
      return
    }
    this.#ctx.repository.markOpenAgentDraftsStaleForSubjectId(scope, payload.caseId, reason, now)
  }

  checkCareTeamTransferBlocker(
    input: Pick<CareTeamTransferBlockerInput, 'workspaceId' | 'epoch' | 'subjectKind' | 'subjectId'>,
  ): CareTeamTransferBlockReason | undefined {
    if (
      this.#ctx.repository.hasExecutingChangesetForSubject(
        { workspaceId: input.workspaceId, epoch: input.epoch },
        input.subjectKind,
        input.subjectId,
      )
    ) {
      return {
        code: CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
        message: '当前就诊主体存在正在签批执行中的待签批变更，暂不可转交照护团队责任',
        status: 409,
      }
    }
    return undefined
  }

  evaluateMedicationConclusionExtension(
    context: ActorContext,
    caseId: string,
  ): {
    readonly recorded: boolean
    readonly hasActivePrescription?: boolean | undefined
    readonly hasNoMedicationConclusion?: boolean | undefined
    readonly hasPendingDraft?: boolean | undefined
    readonly enforceWhenPharmacyDisabled?: boolean | undefined
    readonly source?: string | undefined
  } {
    const committed = this.#ctx.repository.findCommittedExternalMedicationGroupForOutpatientCase(context, caseId)
    if (committed !== undefined) {
      return {
        recorded: true,
        hasActivePrescription: committed.group_kind === 'prescription-sheet',
        hasNoMedicationConclusion: committed.group_kind === 'medication-conclusion',
        hasPendingDraft: false,
        enforceWhenPharmacyDisabled: true,
        source: committed.execution_binding === 'external-write-port'
          ? 'external-write-port'
          : 'structured-directive',
      }
    }
    return {
      recorded: false,
      hasActivePrescription: false,
      hasNoMedicationConclusion: false,
      hasPendingDraft: false,
      enforceWhenPharmacyDisabled: true,
      source: 'clinical-proposal-external-directive',
    }
  }

  listExternalGroupsForTracking(scope: Pick<ActorContext, 'workspaceId' | 'epoch'>, afterKey: string, limit: number) {
    return this.#ctx.repository.listExternalGroupsForTracking(scope, afterKey, limit)
  }

  applyExternalDownstreamStatus(context: ActorContext, payload: ExternalClinicalWriteStatusEventPayload): boolean {
    const group = this.#ctx.repository.findExternalGroupByExecutionKey(context, payload.idempotencyKey)
    if (group === undefined) throw new InboundMessageProcessingError('handler-error', '外部写入状态未匹配到本工作区的已提交签批组')
    const subject = this.#ctx.repository.findSessionReference(context, { changesetId: group.changeset_id })
    if (payload.patientId !== undefined && payload.patientId !== subject?.patientId) {
      throw new InboundMessageProcessingError('patient-unmatched', '外部写入状态的患者与原签批组不一致')
    }
    const receipt = parseGroupPayloadJson(group.receipt_json!)
    if (receipt.externalReceiptId !== payload.externalReceiptId || payload.changesetId !== undefined && payload.changesetId !== group.changeset_id
      || payload.writeKind !== undefined && (group.group_kind === 'longitudinal-action' || payload.writeKind !== mapGroupToExternalWriteKind(group.group_kind, group.order_action))) {
      throw new InboundMessageProcessingError('handler-error', '外部状态回执与原签批组不一致')
    }
    const projected = projectExternalDownstreamStatus(payload.downstreamStatus)!
    if (group.downstream_status === 'completed') {
      if (projected.status !== 'returned' && projected.status !== 'cancelled') {
        return this.#ctx.repository.advanceCompletedSequence(context, group, projected.seq)
      }
      const correction = downstreamCorrectionSchema.parse({
        downstreamStatus: projected.status, downstreamStatusSeq: projected.seq, downstreamSource: projected.source,
        downstreamReason: projected.reason, downstreamUpdatedAt: projected.updatedAt, returnResolution: 'correction',
        ...(payload.downstreamStatus.status === 'returned' ? { returnedBy: payload.downstreamStatus.returnedBy } : {}),
      })
      const snapshot = JSON.stringify(correction)
      if (!this.#ctx.repository.advanceCompletedSequence(context, group, projected.seq, snapshot)) return false
      this.#ctx.commands.recordAuditEventInCurrentTransaction(context, 'clinical-changeset.downstream-correction',
        { changesetId: group.changeset_id, groupId: group.group_id, correction }, 'success', {
          entityReference: `ClinicalChangesetGroup/${group.group_id}`, entityRole: 'downstream-return-history',
          details: [{ type: 'downstream-correction', value: snapshot }],
        })
      return true
    }
    const history = group.return_resolution === null ? undefined : { downstreamStatus: group.downstream_status, downstreamStatusSeq: group.downstream_status_seq,
      downstreamSource: group.downstream_source, downstreamReason: group.downstream_reason, downstreamUpdatedAt: group.downstream_updated_at,
      returnResolution: group.return_resolution, returnResolvedByGroupId: group.return_resolved_by_group_id, returnResolvedAt: group.return_resolved_at }
    const changed = this.#ctx.repository.updateDownstreamStatus(context, group, projected, JSON.stringify(history))
    if (changed) {
      if (history) {
        this.#ctx.commands.recordAuditEventInCurrentTransaction(context, 'clinical-changeset.downstream-return-superseded',
          { changesetId: group.changeset_id, groupId: group.group_id, history, nextStatusSeq: projected.seq }, 'success', {
            entityReference: `ClinicalChangesetGroup/${group.group_id}`, entityRole: 'downstream-return-history',
            details: [{ type: 'downstream-return', value: JSON.stringify(history) }],
          })
      }
      this.#ctx.refreshDownstreamAttention(context, group.changeset_id, projected.updatedAt)
    }
    return changed
  }

  async pollExternalDownstreamStatus(context: ActorContext, groupIdempotencyKey: string): Promise<void> {
    const port = this.#ctx.optional.resolveExternalClinicalWrite?.()
    if (port === undefined || port.provider === 'unconnected') return
    if (!externalClinicalWriteCapabilitiesSchema.parse(await port.getCapabilities()).supportsReceiptLookup) return
    const result = outboundWriteReceiptLookupResultSchema.parse(await port.lookupReceipt({ idempotencyKey: groupIdempotencyKey }))
    if (result.idempotencyKey !== groupIdempotencyKey || result.status !== 'found' || result.submitStatus !== 'submitted'
      || result.downstreamStatus === undefined || result.externalReceiptId === undefined) return
    const payload = { sourceSystem: 'external-receipt-lookup', idempotencyKey: groupIdempotencyKey,
      externalReceiptId: result.externalReceiptId, downstreamStatus: result.downstreamStatus }
    this.#ctx.commands.execute({ context, dataSchema: z.object({ changed: z.boolean() }).strict(), expectedVersions: {},
      idempotencyKey: `downstream:${groupIdempotencyKey}:${result.downstreamStatus.stateSequence}`,
      operation: 'inbound.external-clinical-write.status.ingest', input: payload }, () => ({
      data: { changed: this.applyExternalDownstreamStatus(context, payload) }, effects: [],
    }))
  }

  onInternalDownstreamReturned(input: Parameters<PharmacyDownstreamReturnExtension['onReturned']>[0]): void {
    const group = this.#ctx.repository.findCommittedInternalGroup(input.context, input.subjectKind, input.subjectId, input.resourceId)
    if (group === undefined) return
    if (this.#ctx.repository.updateDownstreamStatus(input.context, group, { status: 'returned', seq: (group.downstream_status_seq ?? 0) + 1,
      source: input.source, reason: input.reason, updatedAt: input.returnedAt })) {
      this.#ctx.refreshDownstreamAttention(input.context, group.changeset_id, input.returnedAt)
    }
  }


  getPrescriptionReturnChangesetStatus(
    context: ActorContext,
    caseId: string,
    prescriptionId: string,
  ): 'resolved' | 'unresolved' | 'untracked' {
    const group = this.#ctx.repository.findCommittedInternalGroup(
      context,
      'outpatient',
      caseId,
      prescriptionId,
    )
    if (group === undefined) return 'untracked'
    return group.return_resolution !== null ? 'resolved' : 'unresolved'
  }

  isPrescriptionReturnResolvedByChangeset(
    context: ActorContext,
    caseId: string,
    prescriptionId: string,
  ): boolean {
    return this.getPrescriptionReturnChangesetStatus(context, caseId, prescriptionId) === 'resolved'
  }

  evaluateEncounterCompletionConditions(
    context: ActorContext,
    caseId: string,
  ): readonly EncounterCompletionItem[] {
    const openChangeset = this.#ctx.repository.findOpenChangesetBySubject(context, 'outpatient', caseId)
    if (openChangeset === undefined) return []
    const groups = this.#ctx.repository.listGroupsByChangeset(context, openChangeset.changeset_id)
    const groupById = new Map(groups.map(group => [group.group_id, group]))
    const blockingGroup = groups.find(group => (
      group.status === 'queued'
      || group.status === 'executing'
      || group.status === 'failed'
      || group.status === 'ambiguous'
      || (
        group.status === 'draft'
        && hasAdoptedGroupContent(group.group_kind, parseGroupPayloadJson(group.payload_json))
      )
    ))
    const items: EncounterCompletionItem[] = [
      blockingGroup !== undefined
        ? {
            code: 'no-unsigned-adopted-changeset',
            status: 'incomplete',
            statusText: '存在已采纳但未签批的变更内容',
            target: mapGroupKindToCompletionTarget(blockingGroup.group_kind, blockingGroup.investigation_kind),
          }
        : {
            code: 'no-unsigned-adopted-changeset',
            status: 'complete',
            statusText: '无已采纳未签批变更内容',
            target: 'clinical-document',
          },
    ]

    const unresolvedReturns = groups.filter(group => group.status === 'committed' && group.return_resolution === null
      && (group.downstream_status === 'returned' || group.downstream_status === 'cancelled'))
    for (const returned of unresolvedReturns) {
      const code = returned.group_kind === 'investigation-batch' ? 'required-reports-acknowledged' : 'medication-conclusion-recorded'
      if (!items.some(item => item.code === code)) items.push({ code, status: 'incomplete',
        statusText: '存在尚未重签或放弃的下游退回，请先处理', target: mapGroupKindToCompletionTarget(returned.group_kind, returned.investigation_kind) })
    }

    const directives = this.#ctx.repository.listDirectiveReceiptsByChangeset(context, openChangeset.changeset_id)
    if (directives.length > 0) {
      const unacknowledged = directives.filter(directive => directive.copy_acknowledged_at === null)
      if (unacknowledged.length > 0) {
        const firstUnacked = unacknowledged[0]!
        const targetGroup = groupById.get(firstUnacked.group_id)
        const unackedSummary = unacknowledged
          .map(directive => `${directive.directive_id}(${directive.directive_kind})`)
          .join('、')
        items.push({
          code: 'structured-directives-acknowledged',
          status: 'incomplete',
          statusText: `存在待确认录入医院系统的结构化指令：${unackedSummary}`,
          target: mapGroupKindToCompletionTarget(
            firstUnacked.directive_kind,
            targetGroup?.investigation_kind ?? null,
          ),
        })
      } else {
        const firstDirective = directives[0]!
        const targetGroup = groupById.get(firstDirective.group_id)
        items.push({
          code: 'structured-directives-acknowledged',
          status: 'complete',
          statusText: '结构化指令均已确认录入',
          target: mapGroupKindToCompletionTarget(
            firstDirective.directive_kind,
            targetGroup?.investigation_kind ?? null,
          ),
        })
      }
    }

    return items
  }

  onEncounterCompleted(
    context: ActorContext,
    input: {
      readonly caseId: string
      readonly encounterId: string
      readonly completedAt: string
    },
  ): void {
    const openChangeset = this.#ctx.repository.findOpenChangesetBySubject(context, 'outpatient', input.caseId)
    if (openChangeset === undefined) return
    const { discardedAgentDrafts: discarded } = this.#ctx.repository.discardDraftGroupsAndCloseChangeset(context, {
      changesetId: openChangeset.changeset_id,
      closedReason: 'encounter-completed',
      closedAt: input.completedAt,
    })
    if (discarded.length > 0) {
      this.#ctx.commands.recordAuditEventInCurrentTransaction(
        context,
        'clinical-changeset.draft-auto-discarded',
        {
          changesetId: openChangeset.changeset_id,
          encounterId: input.encounterId,
          closedReason: 'encounter-completed',
          discardedDrafts: discarded,
        },
        'success',
        {
          action: 'E',
          entityReference: `ClinicalChangeset/${openChangeset.changeset_id}`,
          entityRole: 'clinical-changeset-close',
          details: [
            { type: 'closedReason', value: 'encounter-completed' },
            { type: 'discardedDraftIds', value: discarded.map(item => item.draftId).join(',') },
          ],
        },
      )
    }
    this.#ctx.commands.recordAuditEventInCurrentTransaction(
      context,
      'clinical-changeset.closed',
      {
        changesetId: openChangeset.changeset_id,
        encounterId: input.encounterId,
        closedReason: 'encounter-completed',
      },
      'success',
      {
        action: 'E',
        entityReference: `ClinicalChangeset/${openChangeset.changeset_id}`,
        entityRole: 'clinical-changeset-close',
        details: [
          { type: 'closedReason', value: 'encounter-completed' },
        ],
      },
    )
  }

  countUnsignedInpatientOrderDrafts(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): number {
    return this.#ctx.repository.countUnsignedInpatientOrderDrafts(context, admissionId)
  }

  onInpatientDeparted(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly departedAt: string
      readonly departureMethod?: string | undefined
    },
  ): void {
    const openChangeset = this.#ctx.repository.findOpenChangesetBySubject(context, 'inpatient', input.admissionId)
    if (openChangeset === undefined) return
    if (openChangeset.status === 'executing') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
        '当前住院存在正在签批执行中的待签批变更，暂不可办理离院',
        409,
        { changesetId: openChangeset.changeset_id, admissionId: input.admissionId },
      )
    }
    const { discardedGroupIds, discardedAgentDrafts } = this.#ctx.repository.discardDraftGroupsAndCloseChangeset(context, {
      changesetId: openChangeset.changeset_id,
      closedReason: 'discharged',
      closedAt: input.departedAt,
    })
    if (discardedGroupIds.length > 0 || discardedAgentDrafts.length > 0) {
      this.#ctx.commands.recordAuditEventInCurrentTransaction(
        context,
        'clinical-changeset.draft-auto-discarded',
        {
          changesetId: openChangeset.changeset_id,
          admissionId: input.admissionId,
          closedReason: 'discharged',
          discardedGroupIds,
          discardedDrafts: discardedAgentDrafts,
        },
        'success',
        {
          action: 'E',
          entityReference: `ClinicalChangeset/${openChangeset.changeset_id}`,
          entityRole: 'clinical-changeset-close',
          details: [
            { type: 'closedReason', value: 'discharged' },
            ...(discardedGroupIds.length === 0 ? [] : [{ type: 'discardedGroupIds', value: discardedGroupIds.join(',') }]),
            ...(discardedAgentDrafts.length === 0
              ? []
              : [{ type: 'discardedDraftIds', value: discardedAgentDrafts.map(item => item.draftId).join(',') }]),
          ],
        },
      )
    }
    this.#ctx.commands.recordAuditEventInCurrentTransaction(
      context,
      'clinical-changeset.closed',
      {
        changesetId: openChangeset.changeset_id,
        admissionId: input.admissionId,
        closedReason: 'discharged',
        ...(input.departureMethod === undefined ? {} : { departureMethod: input.departureMethod }),
      },
      'success',
      {
        action: 'E',
        entityReference: `ClinicalChangeset/${openChangeset.changeset_id}`,
        entityRole: 'clinical-changeset-close',
        details: [
          { type: 'closedReason', value: 'discharged' },
        ],
      },
    )
  }

  /**
   * 内核启动恢复步骤（全部模块启动完成后运行）：
   * 扫描残留 `executing` 状态的待签批变更，将内部执行中组置为 `failed` 并注明进程中断，
   * 将外部写端口组转入 `ambiguous` 对账冻结并标记待处理，并将尚未执行的 `queued` 组退回 `draft`，
   * 按 优先级更新变更状态至 `attention-required`（若未启动任何执行组则回到 `open`）。
   */
  recoverExecutingChangesetsOnStartup(): ExecutingChangesetStartupRecoverySummary {
    const executingChangesets = this.#ctx.repository.listAllExecutingChangesets()
    let recoveredChangesetCount = 0
    let interruptedInternalGroupCount = 0
    let interruptedExternalGroupCount = 0
    let revertedQueuedGroupCount = 0

    for (const changeset of executingChangesets) {
      const scope = { workspaceId: changeset.workspace_id, epoch: changeset.epoch }
      const recoveredAt = this.#ctx.businessClock.tryNow(scope) ?? this.#ctx.now().toISOString()

      withChangesetTelemetry(
        this.#ctx.telemetry,
        {
          stage: 'startup_recover',
          changesetId: changeset.changeset_id,
          ...(changeset.execution_run_id === null ? {} : { runId: changeset.execution_run_id }),
          subjectKind: changeset.subject_kind,
          workspaceId: changeset.workspace_id,
          epoch: changeset.epoch,
        },
        (recordMeta) => {
          const outcomeStats = this.#ctx.commands.runInTransaction(() => {
            const groups = this.#ctx.repository.listGroupsByChangeset(scope, changeset.changeset_id)
            let localInternal = 0
            let localExternal = 0
            let lastGroupId: string | undefined
            let lastGroupKind: string | undefined

            for (const group of groups) {
              if (group.status !== 'executing') continue
              lastGroupId = group.group_id
              lastGroupKind = group.group_kind
              if (group.execution_binding === 'external-write-port') {
                // 预留 外部写端口中断对账冻结分支
                const marked = this.#ctx.repository.markExecutingGroupInterruptedExternal(scope, {
                  changesetId: changeset.changeset_id,
                  groupId: group.group_id,
                  errorJson: JSON.stringify({
                    code: 'CHANGESET_PROCESS_INTERRUPTED',
                    message: '进程在外部写入执行期间意外中断，写入结果不明，已进入对账冻结',
                    reason: 'process-interrupted',
                    httpStatus: 409,
                  }),
                  updatedAt: recoveredAt,
                })
                if (marked) localExternal += 1
              } else {
                const marked = this.#ctx.repository.markExecutingGroupInterruptedInternal(scope, {
                  changesetId: changeset.changeset_id,
                  groupId: group.group_id,
                  errorJson: JSON.stringify({
                    code: 'CHANGESET_PROCESS_INTERRUPTED',
                    message: '进程在签批执行期间意外中断，本组事务已回滚，请确认后重试、回到草稿或交由同事接手',
                    reason: 'process-interrupted',
                    httpStatus: 409,
                  }),
                  updatedAt: recoveredAt,
                })
                if (marked) localInternal += 1
              }
            }

            const revertedQueued = this.#ctx.repository.revertQueuedGroupsToDraft(scope, {
              changesetId: changeset.changeset_id,
              updatedAt: recoveredAt,
            })

            const updatedGroups = this.#ctx.repository.listGroupsByChangeset(scope, changeset.changeset_id)
            const nextAttentionReason = resolveChangesetAttentionReason(updatedGroups)
            const recoveredAnyGroup = localInternal + localExternal + revertedQueued > 0
            const transitioned = changeset.status === 'executing' && changeset.execution_run_id !== null
              ? this.#ctx.repository.completeExecutionRun(scope, {
                  changesetId: changeset.changeset_id,
                  runId: changeset.execution_run_id,
                  nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
                  attentionReason: nextAttentionReason,
                  updatedAt: recoveredAt,
                })
              : recoveredAnyGroup && (changeset.status === 'open' || changeset.status === 'attention-required')
                ? this.#ctx.repository.updateChangesetAttentionState(scope, {
                    changesetId: changeset.changeset_id,
                    nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
                    attentionReason: nextAttentionReason,
                    updatedAt: recoveredAt,
                  })
                : false

            return {
              localInternal,
              localExternal,
              revertedQueued,
              transitioned,
              lastGroupId,
              lastGroupKind,
              nextAttentionReason,
            }
          })

          if (outcomeStats.transitioned) {
            recoveredChangesetCount += 1
          }
          interruptedInternalGroupCount += outcomeStats.localInternal
          interruptedExternalGroupCount += outcomeStats.localExternal
          revertedQueuedGroupCount += outcomeStats.revertedQueued

          recordMeta({
            outcome: outcomeStats.nextAttentionReason === null ? 'recovered_to_open' : 'interrupted_recovered',
            ...(outcomeStats.lastGroupId === undefined ? {} : { groupId: outcomeStats.lastGroupId }),
            groupKind: outcomeStats.lastGroupKind ?? 'batch',
            groupCount: outcomeStats.localInternal + outcomeStats.localExternal + outcomeStats.revertedQueued,
          })
        },
      )
    }

    return {
      recoveredChangesetCount,
      interruptedInternalGroupCount,
      interruptedExternalGroupCount,
      revertedQueuedGroupCount,
    }
  }

  // ── Operation 1: clinical-changeset.read ───────────────────────────────────

}
