import {
ambientSegmentReference,CHANGESET_GROUP_ROOT_PREFIX,
CHANGESET_GROUP_STEP_NO,
CHANGESET_PREVIEW_BUDGET_MS,classifyClinicalNoteDraft,CLINICAL_PROPOSAL_ERROR_CODES,clinicalDirectiveReceiptViewSchema,isAllowedAmbientField,parseChangesetFieldPath,type AdoptClinicalChangesetInput,type AdoptedDraftAuditEntry,type AmbientSourceLocator,type ChangesetAgentDraftEntry,type ChangesetReturnSource,type ChangesetSourceReference,type ClinicalChangesetInvestigationKind,type ClinicalDirectiveReceiptView,type EnabledChangesetGroupKind,
type EnabledChangesetSubjectKind
} from '@clinmesh/contracts/clinical-proposal'
import { type ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { ExternalEvidenceSourcePort } from '@clinmesh/contracts/narrow-ports'
import {
type ExternalClinicalWriteDownstreamState,
type ExternalClinicalWritePort
} from '@clinmesh/contracts/narrow-ports'
import { v7 as uuidv7 } from 'uuid'
import {
assertDemoProfileCapabilityAllowed,
AuditQuery,
ClinicalRequestContextRepository,
ExpectedVersionConflictError,
FhirRepositoryError,
ModuleDisabledError,
resolveActorKind,
type ActorContext,
type BusinessClock,
type ClinMeshDatabase,
type ClinMeshTelemetry,
type CommandExecutor,
type DemoProfileId,
type FhirRepository
} from '../../../kernel/index.ts'
import type { CdsPort } from '../../cds/ports.ts'
import type {
ClinicalReportedFactsPort
} from '../../clinical-evidence/ports.ts'
import type {
DiagnosticsChangesetExecutorPort,
DiagnosticsPort,
DiagnosticsPreparedBatchContext
} from '../../diagnostics/ports.ts'
import type { HospitalCatalogPort,HospitalCatalogRepository,ReferenceDataService } from '../../hospital-catalog/index.ts'
import type {
AccessJudgmentPort
} from '../../identity/ports.ts'
import type {
InpatientChangesetExecutorPort,
InpatientChangesetSignBaseline,
InpatientPort,
InpatientScopeLookupPort,
} from '../../inpatient/ports.ts'
import type { ClosureActionPort,PlanActions } from '../../longitudinal-care/ports.ts'
import type {
OutpatientChangesetExecutorPort,
OutpatientChangesetSignBaseline,
OutpatientPort,
OutpatientScopeLookupPort,
} from '../../outpatient/ports.ts'
import type { PharmacyChangesetExecutorPort,PharmacyPort } from '../../pharmacy/ports.ts'
import {
addLockedFieldPaths,
computeGroupPayloadSha256,
extractLockedFieldPathsFromPayload,
legacyClinicalDocumentToNotePayload,
legacyDiagnosisToGroupPayload,
legacyInvestigationToGroupPayload,
legacyPrescriptionToGroupPayload,
resolveChangesetAttentionReason
} from '../domain/changeset-rules.ts'
import { ClinicalProposalError } from '../domain/errors.ts'
import { objectiveReportSources,sameReportSources } from '../domain/reviewed-reports.ts'
import {
ClinicalProposalRepository,
parseAgentDraftsJson,
parseGroupPayloadJson,
parseLockedFieldPathsJson,
type ClinicalChangesetGroupRow,
type ClinicalChangesetRow,
type ClinicalDirectiveReceiptRow,
} from '../infra/clinical-proposal-repository.ts'
import type { closureChangesets } from '../infra/closure-changesets.ts'
import { planChangesets } from '../infra/plan-changesets.ts'
import type {
AmbientSourcePort,
ClinicalProposalTestHooks
} from '../ports.ts'
import { type PersonalItemSource } from '../ports.ts'


export interface ClinicalProposalServiceOptions {
  readonly demoProfile?: DemoProfileId | undefined
  readonly accessJudgment: AccessJudgmentPort
  readonly businessClock: BusinessClock
  readonly commands: CommandExecutor
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly now?: (() => Date) | undefined
  readonly telemetry?: ClinMeshTelemetry | undefined
}

export interface OptionalDependencies {
  hospitalCatalog?: HospitalCatalogPort | undefined
  catalog?: HospitalCatalogRepository | undefined
  referenceData?: ReferenceDataService | undefined
  resolveExternalEvidence?: (() => ExternalEvidenceSourcePort | undefined) | undefined
  reportedFacts?: ClinicalReportedFactsPort | undefined
  cds?: CdsPort | undefined
  diagnostics?: DiagnosticsPort | undefined
  diagnosticsExecutor?: DiagnosticsChangesetExecutorPort | undefined
  inpatient?: InpatientPort | undefined
  inpatientExecutor?: InpatientChangesetExecutorPort | undefined
  inpatientScopeLookup?: InpatientScopeLookupPort | undefined
  outpatient?: OutpatientPort | undefined
  outpatientExecutor?: OutpatientChangesetExecutorPort | undefined
  outpatientScopeLookup?: OutpatientScopeLookupPort | undefined
  pharmacy?: PharmacyPort | undefined
  pharmacyExecutor?: PharmacyChangesetExecutorPort | undefined
  resolveExternalClinicalWrite?: (() => ExternalClinicalWritePort | undefined) | undefined
}

export class StaleExternalLeaseError extends Error {
  readonly groupId: string
  readonly leaseVersion: number

  constructor(groupId: string, leaseVersion: number) {
    super(`外部写入尝试的租约版本已过期（groupId=${groupId}, leaseVersion=${leaseVersion}），晚到结果已忽略`)
    this.name = 'StaleExternalLeaseError'
    this.groupId = groupId
    this.leaseVersion = leaseVersion
  }
}

export class PreviewBudgetExceededError extends Error {
  readonly elapsedMs: number

  constructor(elapsedMs: number) {
    super(`Sign preview exceeded ${CHANGESET_PREVIEW_BUDGET_MS}ms budget (${elapsedMs.toFixed(1)}ms)`)
    this.name = 'PreviewBudgetExceededError'
    this.elapsedMs = elapsedMs
  }
}

export interface InternalGroupInput {
  readonly context: ActorContext
  readonly subject: ResolvedSubject
  readonly outpatientBaseline: OutpatientChangesetSignBaseline | undefined
  readonly inpatientBaseline: InpatientChangesetSignBaseline | undefined
  readonly plan: {
    readonly group: ClinicalChangesetGroupRow
    readonly groupKind: EnabledChangesetGroupKind
    readonly payload: Record<string, unknown>
  }
  readonly expectedVersions: Readonly<Record<string, string>>
  readonly idempotencyKey: string
  readonly prepared?: DiagnosticsPreparedBatchContext | undefined
  readonly clinicalOverride?: ClinicalOverrideInput | undefined
  readonly draftingAgentActorIds?: readonly string[] | undefined
  readonly isPreview: boolean
}

export interface ResolvedSubject {
  readonly subjectKind: EnabledChangesetSubjectKind
  readonly subjectId: string
  readonly patientId: string
}

export function addressableDrafts(group: ClinicalChangesetGroupRow, requested?: ReadonlySet<string>) {
  const drafts = parseAgentDraftsJson(group.agent_draft_json)
  const used = new Set<string>()
  const duplicates = new Set<string>()
  for (const { draftId } of drafts) {
    if (used.has(draftId)) {
      if (requested?.has(draftId)) {
        throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '同组旧草稿编号重复，请重读后按 groupId 和各条新编号分别处理', 409)
      }
      duplicates.add(draftId)
    }
    used.add(draftId)
  }
  if (!duplicates.size) return drafts
  return drafts.map((draft, index) => {
    if (!duplicates.has(draft.draftId)) return draft
    let attempt = 0
    let draftId: string
    do {
      draftId = `legacy-${computeGroupPayloadSha256({ groupId: group.group_id, draftId: draft.draftId, index, attempt: attempt++ })}`
    } while (used.has(draftId))
    used.add(draftId)
    return { ...draft, draftId }
  })
}

export function parseResourceReference(
  reference: string,
): { readonly resourceType: string; readonly id: string } | undefined {
  const slashIndex = reference.indexOf('/')
  if (slashIndex <= 0 || slashIndex >= reference.length - 1) return undefined
  return {
    resourceType: reference.slice(0, slashIndex),
    id: reference.slice(slashIndex + 1),
  }
}

export function mergeSourceReferences(
  existing: readonly ChangesetSourceReference[],
  additions: readonly ChangesetSourceReference[],
): ChangesetSourceReference[] {
  const byRef = new Map<string, ChangesetSourceReference>()
  for (const item of existing) byRef.set(item.reference, item)
  for (const item of additions) byRef.set(item.reference, item)
  return [...byRef.values()]
}

export function signedNoteFields(baseline: OutpatientChangesetSignBaseline | undefined) {
  return baseline?.latestSignedContent ? legacyClinicalDocumentToNotePayload(baseline.latestSignedContent) : {}
}

// 对话与后台分别保留一个候选。同一医生选定其中一稿后，另一稿一并失效。
export function alternateNote(a: ChangesetAgentDraftEntry, b: ChangesetAgentDraftEntry) {
  return !a.ambientSource && !b.ambientSource && a.fieldPath === b.fieldPath
    && a.proposedByActorId === b.proposedByActorId
    && a.turnId.startsWith('ambient-trigger:') !== b.turnId.startsWith('ambient-trigger:')
}

export function hiddenNote(draft: ChangesetAgentDraftEntry, drafts: readonly ChangesetAgentDraftEntry[]) {
  return draft.turnId.startsWith('ambient-trigger:') && drafts.some(other => alternateNote(draft, other))
}

export function previewDrafts(group: ClinicalChangesetGroupRow) {
  const drafts = parseAgentDraftsJson(group.agent_draft_json)
  return group.group_kind === 'clinical-note' ? drafts.filter(draft => !hiddenNote(draft, drafts)) : drafts
}

export function conflictsWithNote(
  group: ClinicalChangesetGroupRow,
  payload: Record<string, unknown>,
  draft: ChangesetAgentDraftEntry,
  signed: Record<string, unknown>,
): boolean {
  // 医生口述查体是待单独核实的原话，不是对已有查体的替换提议。
  if (draft.ambientSource?.examLane) return false
  const path = parseChangesetFieldPath('clinical-note', draft.fieldPath)
  return path?.kind === 'scalar' && classifyClinicalNoteDraft(payload[path.field] ?? signed[path.field], draft.value,
    group.field_origins?.[draft.fieldPath], parseLockedFieldPathsJson(group.locked_field_paths_json).includes(draft.fieldPath)) === 'conflict'
}


export function projectExternalDownstreamStatus(
  state: ExternalClinicalWriteDownstreamState | undefined,
):
  | {
      readonly status: 'accepted' | 'returned' | 'cancelled' | 'completed'
      readonly seq: number
      readonly source: 'external-system'
      readonly reason: string | null
      readonly updatedAt: string
    }
  | undefined {
  if (state === undefined) return undefined
  switch (state.status) {
    case 'accepted':
      return {
        status: 'accepted',
        seq: state.stateSequence,
        source: 'external-system',
        reason: state.detail ?? null,
        updatedAt: state.updatedAt,
      }
    case 'returned':
      return {
        status: 'returned',
        seq: state.stateSequence,
        source: 'external-system',
        reason: state.returnReason,
        updatedAt: state.updatedAt,
      }
    case 'cancelled':
      return {
        status: 'cancelled',
        seq: state.stateSequence,
        source: 'external-system',
        reason: state.reason,
        updatedAt: state.updatedAt,
      }
    case 'completed':
      return {
        status: 'completed',
        seq: state.stateSequence,
        source: 'external-system',
        reason: null,
        updatedAt: state.updatedAt,
      }
  }
}

export class ClinicalProposalContext {
  readonly accessJudgment: AccessJudgmentPort
  readonly auditQuery: AuditQuery
  readonly businessClock: BusinessClock
  readonly commands: CommandExecutor
  readonly demoProfile: DemoProfileId | undefined
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly now: () => Date
  readonly previewQueues = new Map<string, Promise<unknown>>()
  latestPreview: { changesetId: string; stamp: string } | undefined
  readonly repository: ClinicalProposalRepository
  readonly requestContexts: ClinicalRequestContextRepository
  readonly telemetry: ClinMeshTelemetry | undefined
  readonly optional: OptionalDependencies = {}
  testHooks: ClinicalProposalTestHooks | undefined
  draftSourceVersion: import('../ports.ts').ReadDraftSourceVersion | undefined
  ambientSource: AmbientSourcePort | undefined
  readonly itemSources = new Set<PersonalItemSource>()
  closureProposals?: { actions: ClosureActionPort; groups: ReturnType<typeof closureChangesets> } | undefined
  planActions: PlanActions | undefined

  constructor(options: ClinicalProposalServiceOptions) {
    this.demoProfile = options.demoProfile
    this.accessJudgment = options.accessJudgment
    this.auditQuery = new AuditQuery(options.database)
    this.businessClock = options.businessClock
    this.commands = options.commands
    this.database = options.database
    this.fhir = options.fhir
    this.now = options.now ?? (() => new Date())
    this.repository = new ClinicalProposalRepository(options.database)
    this.requestContexts = new ClinicalRequestContextRepository(options.database)
    this.telemetry = options.telemetry
  }

  attachDraftSourceReader(reader: import('../ports.ts').ReadDraftSourceVersion | undefined) {
    this.draftSourceVersion = reader
  }

  attachAmbientSource(port: AmbientSourcePort | undefined) {
    this.ambientSource = port
  }

  resolveAmbient(context: ActorContext, subject: ResolvedSubject, locator: AmbientSourceLocator, path: string, value: unknown) {
    const source = subject.subjectKind === 'outpatient' ? this.ambientSource?.resolve(context, subject, locator) : undefined
    if (!source || source.text !== value || !isAllowedAmbientField(source, path)) {
      throw new ClinicalProposalError('PHYSICAL_EXAM_SOURCE_NOT_ALLOWED', '听写原句、时间、专道或诊次不匹配', 422)
    }
    return source
  }

  setTestHooks(hooks: ClinicalProposalTestHooks | undefined): void {
    this.testHooks = hooks
  }

  attachOptionalDependencies(deps: OptionalDependencies): void {
    this.optional.hospitalCatalog = deps.hospitalCatalog
    this.optional.catalog = deps.catalog
    this.optional.referenceData = deps.referenceData
    this.optional.resolveExternalEvidence = deps.resolveExternalEvidence
    this.optional.reportedFacts = deps.reportedFacts
    this.optional.cds = deps.cds
    this.optional.diagnostics = deps.diagnostics
    this.optional.diagnosticsExecutor = deps.diagnosticsExecutor
    this.optional.inpatient = deps.inpatient
    this.optional.inpatientExecutor = deps.inpatientExecutor
    this.optional.inpatientScopeLookup = deps.inpatientScopeLookup
    this.optional.outpatient = deps.outpatient
    this.optional.outpatientExecutor = deps.outpatientExecutor
    this.optional.outpatientScopeLookup = deps.outpatientScopeLookup
    this.optional.pharmacy = deps.pharmacy
    this.optional.pharmacyExecutor = deps.pharmacyExecutor
    this.optional.resolveExternalClinicalWrite = deps.resolveExternalClinicalWrite
  }

  attachExternalClinicalWriteResolver(
    resolver: (() => ExternalClinicalWritePort | undefined) | undefined,
  ): void {
    this.optional.resolveExternalClinicalWrite = resolver
  }

  clearOptionalDependencies(): void {
    this.optional.hospitalCatalog = undefined
    this.optional.catalog = undefined
    this.optional.referenceData = undefined
    this.optional.resolveExternalEvidence = undefined
    this.optional.reportedFacts = undefined
    this.optional.cds = undefined
    this.optional.diagnostics = undefined
    this.optional.diagnosticsExecutor = undefined
    this.optional.inpatient = undefined
    this.optional.inpatientExecutor = undefined
    this.optional.inpatientScopeLookup = undefined
    this.optional.outpatient = undefined
    this.optional.outpatientExecutor = undefined
    this.optional.outpatientScopeLookup = undefined
    this.optional.pharmacy = undefined
    this.optional.pharmacyExecutor = undefined
    this.optional.resolveExternalClinicalWrite = undefined
  }

  plans(context: ActorContext) {
    if (!this.planActions) throw new ClinicalProposalError('CHANGESET_GROUP_KIND_NOT_ENABLED', '计划模块未开启', 422)
    return planChangesets(this.database, this.repository, this.planActions, context, () => this.currentTime(context))
  }

  registerPersonalItemSource(source: PersonalItemSource) {
    this.itemSources.add(source)
    return () => { this.itemSources.delete(source) }
  }

  currentReportSources(context: ActorContext, caseId: string) {
    const diagnostics = this.optional.diagnostics
    if (!diagnostics) return
    if (!diagnostics.pendingSameVisitReview(context, caseId)) return
    const requests = [
      ...diagnostics.examinationState(context, caseId).requests,
      ...(diagnostics.laboratoryState(context, caseId)?.requests ?? []),
      ...diagnostics.imagingState(context, caseId).requests,
      ...diagnostics.pathologyState(context, caseId).requests,
    ]
    const sources = objectiveReportSources(requests)
    if (!sources.length) return

    return { sources, historical: objectiveReportSources(requests, true) }
  }

  reportSummaryStale(context: ActorContext, caseId: string, group: ClinicalChangesetGroupRow): boolean {
    if (!group.report_summary) return false
    const current = this.currentReportSources(context, caseId)
    return !current || !sameReportSources(group.report_summary.sources, current.sources)
  }

  assertCurrentReports(context: ActorContext, caseId: string, group: ClinicalChangesetGroupRow) {
    if (!group.report_summary) return
    const current = this.currentReportSources(context, caseId)
    if (!current || !sameReportSources(group.report_summary.sources, current.sources)) {
      throw new ClinicalProposalError('CHANGESET_PREVIEW_STALE', '辅助检查引用的报告有变化，请重新确认当前版本并核对草稿。', 409)
    }
    if (group.report_summary.reviewFields?.length) {
      throw new ClinicalProposalError('CHANGESET_PREVIEW_STALE', '报告已更正，请重新核对本次评估或处置。', 409,
        { reviewFields: group.report_summary.reviewFields })
    }
    const value = parseGroupPayloadJson(group.payload_json).auxiliaryExamination ?? group.report_summary.previous
    if (typeof value === 'string' && current.historical.some(old => value.includes(old.line))) {
      throw new ClinicalProposalError('CHANGESET_PREVIEW_STALE', '辅助检查仍有旧版报告，请核对并更新该段后再签署。', 409)
    }
  }


  refreshDownstreamAttention(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, changesetId: string, now: string): void {
    const reason = resolveChangesetAttentionReason(this.repository.listGroupsByChangeset(context, changesetId))
    this.repository.updateChangesetAttentionState(context, { changesetId, nextStatus: reason === null ? 'open' : 'attention-required', attentionReason: reason, updatedAt: now })
  }


  planSuggestion(context: ActorContext, kind: AdoptClinicalChangesetInput['subjectKind'], id: string) {
    if (kind !== 'outpatient' && kind !== 'patient') return
    const row = this.repository.findOpenChangesetBySubject(context, kind, id)
    if (!row) return
    const group = this.repository.listGroupsByChangeset(context, row.changeset_id)
      .find(item => item.group_kind === 'longitudinal-action' && item.status === 'draft')
    if (!group) return
    const [entry] = parseAgentDraftsJson(group.agent_draft_json)
    if (entry) return { groupId: group.group_id, changesetId: row.changeset_id, entry }
  }

  recordPlanAdoption(context: ActorContext, suggestion: { groupId: string; changesetId: string; entry: ChangesetAgentDraftEntry },
    mode: AdoptedDraftAuditEntry['mode']) {
    const { entry, groupId, changesetId } = suggestion
    const audit = { groupId, mode, draftId: entry.draftId, fieldPath: entry.fieldPath, kind: entry.kind,
      proposedByActorId: entry.proposedByActorId, proposedByPractitionerRoleId: entry.proposedByPractitionerRoleId,
      adoptedByActorId: context.actorId, adoptedByPractitionerRoleId: context.practitionerRoleId ?? null, staleConfirmed: false }
    this.recordAdoptionAudit(context, changesetId, [audit])
    return audit
  }


  currentTime(context: ActorContext): string {
    return this.businessClock.tryNow({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      scenarioRunId: context.scenarioRunId,
    }) ?? this.now().toISOString()
  }

  assertProposeActor(context: ActorContext): void {
    if (resolveActorKind(context) !== 'agent') {
      throw new ClinicalProposalError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        'clinical-changeset.propose 仅允许智能体主体调用',
        403,
      )
    }
  }

  assertClinicianActor(context: ActorContext): void {
    const kind = resolveActorKind(context)
    if (kind === 'human') return
    if (kind === 'agent' && context.agentGrantPurpose === 'evaluation') return
    throw new ClinicalProposalError(
      'OPERATION_IDENTITY_NOT_ALLOWED',
      '仅限人类医生或沙箱评测授权代理执行待签批变更编辑、采纳、丢弃、预演、签批与恢复操作',
      403,
    )
  }

  resolveAndAuthorizeSubject(
    context: ActorContext,
    subjectKind: EnabledChangesetSubjectKind,
    subjectId: string,
    mode: 'read' | 'write',
  ): ResolvedSubject {
    if (subjectKind === 'outpatient' && context.roleCode !== 'outpatient-doctor') {
      throw new ClinicalProposalError(
        'ROLE_NOT_ALLOWED',
        `岗位 "${context.roleCode}" 无权访问门诊待签批变更`,
        403,
      )
    }
    if (subjectKind === 'inpatient' && context.roleCode !== 'inpatient-doctor') {
      throw new ClinicalProposalError(
        'ROLE_NOT_ALLOWED',
        `岗位 "${context.roleCode}" 无权访问住院待签批变更`,
        403,
      )
    }

    const patientId = this.resolveSubjectPatientId(context, subjectKind, subjectId)
    if (patientId === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
        `未找到指定${subjectKind === 'outpatient' ? '门诊病例' : '住院记录'} "${subjectId}"`,
        404,
      )
    }

    if (mode === 'read') {
      this.accessJudgment.assertSubjectRead(context, { subjectKind, subjectId, patientId })
    } else {
      this.accessJudgment.assertSubjectWrite(context, { subjectKind, subjectId, patientId })
    }

    return { subjectKind, subjectId, patientId }
  }

  resolveSubjectPatientId(
    context: ActorContext,
    subjectKind: EnabledChangesetSubjectKind,
    subjectId: string,
  ): string | undefined {
    if (subjectKind === 'outpatient') {
      const fromPort = this.optional.outpatient?.resolveOutpatientSubjectSummary?.(context, subjectId)
      if (fromPort !== undefined) return fromPort.patientId
      const fromScope = this.optional.outpatientScopeLookup?.findCaseScopeByCaseId(context, subjectId)
      if (fromScope !== undefined) return fromScope.patientId
      return this.requestContexts.findByCaseId(context, subjectId)?.patient_id
    }
    const fromScope = this.optional.inpatientScopeLookup?.findAdmissionPatientScope(context, subjectId)
    if (fromScope !== undefined) return fromScope.patientId
    const fromCtx = this.requestContexts.findByCaseId(context, subjectId)
    if (fromCtx !== undefined) return fromCtx.patient_id
    if (this.optional.inpatient !== undefined) {
      try {
        return this.optional.inpatient.readAdmissionBinding(context, subjectId).patientId
      } catch {
        return undefined
      }
    }
    return undefined
  }

  ensureWritableChangesetForMutation(
    context: ActorContext,
    subject: ResolvedSubject,
    expectedRev: number,
    now: string,
  ): {
    readonly changesetId: string
    readonly createdNew: boolean
    readonly expectedRevForBump: number
  } {
    const existing = this.repository.findOpenChangesetBySubject(context, subject.subjectKind, subject.subjectId)
    if (existing === undefined) {
      if (expectedRev !== 0) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
          `待签批变更尚不存在，期望修订号应为 0（当前传入 ${expectedRev}）`,
          409,
        )
      }
      const changesetId = uuidv7()
      this.repository.insertChangeset(context, {
        changesetId,
        patientId: subject.patientId,
        subjectKind: subject.subjectKind,
        subjectId: subject.subjectId,
        openedByActorId: context.actorId,
        now,
      })
      return { changesetId, createdNew: true, expectedRevForBump: 0 }
    }
    if (existing.status === 'executing') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
        '待签批变更正在签批执行中，拒绝并发修改',
        409,
      )
    }
    if (existing.rev !== expectedRev) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
        `待签批变更当前修订号为 ${existing.rev}，与期望修订号 ${expectedRev} 不一致`,
        409,
        { currentRev: existing.rev, expectedRev },
      )
    }
    return {
      changesetId: existing.changeset_id,
      createdNew: false,
      expectedRevForBump: existing.rev,
    }
  }

  requireOpenWritableChangeset(
    context: ActorContext,
    subject: ResolvedSubject,
    expectedRev: number,
  ): ClinicalChangesetRow {
    const existing = this.repository.findOpenChangesetBySubject(context, subject.subjectKind, subject.subjectId)
    if (existing === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
        '当前就诊主体不存在未关闭的待签批变更',
        404,
      )
    }
    if (existing.status === 'executing') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
        '待签批变更正在签批执行中，拒绝并发修改',
        409,
      )
    }
    if (existing.rev !== expectedRev) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
        `待签批变更当前修订号为 ${existing.rev}，与期望修订号 ${expectedRev} 不一致`,
        409,
        { currentRev: existing.rev, expectedRev },
      )
    }
    return existing
  }

  finalizeChangesetRev(
    context: ActorContext,
    changesetId: string,
    createdNew: boolean,
    expectedRevForBump: number,
    now: string,
  ): number {
    if (createdNew) return 1
    const bumped = this.repository.incrementChangesetRevOptimistic(
      context,
      changesetId,
      expectedRevForBump,
      now,
    )
    if (!bumped) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
        '待签批变更修订号发生并发冲突，请重新读取后重试',
        409,
      )
    }
    return expectedRevForBump + 1
  }

  resolveOrCreateGroupForPropose(
    context: ActorContext,
    input: {
      readonly changesetId: string
      readonly groupIdHint?: string | undefined
      readonly groupKind: EnabledChangesetGroupKind
      readonly investigationKind: ClinicalChangesetInvestigationKind | null
      readonly orderAction: 'issue' | 'request-stop' | 'investigation-issue' | null
      readonly now: string
    },
  ): ClinicalChangesetGroupRow {
    if (input.groupKind === 'inpatient-order') {
      if (input.groupIdHint !== undefined) {
        const existing = this.repository.findGroupById(context, input.changesetId, input.groupIdHint)
        if (existing !== undefined) {
          if (existing.group_kind !== input.groupKind || existing.order_action !== input.orderAction) {
            throw new ClinicalProposalError(
              'CHANGESET_GROUP_MISMATCH',
              '指定的组编号与当前组类型或医嘱动作不一致',
              409,
              {
                groupId: existing.group_id,
                storedGroupKind: existing.group_kind,
                requestedGroupKind: input.groupKind,
                storedOrderAction: existing.order_action,
                requestedOrderAction: input.orderAction,
              },
            )
          }
          this.assertGroupEditableForSlot(existing)
          return existing
        }
      }
      const groupId = input.groupIdHint ?? uuidv7()
      const createdSeq = this.repository.nextGroupCreatedSeq(context, input.changesetId)
      this.repository.insertDraftGroup(context, {
        changesetId: input.changesetId,
        groupId,
        groupKind: input.groupKind,
        investigationKind: null,
        orderAction: input.orderAction,
        stepNo: CHANGESET_GROUP_STEP_NO[input.groupKind],
        createdSeq,
        payloadJson: '{}',
        lockedFieldPathsJson: '[]',
        agentDraftJson: '[]',
        now: input.now,
      })
      return this.repository.findGroupById(context, input.changesetId, groupId)!
    }

    const openSlot = this.repository.findOpenSlotGroup(
      context,
      input.changesetId,
      input.groupKind,
      input.investigationKind,
    )
    if (openSlot !== undefined) {
      this.assertGroupEditableForSlot(openSlot)
      if (openSlot.group_kind !== input.groupKind) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
          `该用药槽位当前已存在 "${openSlot.group_kind}" 草稿，智能体不可直接切换为 "${input.groupKind}"`,
          409,
        )
      }
      return openSlot
    }

    const groupId = input.groupIdHint ?? uuidv7()
    const createdSeq = this.repository.nextGroupCreatedSeq(context, input.changesetId)
    this.repository.insertDraftGroup(context, {
      changesetId: input.changesetId,
      groupId,
      groupKind: input.groupKind,
      investigationKind: input.investigationKind,
      orderAction: null,
      stepNo: CHANGESET_GROUP_STEP_NO[input.groupKind],
      createdSeq,
      payloadJson: '{}',
      lockedFieldPathsJson: '[]',
      agentDraftJson: '[]',
      now: input.now,
    })
    return this.repository.findGroupById(context, input.changesetId, groupId)!
  }

  resolveOrCreateGroupForEdit(
    context: ActorContext,
    input: {
      readonly changesetId: string
      readonly subject: ResolvedSubject
      readonly groupIdHint?: string | undefined
      readonly groupKind: EnabledChangesetGroupKind
      readonly investigationKind: ClinicalChangesetInvestigationKind | null
      readonly orderAction: 'issue' | 'request-stop' | 'investigation-issue' | null
      readonly now: string
      readonly returnSource?: ChangesetReturnSource | undefined
      readonly skipLegacyImport: boolean
    },
  ): { readonly group: ClinicalChangesetGroupRow; readonly importedLegacy: boolean } {
    if (input.groupKind === 'inpatient-order') {
      if (input.groupIdHint !== undefined) {
        const existing = this.repository.findGroupById(context, input.changesetId, input.groupIdHint)
        if (existing !== undefined) {
          if (existing.group_kind !== input.groupKind || existing.order_action !== input.orderAction) {
            throw new ClinicalProposalError(
              'CHANGESET_GROUP_MISMATCH',
              '指定的组编号与当前组类型或医嘱动作不一致',
              409,
              {
                groupId: existing.group_id,
                storedGroupKind: existing.group_kind,
                requestedGroupKind: input.groupKind,
                storedOrderAction: existing.order_action,
                requestedOrderAction: input.orderAction,
              },
            )
          }
          this.assertGroupEditableForSlot(existing)
          return { group: existing, importedLegacy: false }
        }
      }
      const groupId = input.groupIdHint ?? uuidv7()
      const createdSeq = this.repository.nextGroupCreatedSeq(context, input.changesetId)
      this.repository.insertDraftGroup(context, {
        returnSource: input.returnSource,
        changesetId: input.changesetId,
        groupId,
        groupKind: input.groupKind,
        investigationKind: null,
        orderAction: input.orderAction,
        stepNo: CHANGESET_GROUP_STEP_NO[input.groupKind],
        createdSeq,
        payloadJson: '{}',
        lockedFieldPathsJson: '[]',
        agentDraftJson: '[]',
        now: input.now,
      })
      return {
        group: this.repository.findGroupById(context, input.changesetId, groupId)!,
        importedLegacy: false,
      }
    }

    const openSlot = this.repository.findOpenSlotGroup(
      context,
      input.changesetId,
      input.groupKind,
      input.investigationKind,
    )
    if (openSlot !== undefined) {
      this.assertGroupEditableForSlot(openSlot)
      if (openSlot.group_kind === input.groupKind) {
        // 若该组此前只有未采纳的智能体草稿且无医生内容，首次编辑仍导入旧路径未提交草稿
        const hasClinicianContent = openSlot.payload_json !== '{}' || openSlot.locked_field_paths_json !== '[]'
        if (!hasClinicianContent && !input.skipLegacyImport) {
          const legacyPayload = this.readUncommittedLegacyPayload(
            context,
            input.subject,
            input.groupKind,
            input.investigationKind,
          )
          if (legacyPayload !== undefined) {
            const importedLocks = addLockedFieldPaths(
              parseLockedFieldPathsJson(openSlot.locked_field_paths_json),
              extractLockedFieldPathsFromPayload(input.groupKind, legacyPayload),
            )
            this.repository.updateDraftGroup(context, {
              changesetId: input.changesetId,
              groupId: openSlot.group_id,
              payloadJson: JSON.stringify(legacyPayload),
              lockedFieldPathsJson: JSON.stringify(importedLocks),
              agentDraftJson: openSlot.agent_draft_json,
              updatedAt: input.now,
            })
            return {
              group: this.repository.findGroupById(context, input.changesetId, openSlot.group_id)!,
              importedLegacy: true,
            }
          }
        }
        return { group: openSlot, importedLegacy: false }
      }

      // 医生在共用用药槽位切换处方与无需用药：先丢弃旧草稿组，再建新组
      const discardedLocks = addLockedFieldPaths(
        parseLockedFieldPathsJson(openSlot.locked_field_paths_json),
        [CHANGESET_GROUP_ROOT_PREFIX[openSlot.group_kind as EnabledChangesetGroupKind]],
      )
      this.repository.discardDraftGroup(context, {
        changesetId: input.changesetId,
        groupId: openSlot.group_id,
        lockedFieldPathsJson: JSON.stringify(discardedLocks),
        updatedAt: input.now,
      })
    }

    const legacyPayload = input.skipLegacyImport
      ? undefined
      : this.readUncommittedLegacyPayload(context, input.subject, input.groupKind, input.investigationKind)
    const initialLockedPaths = legacyPayload === undefined
      ? []
      : extractLockedFieldPathsFromPayload(input.groupKind, legacyPayload)
    const groupId = input.groupIdHint ?? uuidv7()
    const createdSeq = this.repository.nextGroupCreatedSeq(context, input.changesetId)
    this.repository.insertDraftGroup(context, {
      returnSource: input.returnSource,
      changesetId: input.changesetId,
      groupId,
      groupKind: input.groupKind,
      investigationKind: input.investigationKind,
      orderAction: null,
      stepNo: CHANGESET_GROUP_STEP_NO[input.groupKind],
      createdSeq,
      payloadJson: JSON.stringify(legacyPayload ?? {}),
      lockedFieldPathsJson: JSON.stringify(initialLockedPaths),
      agentDraftJson: '[]',
      now: input.now,
    })
    return {
      group: this.repository.findGroupById(context, input.changesetId, groupId)!,
      importedLegacy: legacyPayload !== undefined,
    }
  }

  assertGroupEditableForSlot(group: ClinicalChangesetGroupRow): void {
    if (group.status === 'failed' || group.status === 'ambiguous' || group.reconciliation_state === 'frozen') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_ATTENTION_REQUIRED,
        `目标槽位存在待处理或对账冻结组（status=${group.status}），须先完成恢复处理后才能编辑或提出`,
        409,
        { groupId: group.group_id, status: group.status, reconciliationState: group.reconciliation_state },
      )
    }
    if (group.status === 'queued' || group.status === 'executing') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
        `目标组正在签批执行队列中（status=${group.status}），不可修改`,
        409,
        { groupId: group.group_id, status: group.status },
      )
    }
    if (group.status !== 'draft') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
        `目标组处于终态 "${group.status}"，不可再修改`,
        409,
        { groupId: group.group_id, status: group.status },
      )
    }
  }

  readUncommittedLegacyPayload(
    context: ActorContext,
    subject: ResolvedSubject,
    groupKind: EnabledChangesetGroupKind,
    investigationKind: ClinicalChangesetInvestigationKind | null,
  ): Record<string, unknown> | undefined {
    if (subject.subjectKind !== 'outpatient') return undefined
    if (groupKind === 'clinical-note') {
      const legacy = this.optional.outpatient?.readUncommittedLegacyDrafts?.(context, subject.subjectId)
      if (legacy?.clinicalDocument === undefined) return undefined
      const payload = legacyClinicalDocumentToNotePayload(legacy.clinicalDocument)
      return Object.keys(payload).length === 0 ? undefined : payload
    }
    if (groupKind === 'diagnosis-set') {
      const legacy = this.optional.outpatient?.readUncommittedLegacyDrafts?.(context, subject.subjectId)
      if (legacy?.diagnosis === undefined || legacy.diagnosis.length === 0) return undefined
      return legacyDiagnosisToGroupPayload(legacy.diagnosis)
    }
    if (groupKind === 'prescription-sheet') {
      const items = this.optional.pharmacy?.readUncommittedPrescriptionDraft?.(context, subject.subjectId)
      if (items === undefined || items.length === 0) return undefined
      return legacyPrescriptionToGroupPayload(items)
    }
    if (groupKind === 'investigation-batch' && investigationKind !== null) {
      const draft = this.optional.diagnostics?.readUncommittedInvestigationDraft?.(
        context,
        subject.subjectId,
        investigationKind,
      )
      if (draft === undefined) return undefined
      return legacyInvestigationToGroupPayload(draft)
    }
    return undefined
  }

  matchGroupFromList(
    groups: readonly ClinicalChangesetGroupRow[],
    target: {
      readonly groupId?: string | undefined
      readonly groupKind: EnabledChangesetGroupKind
      readonly investigationKind: ClinicalChangesetInvestigationKind | null
    },
  ): ClinicalChangesetGroupRow | undefined {
    if (target.groupId !== undefined) {
      return groups.find(g => g.group_id === target.groupId)
    }
    if (target.groupKind === 'inpatient-order') return undefined
    return groups.find(g => (
      g.status === 'draft'
      && g.group_kind === target.groupKind
      && (g.investigation_kind ?? null) === target.investigationKind
    ))
  }

  tryReadFhirResource(
    context: ActorContext,
    resourceType: string,
    id: string,
  ): Record<string, unknown> | undefined {
    try {
      return this.fhir.read(context, resourceType, id)
    } catch (error) {
      if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') {
        return undefined
      }
      throw error
    }
  }


  draftTargets(groups: readonly ClinicalChangesetGroupRow[], groupId: string | undefined, ids: ReadonlySet<string> | undefined) {
    const found = new Set<string>()
    return groups.filter(group => group.status === 'draft' && (groupId === undefined || group.group_id === groupId)).map(group => {
      const drafts = addressableDrafts(group, ids)
      if (ids) {
        for (const draft of drafts) {
          if (!ids.has(draft.draftId)) continue
          if (found.has(draft.draftId)) {
            throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '草稿编号匹配多条建议，请重新读取并指定 groupId 分组处理', 409)
          }
          found.add(draft.draftId)
        }
      }
      return { group, drafts }
    })
  }

  draftMatchesAdoptScope(
    input: AdoptClinicalChangesetInput,
    groupId: string,
    entry: ChangesetAgentDraftEntry,
  ): boolean {
    if (input.groupId !== undefined && input.groupId !== groupId) return false
    if (input.draftIds && !input.draftIds.includes(entry.draftId)) return false
    if (input.draftId !== undefined && input.draftId !== entry.draftId) return false
    if (input.fieldPath !== undefined && input.fieldPath !== entry.fieldPath) return false
    if (input.rowId !== undefined && (entry.rowId !== undefined
      ? entry.rowId !== input.rowId : !entry.fieldPath.includes(`[${input.rowId}]`))) return false
    if (entry.ambientSource?.examLane && input.scope !== 'entry') return false
    return true
  }

  assertStaleConfirmation(entry: ChangesetAgentDraftEntry, confirmStale: boolean | undefined): void {
    if (entry.stale && confirmStale !== true) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED,
        '所引用资料已更新，单条采纳过期草稿须医生显式确认（confirmStale: true）',
        409,
        { draftId: entry.draftId, staleReason: entry.staleReason },
      )
    }
  }

  toAdoptedAuditEntry(
    context: ActorContext,
    subject: ResolvedSubject,
    groupId: string,
    draft: ChangesetAgentDraftEntry,
    mode: 'explicit-adopt' | 'direct-edit',
    staleConfirmed: boolean,
  ): AdoptedDraftAuditEntry {
    if (draft.ambientSource) {
      const source = this.resolveAmbient(context, subject, draft.ambientSource, draft.fieldPath, draft.value)
      const references = draft.reportedFactReferences
      if (references?.length !== 1 || references[0]!.sourceReference !== ambientSegmentReference(source)
        || references[0]!.sourceVersion !== source.streamId) {
        throw new ClinicalProposalError('PHYSICAL_EXAM_SOURCE_NOT_ALLOWED', '听写原句引用与版本不匹配', 422)
      }
    }
    return {
      draftId: draft.draftId,
      groupId,
      fieldPath: draft.fieldPath,
      kind: draft.kind,
      proposedByActorId: draft.proposedByActorId,
      proposedByPractitionerRoleId: draft.proposedByPractitionerRoleId,
      adoptedByActorId: context.actorId,
      adoptedByPractitionerRoleId: context.practitionerRoleId ?? null,
      mode,
      reportedFactReferences: draft.reportedFactReferences ?? [],
      staleConfirmed,
    }
  }

  verifyAdoptedFacts(context: ActorContext, subject: ResolvedSubject, entries: readonly AdoptedDraftAuditEntry[]): void {
    const references = entries.flatMap(entry => entry.reportedFactReferences ?? [])
    if (references.length === 0) return
    if (this.optional.reportedFacts === undefined) {
      throw new ModuleDisabledError('clinical-evidence.reported-facts', 'clinical-evidence', '临床证据核验端口未启用，无法采纳自报事实草稿')
    }
    this.optional.reportedFacts.verifyInCurrentTransaction(context, {
      kind: subject.subjectKind, id: subject.subjectId, patientId: subject.patientId,
    }, references)
  }

  recordAdoptionAudit(
    context: ActorContext,
    changesetId: string,
    adoptedEntries: readonly AdoptedDraftAuditEntry[],
  ): void {
    this.commands.recordAuditEventInCurrentTransaction(
      context,
      'clinical-changeset.draft-adopted',
      {
        changesetId,
        adoptedEntries,
      },
      'success',
      {
        action: 'E',
        entityReference: `ClinicalChangeset/${changesetId}`,
        entityRole: 'clinical-changeset-adoption',
        details: [
          { type: 'adoptedDraftIds', value: adoptedEntries.map(item => item.draftId).join(',') },
          { type: 'proposerActorIds', value: [...new Set(adoptedEntries.map(item => item.proposedByActorId))].join(',') },
          {
            type: 'groupProposers',
            value: JSON.stringify(adoptedEntries.map(item => ({
              groupId: item.groupId,
              draftId: item.draftId,
              proposedByActorId: item.proposedByActorId,
            }))),
          },
          { type: 'adopterActorId', value: context.actorId },
          { type: 'adoptionModes', value: [...new Set(adoptedEntries.map(item => item.mode))].join(',') },
        ],
      },
    )
  }


  toDirectiveReceiptView(
    row: ClinicalDirectiveReceiptRow,
    investigationKind?: ClinicalChangesetInvestigationKind | null,
  ): ClinicalDirectiveReceiptView {
    return clinicalDirectiveReceiptViewSchema.parse({
      directiveId: row.directive_id,
      changesetId: row.changeset_id,
      groupId: row.group_id,
      patientId: row.patient_id,
      directiveKind: row.directive_kind,
      ...(investigationKind === undefined ? {} : { investigationKind }),
      status: row.copy_acknowledged_at === null ? 'pending-copy-acknowledgement' : 'acknowledged',
      authoredByActorId: row.authored_by_actor_id,
      authoredByPractitionerRoleId: row.authored_by_practitioner_role_id,
      structuredSummary: parseGroupPayloadJson(row.structured_summary_json),
      copyAcknowledgedAt: row.copy_acknowledged_at,
      copyAcknowledgedByActorId: row.copy_acknowledged_by_actor_id,
      createdAt: row.created_at,
    })
  }


  stalePreview(): ClinicalProposalError {
    return new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_PREVIEW_STALE,
      '预演快照已变化，请重新预演后再签批',
      409,
    )
  }


  assertGroupNotReconciliationFrozen(group: ClinicalChangesetGroupRow): void {
    if (
      group.status === 'ambiguous'
      || group.reconciliation_state === 'frozen'
      || (group.status === 'executing' && group.execution_binding === 'external-write-port')
    ) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_RECONCILIATION_FROZEN,
        `组 "${group.group_id}" 处于外部对账冻结态（status=${group.status}），禁止重试、退回草稿、放弃或同事接手，须经外部对账结果解锁`,
        409,
        {
          groupId: group.group_id,
          status: group.status,
          reconciliationState: group.reconciliation_state,
        },
      )
    }
  }


  assertExpectedVersionsCurrent(
    context: ActorContext,
    subject: ResolvedSubject,
    expectedVersions: Readonly<Record<string, string>>,
  ): void {
    this.assertFrozenExpectedVersionsUnchanged(context, expectedVersions)
    if (subject.subjectKind === 'outpatient' && this.optional.outpatientExecutor !== undefined) {
      const currentBaseline = this.optional.outpatientExecutor.readOutpatientSignBaseline(
        context,
        subject.subjectId,
      )
      const expectedCompositionEntries = Object.entries(expectedVersions)
        .filter(([ref]) => ref.startsWith('Composition/'))
      if (currentBaseline.latestSignedCompositionId !== undefined) {
        const currentRef = `Composition/${currentBaseline.latestSignedCompositionId}`
        const currentVersion = currentBaseline.latestSignedCompositionVersion ?? ''
        const expectedVersion = expectedVersions[currentRef]
        if (expectedVersion !== currentVersion) {
          const expectedEntry = expectedCompositionEntries[0]
          throw new ExpectedVersionConflictError(
            `已签署病历基线已变更（期望 ${expectedEntry === undefined ? 'none' : `${expectedEntry[0]}@${expectedEntry[1]}`}，当前 ${currentRef}@${currentVersion}），请重新预演后再签批`,
            {
              currentVersion,
              expectedVersion: expectedEntry === undefined ? 'none' : `${expectedEntry[0]}@${expectedEntry[1]}`,
              reference: currentRef,
            },
          )
        }
      } else if (expectedCompositionEntries.length > 0) {
        const [expectedRef, expectedVersion] = expectedCompositionEntries[0]!
        throw new ExpectedVersionConflictError(
          `已签署病历基线已变更（期望 ${expectedRef}@${expectedVersion}，当前无已签署病历），请重新预演后再签批`,
          {
            expectedVersion,
            reference: expectedRef,
          },
        )
      }
    }
  }

  assertFrozenExpectedVersionsUnchanged(
    context: ActorContext,
    frozenExpectedVersions: Readonly<Record<string, string>>,
  ): void {
    for (const [reference, expectedVersion] of Object.entries(frozenExpectedVersions)) {
      const parsedRef = parseResourceReference(reference)
      if (parsedRef === undefined) continue
      const resource = this.tryReadFhirResource(context, parsedRef.resourceType, parsedRef.id)
      const currentVersion = typeof resource?.meta === 'object' && resource.meta !== null
        ? (resource.meta as { readonly versionId?: unknown }).versionId
        : undefined
      if (resource === undefined || currentVersion !== expectedVersion) {
        throw new ExpectedVersionConflictError(
          `资源 ${reference} 版本已漂移（期望 ${expectedVersion}，当前 ${typeof currentVersion === 'string' ? currentVersion : 'missing'}），请退回草稿后重新预演签批`,
          {
            reference,
            expectedVersion,
            ...(typeof currentVersion === 'string' ? { currentVersion } : {}),
          },
        )
      }
    }
  }


  assertSigningDoctorActor(context: ActorContext): void {
    this.assertClinicianActor(context)
    if (context.practitionerRoleId === undefined || context.practitionerRoleId.trim().length === 0) {
      throw new ClinicalProposalError(
        'ROLE_NOT_ALLOWED',
        '签批与签批前预演需要有效的执业岗位绑定',
        403,
      )
    }
  }

  async serializeWorkspacePreview<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.previewQueues.get(workspaceId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(work)
    const cleanup = run
      .then(() => undefined, () => undefined)
      .finally(() => {
        if (this.previewQueues.get(workspaceId) === cleanup) {
          this.previewQueues.delete(workspaceId)
        }
      })
    this.previewQueues.set(workspaceId, cleanup)
    return run
  }

  assertGroupAllowed(group: ClinicalChangesetGroupRow): void {
    if (group.investigation_kind === 'pathology') {
      assertDemoProfileCapabilityAllowed(this.demoProfile, 'pathology-consultation', 'changeset:pathology')
    }
  }


  readOutpatientBaselineIfNeeded(
    context: ActorContext,
    subject: ResolvedSubject,
  ): OutpatientChangesetSignBaseline | undefined {
    if (subject.subjectKind !== 'outpatient') return undefined
    const executor = this.optional.outpatientExecutor
    if (executor === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
        '门诊签批执行器尚未装配',
        422,
      )
    }
    return executor.readOutpatientSignBaseline(context, subject.subjectId)
  }

  readInpatientBaselineIfNeeded(
    context: ActorContext,
    subject: ResolvedSubject,
  ): InpatientChangesetSignBaseline | undefined {
    if (subject.subjectKind !== 'inpatient') return undefined
    const executor = this.optional.inpatientExecutor
    if (executor === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
        '住院签批执行器尚未装配',
        422,
      )
    }
    return executor.readInpatientSignBaseline(context, subject.subjectId)
  }

}
