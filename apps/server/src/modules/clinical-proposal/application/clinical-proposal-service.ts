import { assertInvestigationProposal } from './investigation-proposal.ts'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { planSourceSchema } from '@clinmesh/contracts/care-plan'
import { parsePlanDraft, planChangesets } from '../infra/plan-changesets.ts'
import type { PlanActions } from '../../longitudinal-care/ports.ts'
import { closureDraftSchema } from '@clinmesh/contracts/longitudinal-care'
import type { ClosureActionPort } from '../../longitudinal-care/ports.ts'
import type { closureChangesets } from '../infra/closure-changesets.ts'
import type { HospitalCatalogPort, HospitalCatalogRepository, ReferenceDataService } from '../../hospital-catalog/index.ts'
import { examinationServiceSnapshotSchema, imagingServiceSnapshotSchema, pathologyServiceSnapshotSchema } from '@clinmesh/contracts/his'
import type { ExternalEvidenceSourcePort } from '@clinmesh/contracts/narrow-ports'
import type { ClinicalReportedFactReference } from '@clinmesh/contracts/clinical-reported-fact'
import type {
  ClinicalReportedFactsPort,
  ExternalDocumentEvidenceChangedHookPayload,
} from '../../clinical-evidence/ports.ts'
import { ambientSegmentReference, isAllowedAmbientField, type AmbientDraftSource, type AmbientSourceLocator } from '@clinmesh/contracts/clinical-proposal'
import {
  CHANGESET_GROUP_ROOT_PREFIX,
  CHANGESET_GROUP_STEP_NO,
  CHANGESET_PREVIEW_BUDGET_MS,
  CHANGESET_PREVIEW_DEGRADED_MESSAGE,
  CHANGESET_SAGA_DEFINITION_VERSION,
  CLINICAL_PROPOSAL_ERROR_CODES,
  acknowledgeClinicalDirectiveDataSchema,
  downstreamCorrectionSchema,
  acknowledgeClinicalDirectiveInputSchema,
  adoptClinicalChangesetDataSchema,
  adoptClinicalChangesetInputSchema,
  changesetGroupSlotKey,
  changesetSignGroupErrorSchema,
  clinicalChangesetSignPreviewResultSchema,
  clinicalChangesetViewSchema,
  clinicalDirectiveReceiptViewSchema,
  dismissClinicalChangesetDataSchema,
  dismissClinicalChangesetInputSchema,
  restoreClinicalChangesetDataSchema,
  restoreClinicalChangesetInputSchema,
  editClinicalChangesetDataSchema,
  editClinicalChangesetInputSchema,
  isEnabledChangesetGroupKind,
  inspectDownstreamReturnOccupancy,
  classifyClinicalNoteDraft,
  parseChangesetFieldPath,
  previewClinicalChangesetSignInputSchema,
  previewClinicalChangesetSignResponseSchema,
  proposeClinicalChangesetDataSchema,
  proposeClinicalChangesetInputSchema,
  readClinicalChangesetQuerySchema,
  personalItemsResponseSchema,
  type PersonalItemsResponse,
  readClinicalChangesetResponseSchema,
  recoverClinicalChangesetDataSchema,
  recoverClinicalChangesetInputSchema,
  signClinicalChangesetDataSchema,
  signClinicalChangesetInputSchema,
  validateChangesetGroupPayload,
  type AcknowledgeClinicalDirectiveInput,
  type AcknowledgeClinicalDirectiveResponse,
  type AdoptClinicalChangesetInput,
  type AdoptClinicalChangesetResponse,
  type AdoptedDraftAuditEntry,
  type ChangesetFieldOriginsMap,
  type ChangesetAgentDraftEntry,
  type ChangesetSignGroupError,
  type ChangesetSignGroupOutcome,
  type ChangesetSignPreviewGroupResult,
  type ChangesetSignPreviewIssue,
  type ChangesetSourceReference,
  type ChangesetStaticPrecheckResult,
  type ClinicalChangesetGroupKind,
  type ClinicalChangesetGroupView,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetSubjectKind,
  type ClinicalChangesetView,
  type ClinicalDirectiveKind,
  type ClinicalDirectiveReceiptView,
  type DismissClinicalChangesetInput,
  type DismissClinicalChangesetResponse,
  type RestoreClinicalChangesetInput,
  type RestoreClinicalChangesetResponse,
  type ChangesetReturnSource,
  type EditClinicalChangesetInput,
  type EditClinicalChangesetResponse,
  type EnabledChangesetGroupKind,
  type EnabledChangesetSubjectKind,
  type PreviewClinicalChangesetSignInput,
  type PreviewClinicalChangesetSignResponse,
  type ProposeClinicalChangesetInput,
  type ProposeClinicalChangesetResponse,
  type ReadClinicalChangesetQuery,
  type ReadClinicalChangesetResponse,
  type RecoverClinicalChangesetInput,
  type RecoverClinicalChangesetResponse,
  type SignClinicalChangesetInput,
  type SignClinicalChangesetResponse,
} from '@clinmesh/contracts/clinical-proposal'
import { clinicalOverrideInputSchema, type ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { EncounterCompletionItem } from '@clinmesh/contracts/his'
import {
  externalClinicalWriteCapabilitiesSchema,
  type ExternalClinicalWriteStatusEventPayload,
  outboundWriteReceiptLookupResultSchema,
  outboundWriteSubmitResultSchema,
  type ExternalClinicalWriteCapabilities,
  type ExternalClinicalWriteDownstreamState,
  type ExternalClinicalWritePort,
  type OutboundWriteReceiptLookupResult,
  type OutboundWriteSubmitResult,
} from '@clinmesh/contracts/narrow-ports'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  AuditQuery,
  ClinicalRequestContextRepository,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  InboundMessageProcessingError,
  ModuleDisabledError,
  resolveActorKind,
  withChangesetTelemetry,
  withChangesetTelemetryAsync,
  type ActorContext,
  type BusinessClock,
  type ClinMeshDatabase,
  assertDemoProfileCapabilityAllowed,
  type DemoProfileId,
  type ClinMeshTelemetry,
  type CommandEffect,
  type CommandExecutor,
  type FhirRepository,
  type RecoveredCommandReceipt,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import type { CdsPort } from '../../cds/ports.ts'
import type { ClinicalEvidenceReportIngestedHookPayload } from '../../clinical-evidence/ports.ts'
import type {
  DiagnosticsChangesetExecutorPort,
  DiagnosticsPort,
  DiagnosticsPreparedBatchContext,
  DiagnosticsReportPublishedHookPayload,
} from '../../diagnostics/ports.ts'
import type {
  AccessJudgmentPort,
  CareTeamTransferBlockerInput,
  CareTeamTransferBlockReason,
} from '../../identity/ports.ts'
import type {
  InpatientChangesetExecutorPort,
  InpatientChangesetSignBaseline,
  InpatientPort,
  InpatientScopeLookupPort,
} from '../../inpatient/ports.ts'
import type {
  OutpatientChangesetExecutorPort,
  OutpatientChangesetSignBaseline,
  OutpatientPort,
  OutpatientScopeLookupPort,
} from '../../outpatient/ports.ts'
import type { PharmacyChangesetExecutorPort, PharmacyDownstreamReturnExtension, PharmacyPort } from '../../pharmacy/ports.ts'
import {
  addLockedFieldPaths,
  applyAgentDraftEntryToPayload,
  applyFieldClear,
  applyFieldSet,
  applyRowDelete,
  applyRowUpsert,
  assertEnabledGroupKind,
  assertEnabledSubjectKind,
  assertPhysicalExamProposalBoundary,
  computeGroupPayloadSha256,
  computePreviewPayloadDigest,
  extractLockedFieldPathsFromPayload,
  hasAdoptedGroupContent,
  isEmptyDraftGroup,
  isFieldPathLocked,
  legacyClinicalDocumentToNotePayload,
  legacyDiagnosisToGroupPayload,
  legacyInvestigationToGroupPayload,
  legacyPrescriptionToGroupPayload,
  mapGroupKindToCompletionTarget,
  mapGroupToExternalWriteKind,
  resolveChangesetAttentionReason,
  resolveDraftRowId,
  resolveGroupExecutionBinding,
  resolveGroupExecutionMetadata,
  sortGroupsForExecution,
} from '../domain/changeset-rules.ts'
import { ChangesetSignHardBlockError, ClinicalProposalError } from '../domain/errors.ts'
import {
  ClinicalProposalRepository,
  parseAgentDraftsJson,
  parseGroupPayloadJson,
  parseLockedFieldPathsJson,
  type ClinicalChangesetGroupRow,
  type ClinicalChangesetRow,
  type ClinicalDirectiveReceiptRow,
} from '../infra/clinical-proposal-repository.ts'
import { collectPersonalItems, type PersonalItemSource } from '../ports.ts'
import type {
  ClinicalProposalPort,
  ClinicalProposalTestHooks,
  AmbientSourcePort,
  ExecutingChangesetStartupRecoverySummary,
} from '../ports.ts'
import {
  classifyPreviewExecutionError,
  isHardSafetyBlockError,
  summarizeSignGroupError,
} from './changeset-sign-errors.ts'
import { applyReportChoices, objectiveReportSources, sameReportSources } from '../domain/reviewed-reports.ts'
import { runStaticPrecheck } from './static-precheck.ts'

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

interface OptionalDependencies {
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

class StaleExternalLeaseError extends Error {
  readonly groupId: string
  readonly leaseVersion: number

  constructor(groupId: string, leaseVersion: number) {
    super(`外部写入尝试的租约版本已过期（groupId=${groupId}, leaseVersion=${leaseVersion}），晚到结果已忽略`)
    this.name = 'StaleExternalLeaseError'
    this.groupId = groupId
    this.leaseVersion = leaseVersion
  }
}

class PreviewBudgetExceededError extends Error {
  readonly elapsedMs: number

  constructor(elapsedMs: number) {
    super(`Sign preview exceeded ${CHANGESET_PREVIEW_BUDGET_MS}ms budget (${elapsedMs.toFixed(1)}ms)`)
    this.name = 'PreviewBudgetExceededError'
    this.elapsedMs = elapsedMs
  }
}

interface InternalGroupInput {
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

interface ResolvedSubject {
  readonly subjectKind: EnabledChangesetSubjectKind
  readonly subjectId: string
  readonly patientId: string
}

function addressableDrafts(group: ClinicalChangesetGroupRow, requested?: ReadonlySet<string>) {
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

function parseResourceReference(
  reference: string,
): { readonly resourceType: string; readonly id: string } | undefined {
  const slashIndex = reference.indexOf('/')
  if (slashIndex <= 0 || slashIndex >= reference.length - 1) return undefined
  return {
    resourceType: reference.slice(0, slashIndex),
    id: reference.slice(slashIndex + 1),
  }
}

function mergeSourceReferences(
  existing: readonly ChangesetSourceReference[],
  additions: readonly ChangesetSourceReference[],
): ChangesetSourceReference[] {
  const byRef = new Map<string, ChangesetSourceReference>()
  for (const item of existing) byRef.set(item.reference, item)
  for (const item of additions) byRef.set(item.reference, item)
  return [...byRef.values()]
}

function signedNoteFields(baseline: OutpatientChangesetSignBaseline | undefined) {
  return baseline?.latestSignedContent ? legacyClinicalDocumentToNotePayload(baseline.latestSignedContent) : {}
}

// 对话与后台分别保留一个候选。同一医生选定其中一稿后，另一稿一并失效。
function alternateNote(a: ChangesetAgentDraftEntry, b: ChangesetAgentDraftEntry) {
  return !a.ambientSource && !b.ambientSource && a.fieldPath === b.fieldPath
    && a.proposedByActorId === b.proposedByActorId
    && a.turnId.startsWith('ambient-trigger:') !== b.turnId.startsWith('ambient-trigger:')
}

function hiddenNote(draft: ChangesetAgentDraftEntry, drafts: readonly ChangesetAgentDraftEntry[]) {
  return draft.turnId.startsWith('ambient-trigger:') && drafts.some(other => alternateNote(draft, other))
}

function previewDrafts(group: ClinicalChangesetGroupRow) {
  const drafts = parseAgentDraftsJson(group.agent_draft_json)
  return group.group_kind === 'clinical-note' ? drafts.filter(draft => !hiddenNote(draft, drafts)) : drafts
}

function conflictsWithNote(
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

export class ClinicalProposalService implements ClinicalProposalPort {
  readonly #accessJudgment: AccessJudgmentPort
  readonly #auditQuery: AuditQuery
  readonly #businessClock: BusinessClock
  readonly #commands: CommandExecutor
  readonly #demoProfile: DemoProfileId | undefined
  readonly #database: ClinMeshDatabase
  readonly #fhir: FhirRepository
  readonly #now: () => Date
  readonly #previewQueues = new Map<string, Promise<unknown>>()
  #latestPreview: { changesetId: string; stamp: string } | undefined
  readonly #repository: ClinicalProposalRepository
  readonly #requestContexts: ClinicalRequestContextRepository
  readonly #telemetry: ClinMeshTelemetry | undefined
  readonly #optional: OptionalDependencies = {}
  #testHooks: ClinicalProposalTestHooks | undefined
  #draftSourceVersion: import('../ports.ts').ReadDraftSourceVersion | undefined

  attachDraftSourceReader(reader: import('../ports.ts').ReadDraftSourceVersion | undefined) {
    this.#draftSourceVersion = reader
  }

  #ambientSource: AmbientSourcePort | undefined

  attachAmbientSource(port: AmbientSourcePort | undefined) {
    this.#ambientSource = port
  }

  #resolveAmbient(context: ActorContext, subject: ResolvedSubject, locator: AmbientSourceLocator, path: string, value: unknown) {
    const source = subject.subjectKind === 'outpatient' ? this.#ambientSource?.resolve(context, subject, locator) : undefined
    if (!source || source.text !== value || !isAllowedAmbientField(source, path)) {
      throw new ClinicalProposalError('PHYSICAL_EXAM_SOURCE_NOT_ALLOWED', '听写原句、时间、专道或诊次不匹配', 422)
    }
    return source
  }

  constructor(options: ClinicalProposalServiceOptions) {
    this.#demoProfile = options.demoProfile
    this.#accessJudgment = options.accessJudgment
    this.#auditQuery = new AuditQuery(options.database)
    this.#businessClock = options.businessClock
    this.#commands = options.commands
    this.#database = options.database
    this.#fhir = options.fhir
    this.#now = options.now ?? (() => new Date())
    this.#repository = new ClinicalProposalRepository(options.database)
    this.#requestContexts = new ClinicalRequestContextRepository(options.database)
    this.#telemetry = options.telemetry
  }

  setTestHooks(hooks: ClinicalProposalTestHooks | undefined): void {
    this.#testHooks = hooks
  }

  attachOptionalDependencies(deps: OptionalDependencies): void {
    this.#optional.hospitalCatalog = deps.hospitalCatalog
    this.#optional.catalog = deps.catalog
    this.#optional.referenceData = deps.referenceData
    this.#optional.resolveExternalEvidence = deps.resolveExternalEvidence
    this.#optional.reportedFacts = deps.reportedFacts
    this.#optional.cds = deps.cds
    this.#optional.diagnostics = deps.diagnostics
    this.#optional.diagnosticsExecutor = deps.diagnosticsExecutor
    this.#optional.inpatient = deps.inpatient
    this.#optional.inpatientExecutor = deps.inpatientExecutor
    this.#optional.inpatientScopeLookup = deps.inpatientScopeLookup
    this.#optional.outpatient = deps.outpatient
    this.#optional.outpatientExecutor = deps.outpatientExecutor
    this.#optional.outpatientScopeLookup = deps.outpatientScopeLookup
    this.#optional.pharmacy = deps.pharmacy
    this.#optional.pharmacyExecutor = deps.pharmacyExecutor
    this.#optional.resolveExternalClinicalWrite = deps.resolveExternalClinicalWrite
  }

  attachExternalClinicalWriteResolver(
    resolver: (() => ExternalClinicalWritePort | undefined) | undefined,
  ): void {
    this.#optional.resolveExternalClinicalWrite = resolver
  }

  clearOptionalDependencies(): void {
    this.#optional.hospitalCatalog = undefined
    this.#optional.catalog = undefined
    this.#optional.referenceData = undefined
    this.#optional.resolveExternalEvidence = undefined
    this.#optional.reportedFacts = undefined
    this.#optional.cds = undefined
    this.#optional.diagnostics = undefined
    this.#optional.diagnosticsExecutor = undefined
    this.#optional.inpatient = undefined
    this.#optional.inpatientExecutor = undefined
    this.#optional.inpatientScopeLookup = undefined
    this.#optional.outpatient = undefined
    this.#optional.outpatientExecutor = undefined
    this.#optional.outpatientScopeLookup = undefined
    this.#optional.pharmacy = undefined
    this.#optional.pharmacyExecutor = undefined
    this.#optional.resolveExternalClinicalWrite = undefined
  }

  // ── Extension Points (Injected into Lower Modules during link()) ───────────

  assertLegacyDraftWritable(input: {
    readonly context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>
    readonly caseId: string
    readonly groupKind: 'clinical-note' | 'diagnosis-set' | 'prescription-sheet' | 'investigation-batch'
    readonly investigationKind?: ClinicalChangesetInvestigationKind | undefined
    readonly operationId: string
  }): void {
    if (
      this.#repository.ownsOutpatientLegacyDraftGroup(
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
    this.#repository.markOpenAgentDraftsStaleForPatient(
      { workspaceId: payload.context.workspaceId, epoch: payload.context.epoch },
      payload.patientId,
      `external-report-ingested:${payload.diagnosticReportId}`,
      payload.recordedAt,
    )
  }

  onExternalDocumentChanged(payload: ExternalDocumentEvidenceChangedHookPayload): void {
    const targetRef = payload.supersededDocumentId ?? payload.documentId
    this.#repository.markOpenAgentDraftsStaleForPatient(
      { workspaceId: payload.context.workspaceId, epoch: payload.context.epoch },
      payload.patientId,
      `external-document-${payload.changeKind}:${targetRef}`,
      payload.recordedAt,
    )
  }

  #currentReportSources(context: ActorContext, caseId: string) {
    const diagnostics = this.#optional.diagnostics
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

  #reportSummaryStale(context: ActorContext, caseId: string, group: ClinicalChangesetGroupRow): boolean {
    if (!group.report_summary) return false
    const current = this.#currentReportSources(context, caseId)
    return !current || !sameReportSources(group.report_summary.sources, current.sources)
  }

  #assertCurrentReports(context: ActorContext, caseId: string, group: ClinicalChangesetGroupRow) {
    if (!group.report_summary) return
    const current = this.#currentReportSources(context, caseId)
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

  summarizeReviewedReports(context: ActorContext, caseId: string, actor: ActorContext, recordAudit: (record: () => void) => void): void {
    const { outpatient } = this.#optional
    const baseline = outpatient?.readSameVisitNoteBaseline?.(context, caseId)
    if (!baseline) return
    const patientId = outpatient?.resolveOutpatientSubjectSummary?.(context, caseId)?.patientId
    if (!patientId) return
    const subject = { subjectKind: 'outpatient' as const, subjectId: caseId, patientId }
    if (!this.#accessJudgment.evaluateSubjectAccess(context, subject).canWrite) return
    const reviewed = this.#currentReportSources(context, caseId)
    if (!reviewed) return
    const { sources, historical } = reviewed
    const existing = this.#repository.findOpenChangesetBySubject(context, 'outpatient', caseId)
    if (existing && (existing.patient_id !== patientId || existing.status === 'executing')) return
    const slot = existing && this.#repository.findOpenSlotGroup(context, existing.changeset_id, 'clinical-note', null)
    if (slot && (slot.status !== 'draft' || slot.reconciliation_state === 'frozen')) return
    const now = this.#currentTime(actor)
    const { changesetId, createdNew, expectedRevForBump } = this.#ensureWritableChangesetForMutation(actor, subject, existing?.rev ?? 0, now)
    const { group } = this.#resolveOrCreateGroupForEdit(actor, {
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
    const updated = this.#repository.updateDraftGroup(actor, {
      changesetId, groupId: group.group_id, payloadJson: JSON.stringify(payload),
      lockedFieldPathsJson: group.locked_field_paths_json, agentDraftJson: group.agent_draft_json,
      reportSummary: { status: 'suggested', previous, sources, text,
        ...(obsoleteLines.length > 0 && { obsoleteLines }),
        ...(reviewFields.length > 0 && { reviewFields }),
      },
      updatedAt: now,
    })
    if (!updated) throw this.#stalePreview()
    const rev = this.#finalizeChangesetRev(actor, changesetId, createdNew, expectedRevForBump, now)
    recordAudit(() => this.#commands.recordAuditEventInCurrentTransaction(actor, 'clinical-changeset.summarize-reports',
      { changesetId, rev, caseId, apply: false, reportIds: sources.map(item => item.reportId) }, 'success', {
        entityReference: `ClinicalChangesetGroup/${group.group_id}`, entityRole: 'report-summary',
      }))
  }

  onDiagnosticsReportPublished(payload: DiagnosticsReportPublishedHookPayload): void {
    const now = this.#currentTime(payload.context)
    const scope = { workspaceId: payload.context.workspaceId, epoch: payload.context.epoch }
    const reason = `diagnostics-report-published:${payload.reportReference}`
    const patientId = this.#requestContexts.findByCaseId(scope, payload.caseId)?.patient_id
      ?? this.#optional.outpatientScopeLookup?.findCaseScopeByCaseId(scope, payload.caseId)?.patientId
      ?? this.#optional.inpatientScopeLookup?.findAdmissionPatientScope(scope, payload.caseId)?.patientId
    if (patientId !== undefined) {
      this.#repository.markOpenAgentDraftsStaleForPatient(scope, patientId, reason, now)
      return
    }
    this.#repository.markOpenAgentDraftsStaleForSubjectId(scope, payload.caseId, reason, now)
  }

  checkCareTeamTransferBlocker(
    input: Pick<CareTeamTransferBlockerInput, 'workspaceId' | 'epoch' | 'subjectKind' | 'subjectId'>,
  ): CareTeamTransferBlockReason | undefined {
    if (
      this.#repository.hasExecutingChangesetForSubject(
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
    readonly hasPendingDraft?: boolean | undefined
    readonly enforceWhenPharmacyDisabled?: boolean | undefined
    readonly source?: string | undefined
  } {
    const committed = this.#repository.findCommittedExternalMedicationGroupForOutpatientCase(context, caseId)
    if (committed !== undefined) {
      return {
        recorded: true,
        hasPendingDraft: false,
        enforceWhenPharmacyDisabled: true,
        source: committed.execution_binding === 'external-write-port'
          ? 'external-write-port'
          : 'structured-directive',
      }
    }
    return {
      recorded: false,
      hasPendingDraft: false,
      enforceWhenPharmacyDisabled: true,
      source: 'clinical-proposal-external-directive',
    }
  }

  listExternalGroupsForTracking(scope: Pick<ActorContext, 'workspaceId' | 'epoch'>, afterKey: string, limit: number) {
    return this.#repository.listExternalGroupsForTracking(scope, afterKey, limit)
  }

  applyExternalDownstreamStatus(context: ActorContext, payload: ExternalClinicalWriteStatusEventPayload): boolean {
    const group = this.#repository.findExternalGroupByExecutionKey(context, payload.idempotencyKey)
    if (group === undefined) throw new InboundMessageProcessingError('handler-error', '外部写入状态未匹配到本工作区的已提交签批组')
    const subject = this.#repository.findSessionReference(context, { changesetId: group.changeset_id })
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
        return this.#repository.advanceCompletedSequence(context, group, projected.seq)
      }
      const correction = downstreamCorrectionSchema.parse({
        downstreamStatus: projected.status, downstreamStatusSeq: projected.seq, downstreamSource: projected.source,
        downstreamReason: projected.reason, downstreamUpdatedAt: projected.updatedAt, returnResolution: 'correction',
        ...(payload.downstreamStatus.status === 'returned' ? { returnedBy: payload.downstreamStatus.returnedBy } : {}),
      })
      const snapshot = JSON.stringify(correction)
      if (!this.#repository.advanceCompletedSequence(context, group, projected.seq, snapshot)) return false
      this.#commands.recordAuditEventInCurrentTransaction(context, 'clinical-changeset.downstream-correction',
        { changesetId: group.changeset_id, groupId: group.group_id, correction }, 'success', {
          entityReference: `ClinicalChangesetGroup/${group.group_id}`, entityRole: 'downstream-return-history',
          details: [{ type: 'downstream-correction', value: snapshot }],
        })
      return true
    }
    const history = group.return_resolution === null ? undefined : { downstreamStatus: group.downstream_status, downstreamStatusSeq: group.downstream_status_seq,
      downstreamSource: group.downstream_source, downstreamReason: group.downstream_reason, downstreamUpdatedAt: group.downstream_updated_at,
      returnResolution: group.return_resolution, returnResolvedByGroupId: group.return_resolved_by_group_id, returnResolvedAt: group.return_resolved_at }
    const changed = this.#repository.updateDownstreamStatus(context, group, projected, JSON.stringify(history))
    if (changed) {
      if (history) {
        this.#commands.recordAuditEventInCurrentTransaction(context, 'clinical-changeset.downstream-return-superseded',
          { changesetId: group.changeset_id, groupId: group.group_id, history, nextStatusSeq: projected.seq }, 'success', {
            entityReference: `ClinicalChangesetGroup/${group.group_id}`, entityRole: 'downstream-return-history',
            details: [{ type: 'downstream-return', value: JSON.stringify(history) }],
          })
      }
      this.#refreshDownstreamAttention(context, group.changeset_id, projected.updatedAt)
    }
    return changed
  }

  async pollExternalDownstreamStatus(context: ActorContext, groupIdempotencyKey: string): Promise<void> {
    const port = this.#optional.resolveExternalClinicalWrite?.()
    if (port === undefined || port.provider === 'unconnected') return
    if (!externalClinicalWriteCapabilitiesSchema.parse(await port.getCapabilities()).supportsReceiptLookup) return
    const result = outboundWriteReceiptLookupResultSchema.parse(await port.lookupReceipt({ idempotencyKey: groupIdempotencyKey }))
    if (result.idempotencyKey !== groupIdempotencyKey || result.status !== 'found' || result.submitStatus !== 'submitted'
      || result.downstreamStatus === undefined || result.externalReceiptId === undefined) return
    const payload = { sourceSystem: 'external-receipt-lookup', idempotencyKey: groupIdempotencyKey,
      externalReceiptId: result.externalReceiptId, downstreamStatus: result.downstreamStatus }
    this.#commands.execute({ context, dataSchema: z.object({ changed: z.boolean() }).strict(), expectedVersions: {},
      idempotencyKey: `downstream:${groupIdempotencyKey}:${result.downstreamStatus.stateSequence}`,
      operation: 'inbound.external-clinical-write.status.ingest', input: payload }, () => ({
      data: { changed: this.applyExternalDownstreamStatus(context, payload) }, effects: [],
    }))
  }

  onInternalDownstreamReturned(input: Parameters<PharmacyDownstreamReturnExtension['onReturned']>[0]): void {
    const group = this.#repository.findCommittedInternalGroup(input.context, input.subjectKind, input.subjectId, input.resourceId)
    if (group === undefined) return
    if (this.#repository.updateDownstreamStatus(input.context, group, { status: 'returned', seq: (group.downstream_status_seq ?? 0) + 1,
      source: input.source, reason: input.reason, updatedAt: input.returnedAt })) {
      this.#refreshDownstreamAttention(input.context, group.changeset_id, input.returnedAt)
    }
  }

  #refreshDownstreamAttention(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, changesetId: string, now: string): void {
    const reason = resolveChangesetAttentionReason(this.#repository.listGroupsByChangeset(context, changesetId))
    this.#repository.updateChangesetAttentionState(context, { changesetId, nextStatus: reason === null ? 'open' : 'attention-required', attentionReason: reason, updatedAt: now })
  }

  evaluateEncounterCompletionConditions(
    context: ActorContext,
    caseId: string,
  ): readonly EncounterCompletionItem[] {
    const openChangeset = this.#repository.findOpenChangesetBySubject(context, 'outpatient', caseId)
    if (openChangeset === undefined) return []
    const groups = this.#repository.listGroupsByChangeset(context, openChangeset.changeset_id)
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

    const directives = this.#repository.listDirectiveReceiptsByChangeset(context, openChangeset.changeset_id)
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
    const openChangeset = this.#repository.findOpenChangesetBySubject(context, 'outpatient', input.caseId)
    if (openChangeset === undefined) return
    const { discardedAgentDrafts: discarded } = this.#repository.discardDraftGroupsAndCloseChangeset(context, {
      changesetId: openChangeset.changeset_id,
      closedReason: 'encounter-completed',
      closedAt: input.completedAt,
    })
    if (discarded.length > 0) {
      this.#commands.recordAuditEventInCurrentTransaction(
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
    this.#commands.recordAuditEventInCurrentTransaction(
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
    return this.#repository.countUnsignedInpatientOrderDrafts(context, admissionId)
  }

  onInpatientDeparted(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly departedAt: string
      readonly departureMethod?: string | undefined
    },
  ): void {
    const openChangeset = this.#repository.findOpenChangesetBySubject(context, 'inpatient', input.admissionId)
    if (openChangeset === undefined) return
    if (openChangeset.status === 'executing') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
        '当前住院存在正在签批执行中的待签批变更，暂不可办理离院',
        409,
        { changesetId: openChangeset.changeset_id, admissionId: input.admissionId },
      )
    }
    const { discardedGroupIds, discardedAgentDrafts } = this.#repository.discardDraftGroupsAndCloseChangeset(context, {
      changesetId: openChangeset.changeset_id,
      closedReason: 'discharged',
      closedAt: input.departedAt,
    })
    if (discardedGroupIds.length > 0 || discardedAgentDrafts.length > 0) {
      this.#commands.recordAuditEventInCurrentTransaction(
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
    this.#commands.recordAuditEventInCurrentTransaction(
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
    const executingChangesets = this.#repository.listAllExecutingChangesets()
    let recoveredChangesetCount = 0
    let interruptedInternalGroupCount = 0
    let interruptedExternalGroupCount = 0
    let revertedQueuedGroupCount = 0

    for (const changeset of executingChangesets) {
      const scope = { workspaceId: changeset.workspace_id, epoch: changeset.epoch }
      const recoveredAt = this.#businessClock.tryNow(scope) ?? this.#now().toISOString()

      withChangesetTelemetry(
        this.#telemetry,
        {
          stage: 'startup_recover',
          changesetId: changeset.changeset_id,
          ...(changeset.execution_run_id === null ? {} : { runId: changeset.execution_run_id }),
          subjectKind: changeset.subject_kind,
          workspaceId: changeset.workspace_id,
          epoch: changeset.epoch,
        },
        (recordMeta) => {
          const outcomeStats = this.#commands.runInTransaction(() => {
            const groups = this.#repository.listGroupsByChangeset(scope, changeset.changeset_id)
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
                const marked = this.#repository.markExecutingGroupInterruptedExternal(scope, {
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
                const marked = this.#repository.markExecutingGroupInterruptedInternal(scope, {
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

            const revertedQueued = this.#repository.revertQueuedGroupsToDraft(scope, {
              changesetId: changeset.changeset_id,
              updatedAt: recoveredAt,
            })

            const updatedGroups = this.#repository.listGroupsByChangeset(scope, changeset.changeset_id)
            const nextAttentionReason = resolveChangesetAttentionReason(updatedGroups)
            const recoveredAnyGroup = localInternal + localExternal + revertedQueued > 0
            const transitioned = changeset.status === 'executing' && changeset.execution_run_id !== null
              ? this.#repository.completeExecutionRun(scope, {
                  changesetId: changeset.changeset_id,
                  runId: changeset.execution_run_id,
                  nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
                  attentionReason: nextAttentionReason,
                  updatedAt: recoveredAt,
                })
              : recoveredAnyGroup && (changeset.status === 'open' || changeset.status === 'attention-required')
                ? this.#repository.updateChangesetAttentionState(scope, {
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

  readSessionReference(scope: RepositoryContext, query: { changesetId: string } | { subjectKind: ClinicalChangesetSubjectKind; subjectId: string }) {
    return this.#repository.findSessionReference(scope, query)
  }

  // 诊疗建议内部取值，由临床提示请求统一审计，无需构造签批预览和回执。
  readDraftChiefComplaint(context: ActorContext, caseId: string): string | undefined {
    this.#resolveAndAuthorizeSubject(context, 'outpatient', caseId, 'read')
    const note = this.#repository.findOpenDraftGroups(context, 'outpatient', caseId)
      .find(group => group.groupKind === 'clinical-note' && group.status === 'draft')
    if (!note) return undefined
    const complaint = parseGroupPayloadJson(note.payloadJson).chiefComplaint
    return typeof complaint === 'string' ? complaint.trim() : undefined
  }

  listOpenDraftGroups(scope: RepositoryContext, subjectKind: ClinicalChangesetSubjectKind, subjectId: string) {
    return this.#repository.findOpenDraftGroups(scope, subjectKind, subjectId)
      .filter((group) => {
        if (group.status !== 'draft') return true
        try {
          return hasAdoptedGroupContent(group.groupKind, JSON.parse(group.payloadJson))
        } catch {
          return false
        }
      })
      .map(({ groupKind, investigationKind, status }) => ({ groupKind, investigationKind, status }))
  }

  readonly #itemSources = new Set<PersonalItemSource>()
  closureProposals?: { actions: ClosureActionPort; groups: ReturnType<typeof closureChangesets> }
  planActions: PlanActions | undefined

  #plans(context: ActorContext) {
    if (!this.planActions) throw new ClinicalProposalError('CHANGESET_GROUP_KIND_NOT_ENABLED', '计划模块未开启', 422)
    return planChangesets(this.#database, this.#repository, this.planActions, context, () => this.#currentTime(context))
  }

  registerPersonalItemSource(source: PersonalItemSource) {
    this.#itemSources.add(source)
    return () => { this.#itemSources.delete(source) }
  }

  personalItems(context: ActorContext, key?: string) {
    const lookup = this.#optional.outpatientScopeLookup
    const items: PersonalItemsResponse['items'] = collectPersonalItems(context, this.#itemSources).filter(item => !key || key === item.key)
    const role = context.practitionerRoleId
    if (lookup && role && context.roleCode === 'outpatient-doctor' && resolveActorKind(context) === 'human') {
      const cases = lookup.listResponsibleCaseIds(context, role)
      for (const { patientId, ...source } of this.#repository.pendingOutpatientReturns(context, cases)) {
        if (!lookup.isActiveResponsibleCase(context, source.subjectId)) continue
        const access = this.#accessJudgment.evaluateSubjectAccess(context, { subjectKind: 'outpatient', subjectId: source.subjectId, patientId })
        if (!access.canWrite || !access.canRead) continue
        const itemKey = computeGroupPayloadSha256({ workspace: context.workspaceId, epoch: context.epoch, role, ...source })
        if (!key || key === itemKey) items.push({ key: itemKey, kind: 'downstream-return', patientName: lookup.patientDisplayName(context, patientId),
          target: { ...source, section: source.investigationKind ? 'laboratory' : 'prescription' } })
      }
    }
    if (key && !items.length) throw new ClinicalProposalError(CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND, '事项已失效', 404)
    this.#commands.auditRead(context, 'personal-item.list', { key }, 'success')
    return personalItemsResponseSchema.parse({ items })
  }

  readChangeset(
    context: ActorContext,
    rawQuery: ReadClinicalChangesetQuery,
  ): ReadClinicalChangesetResponse {
    try {
      const query = readClinicalChangesetQuerySchema.parse(rawQuery)
      if (this.planActions && (query.subjectKind === 'patient' || query.subjectKind === 'care-plan')) {
        const row = this.#repository.findOpenChangesetBySubject(context, query.subjectKind, query.subjectId)
        if (query.subjectKind === 'patient') this.planActions.authorize(context, planSourceSchema.parse(query), query.subjectId)
        else {
          if (!row) throw new ClinicalProposalError('ROLE_NOT_ALLOWED', '无计划访问权限', 403)
          this.#accessJudgment.assertSubjectRead(context, { ...query, patientId: row.patient_id })
        }
        const changeset = row ? this.#loadChangesetViewOrThrow(context, query.subjectKind, query.subjectId) : null
        if (changeset && !this.#canRestorePreview(context, {
          subjectKind: query.subjectKind,
          subjectId: query.subjectId,
          patientId: changeset.patientId,
        }, changeset)) {
          changeset.lastPreview = null
        }
        this.#commands.auditRead(context, 'clinical-changeset.read', query, 'success')
        return { ...query, changeset }
      }
      const subjectKind = assertEnabledSubjectKind(query.subjectKind)
      const subject = this.#resolveAndAuthorizeSubject(context, subjectKind, query.subjectId, 'read')

      const row = this.#repository.findLatestChangesetBySubject(context, subject.subjectKind, subject.subjectId)
      if (row === undefined) {
        const emptyResponse = readClinicalChangesetResponseSchema.parse({
          subjectKind: subject.subjectKind,
          subjectId: subject.subjectId,
          changeset: null,
        })
        this.#commands.auditRead(
          context,
          'clinical-changeset.read',
          { subjectKind: subject.subjectKind, subjectId: subject.subjectId },
          'success',
        )
        return emptyResponse
      }
      const groups = this.#repository.listGroupsByChangeset(context, row.changeset_id)
      const directives = this.#repository.listDirectiveReceiptsByChangeset(context, row.changeset_id)
      const now = this.#currentTime(context)
      const view = this.#buildChangesetView(context, row, groups, directives, (drafts) => (
        this.#evaluateDraftsStale(context, subject, drafts, now).drafts
      ))
      if (!this.#canRestorePreview(context, subject, view)) view.lastPreview = null
      const response = readClinicalChangesetResponseSchema.parse({
        subjectKind: subject.subjectKind,
        subjectId: subject.subjectId,
        changeset: view,
      })
      this.#commands.auditRead(
        context,
        'clinical-changeset.read',
        { subjectKind: subject.subjectKind, subjectId: subject.subjectId },
        'success',
      )
      return response
    } catch (error) {
      try {
        this.#commands.auditRead(
          context,
          'clinical-changeset.read',
          { subjectKind: rawQuery.subjectKind, subjectId: rawQuery.subjectId },
          'failed',
        )
      } catch {
        // 保留原始业务错误
      }
      throw error
    }
  }

  // ── Operation 2: clinical-changeset.propose ────────────────────────────────

  propose(input: {
    readonly context: ActorContext
    readonly body: ProposeClinicalChangesetInput
    readonly idempotencyKey: string
  }): ProposeClinicalChangesetResponse {
    const parsed = proposeClinicalChangesetInputSchema.parse(input.body)
    if (this.planActions && parsed.subjectKind !== 'diagnostic-closure' && parsed.proposals.some(item => item.groupKind === 'longitudinal-action')) {
      const { context, idempotencyKey } = input
      const { subjectKind, subjectId, turnId, proposals, expectedRev } = parsed
      const source = planSourceSchema.parse({ subjectKind, subjectId })
      const proposal = proposals[0]!
      const entry = proposal.entries[0]!
      if (proposals.length !== 1 || proposal.entries.length !== 1 || proposal.groupId || proposal.investigationKind || proposal.orderAction
        || entry.operation !== 'set' || entry.fieldPath !== 'longitudinal.actions' || entry.rowId || entry.ambientSource
        || entry.sourceReferences.length || entry.reportedFactReferences?.length) throw new ClinicalProposalError('CHANGESET_GROUP_KIND_NOT_ENABLED', '仅允许单个计划草案', 422)
      const draft = parsePlanDraft(entry.value)
      const plans = this.#plans(context)
      const authorize = () => { this.#assertProposeActor(context); plans.authorize(source, draft.patientId) }
      return this.#commands.execute({ context, idempotencyKey, input: parsed, operation: 'clinical-changeset.propose', contextRequirement: 'current',
        expectedVersions: {}, dataSchema: proposeClinicalChangesetDataSchema, authorize, beforeReplay: authorize }, () => {
        const now = this.#currentTime(context)
        const draftId = entry.draftId ?? randomUUID()
        const precheck = { checkedAt: now, status: 'passed' as const, cdsEvaluated: false, issues: [] }
        const groupId = plans.edit(source, expectedRev, draft, undefined, { draftId, turnId, fieldPath: entry.fieldPath, value: draft,
          rationale: entry.rationale, proposedAt: now, proposedByActorId: context.actorId, proposedByPractitionerRoleId: context.practitionerRoleId ?? null,
          precheck, sourceReferences: [], stale: false, staleDetectedAt: null, staleReason: null })
        return { data: { changeset: this.#loadChangesetViewOrThrow(context, subjectKind, subjectId), appliedDraftIds: [draftId],
          precheckByGroup: { [groupId]: precheck } }, effects: [] }
      })
    }
    if (parsed.subjectKind === 'diagnostic-closure' && this.closureProposals) {
      const { actions, groups } = this.closureProposals
      const { context, idempotencyKey } = input
      const { subjectId, proposals, expectedRev, turnId } = parsed
      const proposal = proposals[0]!
      const entry = proposal.entries[0]!
      const draft = closureDraftSchema.parse(entry.value)
      if (proposals.length !== 1 || proposal.groupKind !== 'longitudinal-action' || proposal.entries.length !== 1
        || proposal.groupId || proposal.investigationKind || proposal.orderAction || entry.fieldPath !== 'longitudinal.actions'
        || entry.operation !== 'set' || entry.ambientSource || entry.rowId || entry.reportedFactReferences?.length || entry.sourceReferences.length) {
        throw new ClinicalProposalError('CHANGESET_INVALID_FIELD_PATH', '闭环只接受一组逐版放行建议', 422)
      }
      const authorize = () => {
        this.#assertProposeActor(context)
        if (!actions.canPropose(context, subjectId, draft)) throw new ClinicalProposalError('ROLE_NOT_ALLOWED', '无法为此版本起草放行说明', 403)
      }
      return this.#commands.execute({ context, operation: 'clinical-changeset.propose', contextRequirement: 'current',
        input: parsed, dataSchema: proposeClinicalChangesetDataSchema, expectedVersions: {}, idempotencyKey, authorize, beforeReplay: authorize,
      }, () => {
        const row = this.#repository.findOpenChangesetBySubject(context, 'diagnostic-closure', subjectId)
        if (!row || row.rev !== expectedRev || groups.read(context, subjectId)?.draft) {
          throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '当前已有动作组或版本已变化', 409)
        }
        const now = this.#currentTime(context)
        const precheck = { checkedAt: now, status: 'passed' as const, cdsEvaluated: false, issues: [] }
        groups.stage(context, subjectId, { ...draft, patientId: row.patient_id, changesetId: row.changeset_id, stage: 'edit', rev: expectedRev }, idempotencyKey)
        const draftId = entry.draftId ?? randomUUID()
        const groupId = groups.attachProposal(context, row.changeset_id, { draftId, turnId, fieldPath: entry.fieldPath,
          kind: 'fill', value: draft, rationale: entry.rationale, proposedAt: now, proposedByActorId: context.actorId,
          proposedByPractitionerRoleId: context.practitionerRoleId ?? null, precheck, sourceReferences: [], stale: false, staleDetectedAt: null, staleReason: null })
        return { data: { changeset: this.#loadChangesetViewOrThrow(context, 'diagnostic-closure', subjectId),
          appliedDraftIds: [draftId], precheckByGroup: { [groupId]: precheck } }, effects: [] }
      })
    }
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    // 先校验静态身份规则并优先重放既有幂等回执，确保终态 Run 或环境变化后相同 idempotencyKey 仍原样重放
    this.#assertProposeActor(input.context)
    const replayed = this.#commands.replayIfExists({
      context: input.context,
      dataSchema: proposeClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.propose',
    })
    if (replayed !== null) {
      return replayed
    }

    // 再执行可变的 D3 / 草稿库 / FHIR Observation / 静态预检（只读，不占写锁）
    const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
    const nowBeforeTx = this.#currentTime(input.context)

    const existingChangesetSnapshot = this.#repository.findOpenChangesetBySubject(
      input.context,
      subject.subjectKind,
      subject.subjectId,
    )
    const existingGroupsSnapshot = existingChangesetSnapshot === undefined
      ? []
      : this.#repository.listGroupsByChangeset(input.context, existingChangesetSnapshot.changeset_id)

    interface PreparedProposalGroup {
      readonly groupIdHint?: string | undefined
      readonly groupKind: EnabledChangesetGroupKind
      readonly investigationKind: ClinicalChangesetInvestigationKind | null
      readonly orderAction: 'issue' | 'request-stop' | 'investigation-issue' | null
      readonly precheck: ChangesetStaticPrecheckResult
      readonly entries: ReadonlyArray<{
        readonly draftId: string
        readonly fieldPath: string
        readonly operation: 'set' | 'list-add' | 'list-remove'
        readonly rowId?: string | undefined
        readonly value?: unknown
        readonly rationale?: string | undefined
        readonly sourceReferences: readonly ChangesetSourceReference[]
        readonly reportedFactReferences: readonly ClinicalReportedFactReference[]
        readonly ambientSource?: AmbientDraftSource | undefined
      }>
    }

    const preparedGroups: PreparedProposalGroup[] = []

    for (const [proposalIndex, proposal] of parsed.proposals.entries()) {
      const groupKind = assertEnabledGroupKind(proposal.groupKind, subjectKind, {
        investigationKind: proposal.investigationKind,
        orderAction: proposal.orderAction,
      })
      const investigationKind = proposal.investigationKind ?? null
      const orderAction = proposal.orderAction ?? null

      // 找到只读快照中的对应组以构造预检候选载荷
      const snapshotGroup = groupKind === 'investigation-batch' && existingChangesetSnapshot
        ? this.#repository.findOpenSlotGroup(input.context, existingChangesetSnapshot.changeset_id, groupKind, investigationKind)
        : this.#matchGroupFromList(existingGroupsSnapshot, { groupId: proposal.groupId, groupKind, investigationKind })
      if (groupKind === 'investigation-batch' && snapshotGroup) this.#assertGroupEditableForSlot(snapshotGroup)
      let candidatePayload = snapshotGroup === undefined
        ? {}
        : parseGroupPayloadJson(snapshotGroup.payload_json)

      const preparedEntries: Array<{
        readonly draftId: string
        readonly fieldPath: string
        readonly operation: 'set' | 'list-add' | 'list-remove'
        readonly rowId?: string | undefined
        readonly value?: unknown
        readonly rationale?: string | undefined
        readonly sourceReferences: readonly ChangesetSourceReference[]
        readonly reportedFactReferences: readonly ClinicalReportedFactReference[]
        readonly ambientSource?: AmbientDraftSource | undefined
      }> = []

      for (const [entryIndex, entry] of proposal.entries.entries()) {
        if (entry.reportedFactReferences?.some(ref => ref.sourceReference.startsWith('AmbientScribeSegment/'))
          || (entry.ambientSource && (groupKind !== 'clinical-note' || entry.operation !== 'set'
            || entry.sourceReferences.length || entry.reportedFactReferences?.length))) {
          throw new ClinicalProposalError('PHYSICAL_EXAM_SOURCE_NOT_ALLOWED', '听写草稿仅允许单一原句来源', 422)
        }
        const ambientSource = entry.ambientSource && this.#resolveAmbient(input.context, subject, entry.ambientSource, entry.fieldPath, entry.value)
        // B5 体格检查起草边界：先拦截检查发现字段，再校验客观测量来源原值
        const verifiedVitalRefs = assertPhysicalExamProposalBoundary(
          groupKind,
          entry.fieldPath,
          entry.operation,
          entry.value,
          {
            patientId: subject.patientId,
            readObservation: (observationId) => this.#tryReadFhirResource(input.context, 'Observation', observationId),
            examTranscript: ambientSource?.examLane ? ambientSource.text : undefined,
          },
        )

        const parsedPath = parseChangesetFieldPath(groupKind, entry.fieldPath, {
          investigationKind,
          orderAction,
        })
        if (parsedPath === undefined) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
            `组类型 "${groupKind}" 不支持字段路径 "${entry.fieldPath}"`,
            400,
          )
        }
        if (entry.operation === 'set' && entry.value === undefined) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
            `提出字段 "${parsedPath.canonicalPath}" 时必须提供 value`,
            400,
          )
        }

        if (groupKind === 'diagnosis-set' && entry.operation !== 'list-remove') {
          const values = Array.isArray(entry.value) ? entry.value : [entry.value]
          const setsConfirmed = values.some(value => value !== null && typeof value === 'object'
            && 'verificationStatus' in value && value.verificationStatus === 'confirmed')
          if (setsConfirmed || (parsedPath.kind === 'list-row-field'
            && parsedPath.subField === 'verificationStatus' && entry.value === 'confirmed')) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
              '助手不能将建议标记为已确认，请由医生核实后编辑诊断。',
              400,
            )
          }
        }

        const effectiveRowId = resolveDraftRowId(parsedPath, entry)
        const draftKindForCandidate = entry.operation === 'list-add'
          ? 'list-add' as const
          : entry.operation === 'list-remove'
            ? 'list-remove' as const
            : 'fill' as const

        try {
          candidatePayload = applyAgentDraftEntryToPayload(
            candidatePayload,
            groupKind,
            {
              fieldPath: parsedPath.canonicalPath,
              kind: draftKindForCandidate,
              ...(effectiveRowId === undefined ? {} : { rowId: effectiveRowId }),
              ...(entry.value === undefined ? {} : { value: entry.value }),
            },
            { investigationKind, orderAction },
          ).payload
        } catch (error) {
          if (groupKind === 'investigation-batch') throw error
          // 候选合并失败将交由静态预检反馈为 schema/domain 问题，或按规范拒绝无效操作
        }

        if (groupKind === 'investigation-batch') {
          assertInvestigationProposal(candidatePayload, investigationKind,
            `proposals[${proposalIndex}].entries[${entryIndex}].value`, this.#optional.catalog, input.context, effectiveRowId)
        }

        preparedEntries.push({
          draftId: entry.draftId ?? uuidv7(),
          fieldPath: parsedPath.canonicalPath,
          operation: entry.operation,
          ...(effectiveRowId === undefined ? {} : { rowId: effectiveRowId }),
          ...(entry.value === undefined ? {} : { value: entry.value }),
          ...(entry.rationale === undefined ? {} : { rationale: entry.rationale }),
          sourceReferences: mergeSourceReferences(entry.sourceReferences, verifiedVitalRefs),
          reportedFactReferences: entry.reportedFactReferences ?? [],
          ambientSource,
        })
      }

      // 同步静态预检在开启 SQLite 写事务之前执行，严禁占写锁
      const precheck = runStaticPrecheck({
        context: input.context,
        cds: this.#optional.cds,
        subject: {
          subjectKind: subject.subjectKind,
          subjectId: subject.subjectId,
          patientId: subject.patientId,
          asOf: nowBeforeTx,
        },
        groupKind,
        investigationKind,
        orderAction,
        candidatePayload,
      })

      preparedGroups.push({
        ...(proposal.groupId === undefined ? {} : { groupIdHint: proposal.groupId }),
        groupKind,
        investigationKind,
        orderAction,
        precheck,
        entries: preparedEntries,
      })
    }

    return this.#commands.execute({
      authorize: () => {
        this.#assertProposeActor(input.context)
        this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: proposeClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.propose',
    }, () => {
      const now = this.#currentTime(input.context)
      const { changesetId, createdNew, expectedRevForBump } = this.#ensureWritableChangesetForMutation(
        input.context,
        subject,
        parsed.expectedRev,
        now,
      )

      const appliedDraftIds: string[] = []
      const precheckByGroup: Record<string, ChangesetStaticPrecheckResult> = {}
      const effects: CommandEffect[] = []

      for (const prepared of preparedGroups) {
        const targetGroup = this.#resolveOrCreateGroupForPropose(input.context, {
          changesetId,
          groupIdHint: prepared.groupIdHint,
          groupKind: prepared.groupKind,
          investigationKind: prepared.investigationKind,
          orderAction: prepared.orderAction,
          now,
        })

        const groupLockedPaths = parseLockedFieldPathsJson(targetGroup.locked_field_paths_json)
        const discardedSlotLocks = this.#repository.listDiscardedSlotLockPaths(
          input.context,
          changesetId,
          prepared.groupKind,
          prepared.investigationKind,
        )
        const effectiveLockedPaths = addLockedFieldPaths(groupLockedPaths, discardedSlotLocks)
        const currentDrafts = addressableDrafts(targetGroup, new Set(prepared.entries.map(entry => entry.draftId)))

        const nextDrafts = [...currentDrafts]
        for (const entry of prepared.entries) {
          const kind = entry.operation === 'list-add'
            ? 'list-add' as const
            : entry.operation === 'list-remove'
              ? 'list-remove' as const
              : entry.ambientSource?.examLane || isFieldPathLocked(effectiveLockedPaths, entry.fieldPath, prepared.groupKind)
                ? 'suggestion' as const
                : 'fill' as const

          const source = entry.ambientSource && this.#resolveAmbient(input.context, subject, entry.ambientSource, entry.fieldPath, entry.value)
          const newDraft: ChangesetAgentDraftEntry = {
            draftId: entry.draftId,
            turnId: parsed.turnId,
            fieldPath: entry.fieldPath,
            ...(entry.rowId === undefined ? {} : { rowId: entry.rowId }),
            kind,
            ...(entry.value === undefined ? {} : { value: entry.value }),
            ...(entry.rationale === undefined ? {} : { rationale: entry.rationale }),
            proposedByActorId: input.context.actorId,
            proposedByPractitionerRoleId: input.context.practitionerRoleId ?? null,
            proposedAt: now,
            sourceReferences: [...entry.sourceReferences],
            ...(source && { ambientSource: source }),
            reportedFactReferences: source ? [this.#ambientSource!.register(input.context, subject, source)] : [...entry.reportedFactReferences],
            stale: false,
            staleReason: null,
            staleDetectedAt: null,
            precheck: prepared.precheck,
          }

          // 同一智能体在同一字段路径及草稿类别上的未采纳旧草稿做原地更新，不触碰医生内容
          const replaceIdx = nextDrafts.findIndex(existing => (
            existing.proposedByActorId === input.context.actorId
            && existing.fieldPath === newDraft.fieldPath
            && (prepared.groupKind === 'clinical-note' && !source
              ? !alternateNote(existing, newDraft) : existing.kind === newDraft.kind)
            && (existing.rowId ?? null) === (newDraft.rowId ?? null)
            && existing.ambientSource?.sessionId === source?.sessionId
            && existing.ambientSource?.seq === source?.seq
            && existing.ambientSource?.streamId === source?.streamId
          ))
          if (nextDrafts.some((existing, index) => existing.draftId === newDraft.draftId && index !== replaceIdx)) {
            throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '组内草稿编号已绑定其他建议，请更换编号后重试', 409)
          }
          if (replaceIdx >= 0) {
            nextDrafts[replaceIdx] = newDraft
          } else {
            const chat = prepared.groupKind === 'clinical-note' && newDraft.turnId.startsWith('ambient-trigger:')
              ? nextDrafts.findIndex(other => alternateNote(other, newDraft)) : -1
            if (chat >= 0) nextDrafts.splice(chat, 0, newDraft)
            else nextDrafts.push(newDraft)
          }
          appliedDraftIds.push(newDraft.draftId)
        }

        const updated = this.#repository.updateDraftGroupAgentDraftsOnly(input.context, {
          changesetId,
          groupId: targetGroup.group_id,
          agentDraftJson: JSON.stringify(nextDrafts),
          updatedAt: now,
        })
        if (!updated) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '目标组当前不可写入智能体草稿，请刷新后重试',
            409,
          )
        }
        precheckByGroup[targetGroup.group_id] = prepared.precheck
        effects.push({
          kind: 'updated',
          reference: `ClinicalChangesetGroup/${targetGroup.group_id}`,
          versionId: String(createdNew ? 1 : expectedRevForBump + 1),
        })
      }

      const finalRev = this.#finalizeChangesetRev(
        input.context,
        changesetId,
        createdNew,
        expectedRevForBump,
        now,
      )
      effects.unshift({
        kind: createdNew ? 'created' : 'updated',
        reference: `ClinicalChangeset/${changesetId}`,
        versionId: String(finalRev),
      })

      const changesetView = this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
      return {
        data: {
          changeset: changesetView,
          appliedDraftIds,
          precheckByGroup,
        },
        effects,
      }
    })
  }

  // ── Operation 3: clinical-changeset.edit ───────────────────────────────────

  edit(input: {
    readonly context: ActorContext
    readonly body: EditClinicalChangesetInput
    readonly idempotencyKey: string
  }): EditClinicalChangesetResponse {
    const parsed = editClinicalChangesetInputSchema.parse(input.body)
    if (this.planActions && parsed.edits.some(item => item.groupKind === 'longitudinal-action')) {
      const { context, idempotencyKey } = input
      const { subjectKind, subjectId, expectedRev, edits } = parsed
      const source = planSourceSchema.parse({ subjectKind, subjectId })
      const edit = edits[0]!
      const operation = edit.operations?.[0]
      const discard = edit.action === 'discard-group'
      if (edits.length !== 1 || edit.orderAction || edit.investigationKind || edit.returnSource
        || (discard ? !edit.groupId || operation : edit.operations?.length !== 1 || operation?.kind !== 'set' || operation.fieldPath !== 'longitudinal.actions')) {
        throw new ClinicalProposalError('CHANGESET_GROUP_KIND_NOT_ENABLED', '计划须单组编辑', 422)
      }
      const draft = operation?.kind === 'set' ? parsePlanDraft(operation.value) : undefined
      const plans = this.#plans(context)
      const authorize = () => {
        if (!draft) return plans.authorizeSource(source)
        plans.human()
        plans.authorize(source, draft.patientId)
      }
      return this.#commands.execute({ context, idempotencyKey, input: parsed, operation: 'clinical-changeset.edit', contextRequirement: 'current',
        expectedVersions: {}, dataSchema: editClinicalChangesetDataSchema, authorize, beforeReplay: authorize }, () => {
        const previous = this.#planSuggestion(context, subjectKind, subjectId)
        const adoptedEntries: AdoptedDraftAuditEntry[] = []
        if (draft) {
          plans.edit(source, expectedRev, draft, edit.groupId)
          const requested = operation?.kind === 'set' && operation.adoptedFromDraftId
          if (requested && requested !== previous?.entry.draftId) throw this.#stalePreview()
          if (previous) adoptedEntries.push(this.#recordPlanAdoption(context, previous, 'direct-edit'))
        }
        else plans.discard(source, expectedRev, edit.groupId!)
        return { data: { changeset: this.#loadChangesetViewOrThrow(context, subjectKind, subjectId), importedLegacyGroupKinds: [], adoptedEntries }, effects: [] }
      })
    }
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    for (const editItem of parsed.edits) {
      assertEnabledGroupKind(editItem.groupKind, subjectKind, {
        investigationKind: editItem.investigationKind,
        orderAction: editItem.orderAction,
      })
    }

    return this.#commands.execute({
      authorize: () => {
        this.#assertClinicianActor(input.context)
        this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: editClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.edit',
    }, () => {
      const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      const now = this.#currentTime(input.context)
      const { changesetId, createdNew, expectedRevForBump } = this.#ensureWritableChangesetForMutation(
        input.context,
        subject,
        parsed.expectedRev,
        now,
      )

      const importedLegacyGroupKinds: ClinicalChangesetGroupKind[] = []
      const adoptedEntries: AdoptedDraftAuditEntry[] = []
      const effects: CommandEffect[] = []
      const unscopedIds = new Set(parsed.edits.flatMap(edit => edit.groupId ? [] : (edit.operations ?? []).flatMap(op =>
        'adoptedFromDraftId' in op && op.adoptedFromDraftId ? [op.adoptedFromDraftId] : [])))
      if (unscopedIds.size > 0) {
        this.#draftTargets(this.#repository.listGroupsByChangeset(input.context, changesetId), undefined, unscopedIds)
      }

      for (const editItem of parsed.edits) {
        const groupKind = assertEnabledGroupKind(editItem.groupKind, subjectKind, {
          investigationKind: editItem.investigationKind,
          orderAction: editItem.orderAction,
        })
        const investigationKind = editItem.investigationKind ?? null
        const orderAction = editItem.orderAction ?? null

        const source = editItem.returnSource
        if (source) {
          const original = this.#repository.requireReturnSource(input.context, changesetId, source)
          if (editItem.action !== 'patch' || original.group_kind !== groupKind || original.investigation_kind !== investigationKind || original.order_action !== orderAction) {
            throw new ClinicalProposalError('CHANGESET_GROUP_MISMATCH', '重签稿必须与退回组的类型和动作一致', 409)
          }
          const allGroups = this.#repository.listGroupsByChangeset(input.context, changesetId)
          const occupancy = inspectDownstreamReturnOccupancy(
            {
              groupId: source.groupId,
              groupKind,
              investigationKind,
              downstreamStatusSeq: source.downstreamStatusSeq,
            },
            allGroups.map(group => ({
              row: group,
              groupId: group.group_id,
              groupKind: group.group_kind,
              investigationKind: group.investigation_kind,
              status: group.status,
              payload: parseGroupPayloadJson(group.payload_json),
              agentDraftCount: parseAgentDraftsJson(group.agent_draft_json).length,
              returnSource: group.return_source ?? undefined,
            })),
          )
          const duplicateGroupId = editItem.groupId !== undefined
            && allGroups.some(group => group.group_id === editItem.groupId)
          if (occupancy.blockingGroups.length > 0 || duplicateGroupId) {
            throw new ClinicalProposalError('CHANGESET_GROUP_MISMATCH', '已有草稿或重签记录，请先处理现有组', 409)
          }
          for (const { row } of occupancy.autoDiscardableEmptyDrafts) {
            this.#repository.discardDraftGroup(input.context, {
              changesetId,
              groupId: row.group_id,
              lockedFieldPathsJson: row.locked_field_paths_json,
              updatedAt: now,
            })
            effects.push({
              kind: 'updated',
              reference: `ClinicalChangesetGroup/${row.group_id}`,
              versionId: String(createdNew ? 1 : expectedRevForBump + 1),
            })
          }
        }

        if (editItem.action === 'discard-group') {
          const targetGroup = this.#resolveOrCreateGroupForEdit(input.context, {
            changesetId,
            subject,
            groupIdHint: editItem.groupId,
            groupKind,
            investigationKind,
            orderAction,
            now,
            skipLegacyImport: true,
          }).group

          const nextLocks = addLockedFieldPaths(
            parseLockedFieldPathsJson(targetGroup.locked_field_paths_json),
            [CHANGESET_GROUP_ROOT_PREFIX[groupKind]],
          )
          const discarded = this.#repository.discardDraftGroup(input.context, {
            changesetId,
            groupId: targetGroup.group_id,
            lockedFieldPathsJson: JSON.stringify(nextLocks),
            updatedAt: now,
          })
          if (!discarded) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '仅草稿状态的组可以直接丢弃',
              409,
            )
          }
          effects.push({
            kind: 'updated',
            reference: `ClinicalChangesetGroup/${targetGroup.group_id}`,
            versionId: String(createdNew ? 1 : expectedRevForBump + 1),
          })
          continue
        }

        const resolved = this.#resolveOrCreateGroupForEdit(input.context, {
          changesetId,
          subject,
          groupIdHint: editItem.groupId,
          groupKind,
          investigationKind,
          orderAction,
          now,
          returnSource: source,
          skipLegacyImport: source !== undefined,
        })
        if (resolved.importedLegacy) {
          importedLegacyGroupKinds.push(groupKind)
        }
        const targetGroup = resolved.group
        if (editItem.groupId !== undefined && editItem.groupId !== targetGroup.group_id) {
          throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '目标组已变化，请重新读取并核对 groupId', 409)
        }
        let payload = parseGroupPayloadJson(targetGroup.payload_json)
        let lockedPaths = parseLockedFieldPathsJson(targetGroup.locked_field_paths_json)
        let agentDrafts = addressableDrafts(targetGroup, new Set((editItem.operations ?? []).flatMap(op =>
          'adoptedFromDraftId' in op && op.adoptedFromDraftId ? [op.adoptedFromDraftId] : [])))
        const fieldOrigins: ChangesetFieldOriginsMap = { ...targetGroup.field_origins }

        for (const op of editItem.operations ?? []) {
          const parsedPath = parseChangesetFieldPath(groupKind, op.fieldPath, {
            investigationKind,
            orderAction,
          })
          if (parsedPath === undefined) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
              `组类型 "${groupKind}" 不支持字段路径 "${op.fieldPath}"`,
              400,
            )
          }

          if (op.kind === 'set') {
            const retained = parsedPath.kind === 'scalar' && payload[parsedPath.field] === op.value
              && targetGroup.report_summary?.reviewFields?.some(field => field === parsedPath.field)
            payload = applyFieldSet(payload, parsedPath, op.value)
            lockedPaths = addLockedFieldPaths(lockedPaths, [parsedPath.canonicalPath])
            if (groupKind === 'clinical-note' && !retained && op.adoptedFromDraftId === undefined) {
              const priorOrigin = fieldOrigins[parsedPath.canonicalPath]
              if (priorOrigin && (priorOrigin.adoptionMode === 'ai-adopted' || priorOrigin.adoptionMode === 'ai-edited')) {
                fieldOrigins[parsedPath.canonicalPath] = {
                  ...priorOrigin,
                  adoptionMode: 'ai-edited',
                  updatedAt: now,
                  actorId: input.context.actorId,
                }
              } else {
                fieldOrigins[parsedPath.canonicalPath] = {
                  sourceKind: 'doctor-edit',
                  adoptionMode: 'manual',
                  updatedAt: now,
                  actorId: input.context.actorId,
                }
              }
            }
          } else if (op.kind === 'clear') {
            payload = applyFieldClear(payload, parsedPath)
            lockedPaths = addLockedFieldPaths(lockedPaths, [parsedPath.canonicalPath])
            delete fieldOrigins[parsedPath.canonicalPath]
          } else if (op.kind === 'upsert-row') {
            payload = applyRowUpsert(payload, parsedPath, op.rowId, op.value)
            const listField = parsedPath.kind === 'list' || parsedPath.kind === 'list-row'
              ? parsedPath.listField
              : 'items'
            const rowCanonical = `${parsedPath.root}.${listField}[${op.rowId}]`
            const subFieldLocks = Object.keys(op.value)
              .filter(key => key !== 'rowId')
              .map(key => `${rowCanonical}.${key}`)
            lockedPaths = addLockedFieldPaths(lockedPaths, [rowCanonical, ...subFieldLocks])
          } else if (op.kind === 'delete-row') {
            payload = applyRowDelete(payload, parsedPath, op.rowId)
            const listField = parsedPath.kind === 'list' || parsedPath.kind === 'list-row'
              ? parsedPath.listField
              : 'items'
            const rowCanonical = `${parsedPath.root}.${listField}[${op.rowId}]`
            lockedPaths = addLockedFieldPaths(lockedPaths, [rowCanonical])
            agentDrafts = agentDrafts.filter(draft => draft.rowId !== op.rowId)
          }

          if ((op.kind === 'set' || op.kind === 'upsert-row') && op.adoptedFromDraftId !== undefined) {
            const matches = agentDrafts.filter(draft => draft.draftId === op.adoptedFromDraftId)
            const selected = matches[0]
            const targetMatches = selected && (op.kind === 'set'
              ? (selected.kind === 'fill' || selected.kind === 'suggestion') && selected.fieldPath === parsedPath.canonicalPath
                && resolveDraftRowId(parsedPath, selected) === (parsedPath.kind === 'list-row-field' || parsedPath.kind === 'list-row' ? parsedPath.rowId : undefined)
              : selected.kind === 'list-add' && resolveDraftRowId(parsedPath, selected) === op.rowId
                && (parsedPath.kind === 'list' || parsedPath.kind === 'list-row')
                && (selected.fieldPath === `${parsedPath.root}.${parsedPath.listField}`
                  || selected.fieldPath === `${parsedPath.root}.${parsedPath.listField}[${op.rowId}]`))
            if (!targetMatches || matches.length !== 1) {
              throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '所选草稿已变化，请重新核对', 409)
            }
            const draft = this.#evaluateDraftsStale(input.context, subject, matches, now).drafts[0]!
            const confirmed = op.confirmStale === true
            this.#assertStaleConfirmation(draft, confirmed)
            adoptedEntries.push(this.#toAdoptedAuditEntry(input.context, subject, targetGroup.group_id, draft, 'direct-edit', draft.stale && confirmed))
            if (groupKind === 'clinical-note' && op.kind === 'set') {
              const exactVerbatim = typeof op.value === 'string' && typeof draft.value === 'string' && op.value.trim() === draft.value.trim()
              fieldOrigins[parsedPath.canonicalPath] = {
                draftId: draft.draftId,
                sourceReferences: draft.sourceReferences,
                reportedFactReferences: draft.reportedFactReferences,
                sourceKind: draft.turnId.startsWith('ambient-trigger:') ? 'ambient-trigger' : 'assistant-chat',
                adoptionMode: exactVerbatim ? 'ai-adopted' : 'ai-edited',
                updatedAt: now,
                actorId: draft.proposedByActorId,
                turnId: draft.turnId,
                ...(draft.rationale ? { rationale: draft.rationale.slice(0, 600) } : {}),
              }
            }
            agentDrafts = agentDrafts.filter(entry => entry.draftId !== draft.draftId
              && !(groupKind === 'clinical-note' && alternateNote(entry, draft)))
          }
        }

        const summary = targetGroup.report_summary
        const currentSummary = summary && !this.#reportSummaryStale(input.context, subject.subjectId, targetGroup)
        if (editItem.reportChoices) {
          if (!summary || !currentSummary) throw this.#stalePreview()
          const path = 'clinicalNote.auxiliaryExamination'
          const result = applyReportChoices(summary, editItem.reportChoices, payload.auxiliaryExamination, fieldOrigins[path], now, input.context.actorId)
          if (!result) throw this.#stalePreview()
          if (result.origin) {
            payload.auxiliaryExamination = result.value
            fieldOrigins[path] = result.origin
            lockedPaths = addLockedFieldPaths(lockedPaths, [path])
          }
        }

        const validation = validateChangesetGroupPayload(groupKind, payload, {
          investigationKind,
          orderAction,
        })
        if (!validation.success) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
            `医生编辑后的组载荷不符合 schema：${validation.issues.join('；')}`,
            400,
          )
        }

        // 已阅后，对同一字段再次明确提交原值也算核对。单改其他字段不解除拦截。
        if (currentSummary) {
          summary.reviewFields = summary.reviewFields?.filter(field =>
            !editItem.operations?.some(op => op.kind === 'set' && op.fieldPath === `clinicalNote.${field}`))
          const auxiliary = payload.auxiliaryExamination ?? summary.previous
          summary.obsoleteLines = summary.obsoleteLines?.filter(line => typeof auxiliary === 'string' && auxiliary.includes(line))
          if (!summary.reviewFields?.length) delete summary.reviewFields
          if (!summary.obsoleteLines?.length) delete summary.obsoleteLines
        }
        const updated = this.#repository.updateDraftGroup(input.context, {
          changesetId,
          groupId: targetGroup.group_id,
          ...(summary && { reportSummary: summary }),
          ...(groupKind === 'clinical-note' ? { fieldOrigins } : {}),
          payloadJson: JSON.stringify(validation.data),
          lockedFieldPathsJson: JSON.stringify(lockedPaths),
          agentDraftJson: JSON.stringify(agentDrafts),
          updatedAt: now,
        })
        if (!updated) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '目标组状态已变化，无法保存编辑',
            409,
          )
        }
        effects.push({
          kind: 'updated',
          reference: `ClinicalChangesetGroup/${targetGroup.group_id}`,
          versionId: String(createdNew ? 1 : expectedRevForBump + 1),
        })
      }

      const finalRev = this.#finalizeChangesetRev(
        input.context,
        changesetId,
        createdNew,
        expectedRevForBump,
        now,
      )
      effects.unshift({
        kind: createdNew ? 'created' : 'updated',
        reference: `ClinicalChangeset/${changesetId}`,
        versionId: String(finalRev),
      })

      if (adoptedEntries.length > 0) {
        this.#verifyAdoptedFacts(input.context, subject, adoptedEntries)
        this.#recordAdoptionAudit(input.context, changesetId, adoptedEntries)
      }

      const changesetView = this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
      return {
        data: {
          changeset: changesetView,
          importedLegacyGroupKinds,
          adoptedEntries,
        },
        effects,
      }
    })
  }

  // ── Operation 4: clinical-changeset.adopt ──────────────────────────────────

  #planSuggestion(context: ActorContext, kind: AdoptClinicalChangesetInput['subjectKind'], id: string) {
    if (kind !== 'outpatient' && kind !== 'patient') return
    const row = this.#repository.findOpenChangesetBySubject(context, kind, id)
    if (!row) return
    const group = this.#repository.listGroupsByChangeset(context, row.changeset_id)
      .find(item => item.group_kind === 'longitudinal-action' && item.status === 'draft')
    if (!group) return
    const [entry] = parseAgentDraftsJson(group.agent_draft_json)
    if (entry) return { groupId: group.group_id, changesetId: row.changeset_id, entry }
  }

  #recordPlanAdoption(context: ActorContext, suggestion: { groupId: string; changesetId: string; entry: ChangesetAgentDraftEntry },
    mode: AdoptedDraftAuditEntry['mode']) {
    const { entry, groupId, changesetId } = suggestion
    const audit = { groupId, mode, draftId: entry.draftId, fieldPath: entry.fieldPath, kind: entry.kind,
      proposedByActorId: entry.proposedByActorId, proposedByPractitionerRoleId: entry.proposedByPractitionerRoleId,
      adoptedByActorId: context.actorId, adoptedByPractitionerRoleId: context.practitionerRoleId ?? null, staleConfirmed: false }
    this.#recordAdoptionAudit(context, changesetId, [audit])
    return audit
  }

  adopt(input: {
    readonly context: ActorContext
    readonly body: AdoptClinicalChangesetInput
    readonly idempotencyKey: string
  }): AdoptClinicalChangesetResponse {
    const parsed = adoptClinicalChangesetInputSchema.parse(input.body)
    const { subjectKind: kind, subjectId } = parsed
    if (this.planActions && kind === 'patient') {
      const source = planSourceSchema.parse({ subjectKind: kind, subjectId })
      const plans = this.#plans(input.context)
      const authorize = () => plans.authorizeSource(source)
      return this.#commands.execute({ context: input.context, idempotencyKey: input.idempotencyKey, input: parsed,
        operation: 'clinical-changeset.adopt', contextRequirement: 'current', dataSchema: adoptClinicalChangesetDataSchema,
        expectedVersions: {}, authorize, beforeReplay: authorize }, () => {
        const suggestion = this.#planSuggestion(input.context, kind, subjectId)
        if (!suggestion || !this.#draftMatchesAdoptScope(parsed, suggestion.groupId, suggestion.entry) || suggestion.entry.stale) throw this.#stalePreview()
        plans.edit(source, parsed.expectedRev, parsePlanDraft(suggestion.entry.value), suggestion.groupId)
        const adoptedEntries = [this.#recordPlanAdoption(input.context, suggestion, 'explicit-adopt')]
        return { data: { changeset: this.#loadChangesetViewOrThrow(input.context, kind, subjectId), adoptedEntries, skippedStaleDraftIds: [] }, effects: [] }
      })
    }
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    return this.#commands.execute({
      authorize: () => {
        this.#assertClinicianActor(input.context)
        this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: adoptClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.adopt',
    }, () => {
      const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      const now = this.#currentTime(input.context)
      const changeset = this.#requireOpenWritableChangeset(input.context, subject, parsed.expectedRev)
      const groups = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)

      const requested = parsed.draftIds ?? (parsed.draftId ? [parsed.draftId] : undefined)
      const targetGroups = this.#draftTargets(groups, parsed.groupId, requested && new Set(requested))

      const adoptedEntries: AdoptedDraftAuditEntry[] = []
      const skippedStaleDraftIds: string[] = []
      const effects: CommandEffect[] = []
      let mutatedAnyGroup = false

      const groupPlans: Array<{
        readonly group: ClinicalChangesetGroupRow
        readonly groupKind: EnabledChangesetGroupKind | 'longitudinal-action'
        readonly evaluated: { readonly drafts: ChangesetAgentDraftEntry[]; readonly changed: boolean }
        readonly matchedIndices: number[]
      }> = []
      let totalMatchedDrafts = 0

      for (const { group, drafts: rawDrafts } of targetGroups) {
        const groupKind = this.planActions && subjectKind === 'outpatient' && group.group_kind === 'longitudinal-action'
          ? group.group_kind
          : assertEnabledGroupKind(group.group_kind, subjectKind, {
            investigationKind: group.investigation_kind,
            orderAction: group.order_action,
          })

        // 实时核查所引用资料的最新版本，确保版本漂移的草稿被标为过期
        const evaluated = this.#evaluateDraftsStale(input.context, subject, rawDrafts, now)
        const drafts = evaluated.drafts
        const matchedIndices: number[] = []

        for (let i = 0; i < drafts.length; i += 1) {
          const entry = drafts[i]!
          if (this.#draftMatchesAdoptScope(parsed, group.group_id, entry)) {
            matchedIndices.push(i)
          }
        }
        totalMatchedDrafts += matchedIndices.length
        groupPlans.push({ group, groupKind, evaluated, matchedIndices })
      }

      if (parsed.draftIds && totalMatchedDrafts !== parsed.draftIds.length) {
        throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '所选草稿已变化，请重新读取', 409)
      }
      const matchedAnyDraft = totalMatchedDrafts > 0
      const isSingleTargetScope = parsed.draftId !== undefined
        || ((parsed.scope === 'field' || parsed.scope === 'row') && totalMatchedDrafts === 1)

      for (const { group, groupKind, evaluated, matchedIndices } of groupPlans) {
        const drafts = evaluated.drafts
        if (matchedIndices.length === 0) {
          if (evaluated.changed) {
            this.#repository.updateDraftGroupAgentDraftsOnly(input.context, {
              changesetId: changeset.changeset_id,
              groupId: group.group_id,
              agentDraftJson: JSON.stringify(drafts),
              updatedAt: now,
            })
          }
          continue
        }

        if (groupKind === 'longitudinal-action') {
          const entry = drafts[matchedIndices[0]!]!
          if (!this.planActions || drafts.length !== 1 || entry.stale || entry.fieldPath !== 'longitudinal.actions') throw this.#stalePreview()
          const draft = parsePlanDraft(entry.value)
          if (draft.patientId !== changeset.patient_id) throw this.#stalePreview()
          this.#plans(input.context).human()
          this.planActions.validate(input.context, { subjectKind: 'outpatient', subjectId }, draft)
          if (!this.#repository.updateDraftGroup(input.context, { changesetId: changeset.changeset_id, groupId: group.group_id,
            payloadJson: JSON.stringify(draft), lockedFieldPathsJson: JSON.stringify([entry.fieldPath]), agentDraftJson: '[]', updatedAt: now })) throw this.#stalePreview()
          adoptedEntries.push(this.#toAdoptedAuditEntry(input.context, subject, group.group_id, entry, 'explicit-adopt', false))
          effects.push({ kind: 'updated', reference: `ClinicalChangesetGroup/${group.group_id}`, versionId: String(changeset.rev + 1) })
          mutatedAnyGroup = true
          continue
        }

        let payload = parseGroupPayloadJson(group.payload_json)
        let lockedPaths = parseLockedFieldPathsJson(group.locked_field_paths_json)
        const fieldOrigins: ChangesetFieldOriginsMap = { ...group.field_origins }
        let checkedLegacyImport = false
        const adoptedIndices = new Set<number>()
        const bulkNote = groupKind === 'clinical-note' && !isSingleTargetScope
        const outpatientBaseline = (bulkNote || (groupKind === 'diagnosis-set' && subject.subjectKind === 'outpatient'))
          ? this.#readOutpatientBaselineIfNeeded(input.context, subject)
          : undefined
        const signed = bulkNote ? signedNoteFields(outpatientBaseline) : {}

        for (const idx of matchedIndices) {
          const entry = drafts[idx]!
          if (entry.stale && !isSingleTargetScope) {
            skippedStaleDraftIds.push(entry.draftId)
            continue
          }
          this.#assertStaleConfirmation(entry, parsed.confirmStale)

          if (!checkedLegacyImport) {
            checkedLegacyImport = true
            // 首次采纳前如该组尚无医生内容，先导入旧路径未提交草稿，避免接管所有权后丢失已有内容
            const hasClinicianContent = group.payload_json !== '{}' || group.locked_field_paths_json !== '[]'
            if (!hasClinicianContent) {
              const legacyPayload = this.#readUncommittedLegacyPayload(
                input.context,
                subject,
                groupKind,
                group.investigation_kind,
              )
              if (legacyPayload !== undefined) {
                payload = legacyPayload
                lockedPaths = addLockedFieldPaths(
                  lockedPaths,
                  extractLockedFieldPathsFromPayload(groupKind, legacyPayload),
                )
              }
            }
          }

          if (bulkNote && (conflictsWithNote(group, payload, entry, signed)
            || group.report_summary?.reviewFields?.some(field => entry.fieldPath === 'clinicalNote.' + field)
            || hiddenNote(entry, drafts))) continue
          const applied = applyAgentDraftEntryToPayload(payload, groupKind, entry, {
            investigationKind: group.investigation_kind,
            orderAction: group.order_action,
            ...(groupKind === 'diagnosis-set' && subject.subjectKind === 'outpatient'
              ? { hasConfirmedPrimaryDiagnosis: outpatientBaseline?.hasConfirmedPrimaryDiagnosis === true }
              : {}),
          })
          payload = applied.payload
          lockedPaths = addLockedFieldPaths(lockedPaths, applied.lockPaths)
          if (groupKind === 'clinical-note') {
            fieldOrigins[entry.fieldPath] = {
              draftId: entry.draftId,
              sourceReferences: entry.sourceReferences,
              reportedFactReferences: entry.reportedFactReferences,
              sourceKind: entry.turnId.startsWith('ambient-trigger:') ? 'ambient-trigger' : 'assistant-chat',
              adoptionMode: 'ai-adopted',
              updatedAt: now,
              actorId: entry.proposedByActorId,
              turnId: entry.turnId,
              ...(entry.rationale ? { rationale: entry.rationale.slice(0, 600) } : {}),
            }
          }
          adoptedIndices.add(idx)
          adoptedEntries.push(
            this.#toAdoptedAuditEntry(input.context, subject, group.group_id, entry, 'explicit-adopt', entry.stale && parsed.confirmStale === true),
          )
        }

        const remainingDrafts = drafts.filter((entry, idx) => !adoptedIndices.has(idx)
          && !(groupKind === 'clinical-note' && [...adoptedIndices].some(i => alternateNote(entry, drafts[i]!))))
        if (adoptedIndices.size > 0) {
          const validation = validateChangesetGroupPayload(groupKind, payload, {
            investigationKind: group.investigation_kind,
            orderAction: group.order_action,
          })
          if (!validation.success) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
              `采纳后的组载荷不符合 schema：${validation.issues.join('；')}`,
              400,
            )
          }
          this.#repository.updateDraftGroup(input.context, {
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            ...(groupKind === 'clinical-note' ? { fieldOrigins } : {}),
            payloadJson: JSON.stringify(validation.data),
            lockedFieldPathsJson: JSON.stringify(lockedPaths),
            agentDraftJson: JSON.stringify(remainingDrafts),
            updatedAt: now,
          })
          mutatedAnyGroup = true
          effects.push({
            kind: 'updated',
            reference: `ClinicalChangesetGroup/${group.group_id}`,
            versionId: String(changeset.rev + 1),
          })
        } else if (evaluated.changed) {
          this.#repository.updateDraftGroupAgentDraftsOnly(input.context, {
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            agentDraftJson: JSON.stringify(remainingDrafts),
            updatedAt: now,
          })
        }
      }

      if (!matchedAnyDraft) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_DRAFT_NOT_FOUND,
          '未找到匹配的待采纳智能体草稿条目',
          404,
        )
      }

      if (mutatedAnyGroup) {
        const bumped = this.#repository.incrementChangesetRevOptimistic(
          input.context,
          changeset.changeset_id,
          changeset.rev,
          now,
        )
        if (!bumped) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '待签批变更修订号已变化，请重新读取后重试',
            409,
          )
        }
        effects.unshift({
          kind: 'updated',
          reference: `ClinicalChangeset/${changeset.changeset_id}`,
          versionId: String(changeset.rev + 1),
        })
      }

      if (adoptedEntries.length > 0) {
        this.#verifyAdoptedFacts(input.context, subject, adoptedEntries)
        this.#recordAdoptionAudit(input.context, changeset.changeset_id, adoptedEntries)
      }

      const changesetView = this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
      return {
        data: {
          changeset: changesetView,
          adoptedEntries,
          skippedStaleDraftIds,
        },
        effects,
      }
    })
  }

  // ── Operation 5: clinical-changeset.dismiss ────────────────────────────────

  dismiss(input: {
    readonly context: ActorContext
    readonly body: DismissClinicalChangesetInput
    readonly idempotencyKey: string
  }): DismissClinicalChangesetResponse {
    const parsed = dismissClinicalChangesetInputSchema.parse(input.body)
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    return this.#commands.execute({
      authorize: () => {
        this.#assertClinicianActor(input.context)
        this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: dismissClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.dismiss',
    }, () => {
      const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      const now = this.#currentTime(input.context)
      const changeset = this.#requireOpenWritableChangeset(input.context, subject, parsed.expectedRev)
      const groups = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)

      const targetIdSet = parsed.mode === 'entries' ? new Set(parsed.draftIds ?? []) : undefined
      const targets = this.#draftTargets(groups, parsed.groupId, targetIdSet)
      const dismissedDraftIds: string[] = []
      const effects: CommandEffect[] = []

      for (const { group, drafts } of targets) {
        if (drafts.length === 0) continue

        const selectedNotes = targetIdSet && group.group_kind === 'clinical-note'
          ? drafts.filter(entry => targetIdSet.has(entry.draftId)) : []
        const remaining: ChangesetAgentDraftEntry[] = []
        const newlyDismissed: ChangesetAgentDraftEntry[] = []
        let removedInGroup = false
        for (const entry of drafts) {
          const matches = parsed.mode === 'entries'
            ? targetIdSet!.has(entry.draftId) || selectedNotes.some(note => alternateNote(entry, note))
            : entry.turnId === parsed.turnId
          if (matches) {
            dismissedDraftIds.push(entry.draftId)
            newlyDismissed.push(entry)
            removedInGroup = true
          } else {
            remaining.push(entry)
          }
        }
        if (removedInGroup) {
          const mergedDismissedMap = new Map<string, ChangesetAgentDraftEntry>()
          for (const prev of group.dismissed_drafts ?? []) {
            mergedDismissedMap.set(prev.draftId, prev)
          }
          for (const item of newlyDismissed) {
            mergedDismissedMap.set(item.draftId, item)
          }
          const mergedDismissed = [...mergedDismissedMap.values()].slice(-32)
          const groupPayload = parseGroupPayloadJson(group.payload_json)
          const shouldDiscard = !group.report_summary && isEmptyDraftGroup(group.group_kind, groupPayload, remaining.length)
          this.#repository.updateGroupDraftsAndDismissed(input.context, {
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            expectedStatus: 'draft',
            nextStatus: shouldDiscard ? 'discarded' : 'draft',
            agentDraftJson: JSON.stringify(shouldDiscard ? [] : remaining),
            dismissedDrafts: mergedDismissed,
            ...(shouldDiscard ? { lockedFieldPathsJson: group.locked_field_paths_json } : {}),
            updatedAt: now,
          })
          effects.push({
            kind: 'updated',
            reference: `ClinicalChangesetGroup/${group.group_id}`,
            versionId: String(changeset.rev + 1),
          })
        }
      }

      if (targetIdSet && [...targetIdSet].some(id => !dismissedDraftIds.includes(id))) {
        throw new ClinicalProposalError('CHANGESET_DRAFT_NOT_FOUND', '未找到待丢弃的草稿，请核对组与草稿编号', 404)
      }
      if (dismissedDraftIds.length > 0) {
        const bumped = this.#repository.incrementChangesetRevOptimistic(
          input.context,
          changeset.changeset_id,
          changeset.rev,
          now,
        )
        if (!bumped) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '待签批变更修订号已变化，请重新读取后重试',
            409,
          )
        }
        effects.unshift({
          kind: 'updated',
          reference: `ClinicalChangeset/${changeset.changeset_id}`,
          versionId: String(changeset.rev + 1),
        })
      }

      const changesetView = this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
      return {
        data: {
          changeset: changesetView,
          dismissedDraftIds,
        },
        effects,
      }
    })
  }

  // ── Operation 5b: clinical-changeset.restore ───────────────────────────────

  restore(input: {
    readonly context: ActorContext
    readonly body: RestoreClinicalChangesetInput
    readonly idempotencyKey: string
  }): RestoreClinicalChangesetResponse {
    const parsed = restoreClinicalChangesetInputSchema.parse(input.body)
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)

    // 先校验静态身份规则并优先重放既有幂等回执，避免写事务外重复计算预检或受后续状态变更干扰
    this.#assertClinicianActor(input.context)
    const replayed = this.#commands.replayIfExists({
      context: input.context,
      dataSchema: restoreClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.restore',
    })
    if (replayed !== null) {
      return replayed
    }

    // 在开启 SQLite 写事务前同步重跑静态/CDS 预检，避免恢复已丢弃建议时沿用过期绿灯快照
    const subjectSnapshot = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
    const nowBeforeTx = this.#currentTime(input.context)
    const refreshedPrechecks = new Map<string, ChangesetStaticPrecheckResult>()
    const snapshotChangeset = this.#repository.findOpenChangesetBySubject(
      input.context,
      subjectSnapshot.subjectKind,
      subjectSnapshot.subjectId,
    )
    if (snapshotChangeset !== undefined && snapshotChangeset.rev === parsed.expectedRev) {
      const snapshotGroups = this.#repository.listGroupsByChangeset(input.context, snapshotChangeset.changeset_id)
      const snapshotOpenBySlot = new Map<string, ClinicalChangesetGroupRow>()
      for (const group of snapshotGroups) {
        if (group.status === 'draft' || group.status === 'queued' || group.status === 'executing'
          || group.status === 'failed' || group.status === 'ambiguous') {
          const slotKey = changesetGroupSlotKey(group.group_kind, group.investigation_kind)
          if (slotKey !== null) snapshotOpenBySlot.set(slotKey, group)
        }
      }
      const requestedIdSet = new Set(parsed.draftIds)
      for (const group of snapshotGroups) {
        if (group.status !== 'draft' && group.status !== 'discarded') continue
        if (parsed.groupId !== undefined && group.group_id !== parsed.groupId) continue
        if (!isEnabledChangesetGroupKind(group.group_kind)) continue
        const dismissed = group.dismissed_drafts ?? []
        if (dismissed.length === 0) continue

        const slotKey = changesetGroupSlotKey(group.group_kind, group.investigation_kind)
        const targetForPayload = group.status === 'draft'
          ? group
          : (slotKey === null ? undefined : snapshotOpenBySlot.get(slotKey))
        const basePayload = targetForPayload !== undefined && targetForPayload.status === 'draft'
          ? parseGroupPayloadJson(targetForPayload.payload_json)
          : {}

        for (const entry of dismissed) {
          if (!requestedIdSet.has(entry.draftId)) continue
          let candidatePayload = basePayload
          try {
            candidatePayload = applyAgentDraftEntryToPayload(
              basePayload,
              group.group_kind,
              {
                fieldPath: entry.fieldPath,
                kind: entry.kind,
                ...(entry.rowId === undefined ? {} : { rowId: entry.rowId }),
                ...(entry.value === undefined ? {} : { value: entry.value }),
                ...(entry.committedRow === undefined ? {} : { committedRow: entry.committedRow }),
              },
              { investigationKind: group.investigation_kind, orderAction: group.order_action },
            ).payload
          } catch {
            // 候选合并失败将交由静态预检反馈为 schema/domain 问题，不中断恢复流程
          }
          const precheck = runStaticPrecheck({
            context: input.context,
            cds: this.#optional.cds,
            subject: {
              subjectKind: subjectSnapshot.subjectKind,
              subjectId: subjectSnapshot.subjectId,
              patientId: subjectSnapshot.patientId,
              asOf: nowBeforeTx,
            },
            groupKind: group.group_kind,
            investigationKind: group.investigation_kind,
            orderAction: group.order_action,
            candidatePayload,
          })
          refreshedPrechecks.set(`${group.group_id}:${entry.draftId}`, precheck)
        }
      }
    }

    return this.#commands.execute({
      authorize: () => {
        this.#assertClinicianActor(input.context)
        this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: restoreClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.restore',
    }, () => {
      const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
      const now = this.#currentTime(input.context)
      const changeset = this.#requireOpenWritableChangeset(input.context, subject, parsed.expectedRev)
      const groups = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)

      const candidateGroups = groups.filter(group =>
        (group.status === 'draft' || group.status === 'discarded')
        && (parsed.groupId === undefined || group.group_id === parsed.groupId)
        && (group.dismissed_drafts?.length ?? 0) > 0,
      )
      const requestedIds = [...new Set(parsed.draftIds)]
      if (parsed.groupId === undefined) {
        for (const draftId of requestedIds) {
          const hits = candidateGroups.filter(group => group.dismissed_drafts?.some(entry => entry.draftId === draftId))
          if (hits.length > 1) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '待恢复草稿编号跨组重号，请重新读取后按 groupId 指定恢复目标',
              409,
            )
          }
        }
      }

      const targetIdSet = new Set(requestedIds)
      const matchedDraftIds = new Set<string>()
      const restoredDraftIds: string[] = []
      const effects: CommandEffect[] = []
      const openBySlot = new Map<string, ClinicalChangesetGroupRow>()
      for (const group of groups) {
        if (group.status === 'draft' || group.status === 'queued' || group.status === 'executing'
          || group.status === 'failed' || group.status === 'ambiguous') {
          const slotKey = changesetGroupSlotKey(group.group_kind, group.investigation_kind)
          if (slotKey !== null) openBySlot.set(slotKey, group)
        }
      }

      for (const group of candidateGroups) {
        const dismissed = group.dismissed_drafts ?? []
        const toRestore: ChangesetAgentDraftEntry[] = []
        const remainingDismissed: ChangesetAgentDraftEntry[] = []
        for (const entry of dismissed) {
          if (targetIdSet.has(entry.draftId)) {
            const freshPrecheck = refreshedPrechecks.get(`${group.group_id}:${entry.draftId}`)
            toRestore.push(freshPrecheck === undefined ? entry : { ...entry, precheck: freshPrecheck })
            matchedDraftIds.add(entry.draftId)
          } else {
            remainingDismissed.push(entry)
          }
        }
        if (toRestore.length === 0) continue

        if (group.status === 'draft') {
          const active = addressableDrafts(group)
          const existingIds = new Set(active.map(entry => entry.draftId))
          const added = toRestore.filter(entry => !existingIds.has(entry.draftId))
          const nextActive = [...active, ...added]
          const updated = this.#repository.updateGroupDraftsAndDismissed(input.context, {
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            expectedStatus: 'draft',
            nextStatus: 'draft',
            agentDraftJson: JSON.stringify(nextActive),
            dismissedDrafts: remainingDismissed,
            updatedAt: now,
          })
          if (!updated) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '待签批变更组状态已变化，请重新读取后重试',
              409,
            )
          }
          for (const entry of added) restoredDraftIds.push(entry.draftId)
          effects.push({
            kind: 'updated',
            reference: `ClinicalChangesetGroup/${group.group_id}`,
            versionId: String(changeset.rev + 1),
          })
          continue
        }

        const slotKey = changesetGroupSlotKey(group.group_kind, group.investigation_kind)
        const occupying = slotKey === null ? undefined : openBySlot.get(slotKey)
        if (occupying !== undefined && occupying.status !== 'draft') {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '目标草稿槽位当前正在签批或待处理，请先完成处理后再恢复建议',
            409,
          )
        }
        const archivedUpdated = this.#repository.updateGroupDraftsAndDismissed(input.context, {
          changesetId: changeset.changeset_id,
          groupId: group.group_id,
          expectedStatus: 'discarded',
          nextStatus: 'discarded',
          agentDraftJson: '[]',
          dismissedDrafts: remainingDismissed,
          updatedAt: now,
        })
        if (!archivedUpdated) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '历史已丢弃组不可修改，请重新读取后重试',
            409,
          )
        }

        if (occupying !== undefined && occupying.group_id !== group.group_id) {
          const active = addressableDrafts(occupying)
          const existingIds = new Set(active.map(entry => entry.draftId))
          const added = toRestore.filter(entry => !existingIds.has(entry.draftId))
          const nextActive = [...active, ...added]
          const mergedJson = JSON.stringify(nextActive)
          const merged = this.#repository.updateDraftGroupAgentDraftsOnly(input.context, {
            changesetId: changeset.changeset_id,
            groupId: occupying.group_id,
            agentDraftJson: mergedJson,
            updatedAt: now,
          })
          if (!merged) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '目标草稿组已变化，请重新读取后重试',
              409,
            )
          }
          for (const entry of added) restoredDraftIds.push(entry.draftId)
          if (slotKey !== null) {
            openBySlot.set(slotKey, { ...occupying, agent_draft_json: mergedJson })
          }
          effects.push({
            kind: 'updated',
            reference: `ClinicalChangesetGroup/${occupying.group_id}`,
            versionId: String(changeset.rev + 1),
          })
        } else {
          // discarded 为终态，按不可变状态机新建同槽位 draft 组承接恢复草稿
          const newGroupId = uuidv7()
          const restoredJson = JSON.stringify(toRestore)
          const createdSeq = this.#repository.nextGroupCreatedSeq(input.context, changeset.changeset_id)
          this.#repository.insertDraftGroup(input.context, {
            changesetId: changeset.changeset_id,
            groupId: newGroupId,
            groupKind: group.group_kind,
            investigationKind: group.investigation_kind,
            orderAction: group.order_action,
            stepNo: group.step_no,
            createdSeq,
            payloadJson: '{}',
            lockedFieldPathsJson: group.locked_field_paths_json,
            agentDraftJson: restoredJson,
            now,
          })
          for (const entry of toRestore) restoredDraftIds.push(entry.draftId)
          if (slotKey !== null) {
            openBySlot.set(slotKey, {
              ...group,
              group_id: newGroupId,
              created_seq: createdSeq,
              status: 'draft',
              payload_json: '{}',
              agent_draft_json: restoredJson,
              dismissed_drafts: undefined,
            })
          }
          effects.push({
            kind: 'created',
            reference: `ClinicalChangesetGroup/${newGroupId}`,
            versionId: String(changeset.rev + 1),
          })
        }
      }

      if (requestedIds.some(id => !matchedDraftIds.has(id))) {
        throw new ClinicalProposalError('CHANGESET_DRAFT_NOT_FOUND', '未找到待恢复的已丢弃草稿，请核对组与草稿编号', 404)
      }
      if (matchedDraftIds.size > 0) {
        const bumped = this.#repository.incrementChangesetRevOptimistic(
          input.context,
          changeset.changeset_id,
          changeset.rev,
          now,
        )
        if (!bumped) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '待签批变更修订号已变化，请重新读取后重试',
            409,
          )
        }
        effects.unshift({
          kind: 'updated',
          reference: `ClinicalChangeset/${changeset.changeset_id}`,
          versionId: String(changeset.rev + 1),
        })
      }

      const changesetView = this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
      return {
        data: {
          changeset: changesetView,
          restoredDraftIds,
        },
        effects,
      }
    })
  }

  // ── Internal Helpers ───────────────────────────────────────────────────────

  #currentTime(context: ActorContext): string {
    return this.#businessClock.tryNow({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      scenarioRunId: context.scenarioRunId,
    }) ?? this.#now().toISOString()
  }

  #assertProposeActor(context: ActorContext): void {
    if (resolveActorKind(context) !== 'agent') {
      throw new ClinicalProposalError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        'clinical-changeset.propose 仅允许智能体主体调用',
        403,
      )
    }
  }

  #assertClinicianActor(context: ActorContext): void {
    const kind = resolveActorKind(context)
    if (kind === 'human') return
    if (kind === 'agent' && context.agentGrantPurpose === 'evaluation') return
    throw new ClinicalProposalError(
      'OPERATION_IDENTITY_NOT_ALLOWED',
      '仅限人类医生或沙箱评测授权代理执行待签批变更编辑、采纳、丢弃、预演、签批与恢复操作',
      403,
    )
  }

  #resolveAndAuthorizeSubject(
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

    const patientId = this.#resolveSubjectPatientId(context, subjectKind, subjectId)
    if (patientId === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
        `未找到指定${subjectKind === 'outpatient' ? '门诊病例' : '住院记录'} "${subjectId}"`,
        404,
      )
    }

    if (mode === 'read') {
      this.#accessJudgment.assertSubjectRead(context, { subjectKind, subjectId, patientId })
    } else {
      this.#accessJudgment.assertSubjectWrite(context, { subjectKind, subjectId, patientId })
    }

    return { subjectKind, subjectId, patientId }
  }

  #resolveSubjectPatientId(
    context: ActorContext,
    subjectKind: EnabledChangesetSubjectKind,
    subjectId: string,
  ): string | undefined {
    if (subjectKind === 'outpatient') {
      const fromPort = this.#optional.outpatient?.resolveOutpatientSubjectSummary?.(context, subjectId)
      if (fromPort !== undefined) return fromPort.patientId
      const fromScope = this.#optional.outpatientScopeLookup?.findCaseScopeByCaseId(context, subjectId)
      if (fromScope !== undefined) return fromScope.patientId
      return this.#requestContexts.findByCaseId(context, subjectId)?.patient_id
    }
    const fromScope = this.#optional.inpatientScopeLookup?.findAdmissionPatientScope(context, subjectId)
    if (fromScope !== undefined) return fromScope.patientId
    const fromCtx = this.#requestContexts.findByCaseId(context, subjectId)
    if (fromCtx !== undefined) return fromCtx.patient_id
    if (this.#optional.inpatient !== undefined) {
      try {
        return this.#optional.inpatient.readAdmissionBinding(context, subjectId).patientId
      } catch {
        return undefined
      }
    }
    return undefined
  }

  #ensureWritableChangesetForMutation(
    context: ActorContext,
    subject: ResolvedSubject,
    expectedRev: number,
    now: string,
  ): {
    readonly changesetId: string
    readonly createdNew: boolean
    readonly expectedRevForBump: number
  } {
    const existing = this.#repository.findOpenChangesetBySubject(context, subject.subjectKind, subject.subjectId)
    if (existing === undefined) {
      if (expectedRev !== 0) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
          `待签批变更尚不存在，期望修订号应为 0（当前传入 ${expectedRev}）`,
          409,
        )
      }
      const changesetId = uuidv7()
      this.#repository.insertChangeset(context, {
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

  #requireOpenWritableChangeset(
    context: ActorContext,
    subject: ResolvedSubject,
    expectedRev: number,
  ): ClinicalChangesetRow {
    const existing = this.#repository.findOpenChangesetBySubject(context, subject.subjectKind, subject.subjectId)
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

  #finalizeChangesetRev(
    context: ActorContext,
    changesetId: string,
    createdNew: boolean,
    expectedRevForBump: number,
    now: string,
  ): number {
    if (createdNew) return 1
    const bumped = this.#repository.incrementChangesetRevOptimistic(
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

  #resolveOrCreateGroupForPropose(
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
        const existing = this.#repository.findGroupById(context, input.changesetId, input.groupIdHint)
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
          this.#assertGroupEditableForSlot(existing)
          return existing
        }
      }
      const groupId = input.groupIdHint ?? uuidv7()
      const createdSeq = this.#repository.nextGroupCreatedSeq(context, input.changesetId)
      this.#repository.insertDraftGroup(context, {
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
      return this.#repository.findGroupById(context, input.changesetId, groupId)!
    }

    const openSlot = this.#repository.findOpenSlotGroup(
      context,
      input.changesetId,
      input.groupKind,
      input.investigationKind,
    )
    if (openSlot !== undefined) {
      this.#assertGroupEditableForSlot(openSlot)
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
    const createdSeq = this.#repository.nextGroupCreatedSeq(context, input.changesetId)
    this.#repository.insertDraftGroup(context, {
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
    return this.#repository.findGroupById(context, input.changesetId, groupId)!
  }

  #resolveOrCreateGroupForEdit(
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
        const existing = this.#repository.findGroupById(context, input.changesetId, input.groupIdHint)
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
          this.#assertGroupEditableForSlot(existing)
          return { group: existing, importedLegacy: false }
        }
      }
      const groupId = input.groupIdHint ?? uuidv7()
      const createdSeq = this.#repository.nextGroupCreatedSeq(context, input.changesetId)
      this.#repository.insertDraftGroup(context, {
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
        group: this.#repository.findGroupById(context, input.changesetId, groupId)!,
        importedLegacy: false,
      }
    }

    const openSlot = this.#repository.findOpenSlotGroup(
      context,
      input.changesetId,
      input.groupKind,
      input.investigationKind,
    )
    if (openSlot !== undefined) {
      this.#assertGroupEditableForSlot(openSlot)
      if (openSlot.group_kind === input.groupKind) {
        // 若该组此前只有未采纳的智能体草稿且无医生内容，首次编辑仍导入旧路径未提交草稿
        const hasClinicianContent = openSlot.payload_json !== '{}' || openSlot.locked_field_paths_json !== '[]'
        if (!hasClinicianContent && !input.skipLegacyImport) {
          const legacyPayload = this.#readUncommittedLegacyPayload(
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
            this.#repository.updateDraftGroup(context, {
              changesetId: input.changesetId,
              groupId: openSlot.group_id,
              payloadJson: JSON.stringify(legacyPayload),
              lockedFieldPathsJson: JSON.stringify(importedLocks),
              agentDraftJson: openSlot.agent_draft_json,
              updatedAt: input.now,
            })
            return {
              group: this.#repository.findGroupById(context, input.changesetId, openSlot.group_id)!,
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
      this.#repository.discardDraftGroup(context, {
        changesetId: input.changesetId,
        groupId: openSlot.group_id,
        lockedFieldPathsJson: JSON.stringify(discardedLocks),
        updatedAt: input.now,
      })
    }

    const legacyPayload = input.skipLegacyImport
      ? undefined
      : this.#readUncommittedLegacyPayload(context, input.subject, input.groupKind, input.investigationKind)
    const initialLockedPaths = legacyPayload === undefined
      ? []
      : extractLockedFieldPathsFromPayload(input.groupKind, legacyPayload)
    const groupId = input.groupIdHint ?? uuidv7()
    const createdSeq = this.#repository.nextGroupCreatedSeq(context, input.changesetId)
    this.#repository.insertDraftGroup(context, {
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
      group: this.#repository.findGroupById(context, input.changesetId, groupId)!,
      importedLegacy: legacyPayload !== undefined,
    }
  }

  #assertGroupEditableForSlot(group: ClinicalChangesetGroupRow): void {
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

  #readUncommittedLegacyPayload(
    context: ActorContext,
    subject: ResolvedSubject,
    groupKind: EnabledChangesetGroupKind,
    investigationKind: ClinicalChangesetInvestigationKind | null,
  ): Record<string, unknown> | undefined {
    if (subject.subjectKind !== 'outpatient') return undefined
    if (groupKind === 'clinical-note') {
      const legacy = this.#optional.outpatient?.readUncommittedLegacyDrafts?.(context, subject.subjectId)
      if (legacy?.clinicalDocument === undefined) return undefined
      const payload = legacyClinicalDocumentToNotePayload(legacy.clinicalDocument)
      return Object.keys(payload).length === 0 ? undefined : payload
    }
    if (groupKind === 'diagnosis-set') {
      const legacy = this.#optional.outpatient?.readUncommittedLegacyDrafts?.(context, subject.subjectId)
      if (legacy?.diagnosis === undefined || legacy.diagnosis.length === 0) return undefined
      return legacyDiagnosisToGroupPayload(legacy.diagnosis)
    }
    if (groupKind === 'prescription-sheet') {
      const items = this.#optional.pharmacy?.readUncommittedPrescriptionDraft?.(context, subject.subjectId)
      if (items === undefined || items.length === 0) return undefined
      return legacyPrescriptionToGroupPayload(items)
    }
    if (groupKind === 'investigation-batch' && investigationKind !== null) {
      const draft = this.#optional.diagnostics?.readUncommittedInvestigationDraft?.(
        context,
        subject.subjectId,
        investigationKind,
      )
      if (draft === undefined) return undefined
      return legacyInvestigationToGroupPayload(draft)
    }
    return undefined
  }

  #matchGroupFromList(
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

  #tryReadFhirResource(
    context: ActorContext,
    resourceType: string,
    id: string,
  ): Record<string, unknown> | undefined {
    try {
      return this.#fhir.read(context, resourceType, id)
    } catch (error) {
      if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') {
        return undefined
      }
      throw error
    }
  }

  #evaluateDraftsStale(
    context: ActorContext,
    subject: ResolvedSubject,
    drafts: readonly ChangesetAgentDraftEntry[],
    now: string,
  ): { readonly drafts: ChangesetAgentDraftEntry[]; readonly changed: boolean } {
    let changed = false
    const evaluated = drafts.map(entry => {
      if (entry.stale || entry.sourceReferences.length === 0) return entry
      for (const ref of entry.sourceReferences) {
        const parsedRef = parseResourceReference(ref.reference)
        if (parsedRef === undefined) continue
        if (subject.subjectKind === 'outpatient'
          && (parsedRef.resourceType === 'VisitFact' || parsedRef.resourceType === 'AmbientScribeSegment')) {
          if (this.#draftSourceVersion?.(context, subject.subjectId, ref.reference) === ref.versionId) continue
          changed = true
          return { ...entry, stale: true, staleReason: `referenced-resource-updated:${ref.reference}`, staleDetectedAt: now }
        }
        const resource = this.#tryReadFhirResource(context, parsedRef.resourceType, parsedRef.id)
        const currentVersion = typeof resource?.meta === 'object' && resource.meta !== null
          ? (resource.meta as { readonly versionId?: unknown }).versionId
          : undefined
        if (resource === undefined || currentVersion !== ref.versionId) {
          changed = true
          return {
            ...entry,
            stale: true,
            staleReason: `referenced-resource-updated:${ref.reference}`,
            staleDetectedAt: now,
          }
        }
      }
      return entry
    })
    return { drafts: evaluated, changed }
  }

  #draftTargets(groups: readonly ClinicalChangesetGroupRow[], groupId: string | undefined, ids: ReadonlySet<string> | undefined) {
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

  #draftMatchesAdoptScope(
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

  #assertStaleConfirmation(entry: ChangesetAgentDraftEntry, confirmStale: boolean | undefined): void {
    if (entry.stale && confirmStale !== true) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED,
        '所引用资料已更新，单条采纳过期草稿须医生显式确认（confirmStale: true）',
        409,
        { draftId: entry.draftId, staleReason: entry.staleReason },
      )
    }
  }

  #toAdoptedAuditEntry(
    context: ActorContext,
    subject: ResolvedSubject,
    groupId: string,
    draft: ChangesetAgentDraftEntry,
    mode: 'explicit-adopt' | 'direct-edit',
    staleConfirmed: boolean,
  ): AdoptedDraftAuditEntry {
    if (draft.ambientSource) {
      const source = this.#resolveAmbient(context, subject, draft.ambientSource, draft.fieldPath, draft.value)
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

  #verifyAdoptedFacts(context: ActorContext, subject: ResolvedSubject, entries: readonly AdoptedDraftAuditEntry[]): void {
    const references = entries.flatMap(entry => entry.reportedFactReferences ?? [])
    if (references.length === 0) return
    if (this.#optional.reportedFacts === undefined) {
      throw new ModuleDisabledError('clinical-evidence.reported-facts', 'clinical-evidence', '临床证据核验端口未启用，无法采纳自报事实草稿')
    }
    this.#optional.reportedFacts.verifyInCurrentTransaction(context, {
      kind: subject.subjectKind, id: subject.subjectId, patientId: subject.patientId,
    }, references)
  }

  #recordAdoptionAudit(
    context: ActorContext,
    changesetId: string,
    adoptedEntries: readonly AdoptedDraftAuditEntry[],
  ): void {
    this.#commands.recordAuditEventInCurrentTransaction(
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

  #loadChangesetViewOrThrow(
    context: ActorContext,
    subjectKind: ClinicalChangesetSubjectKind,
    subjectId: string,
  ): ClinicalChangesetView {
    const row = this.#repository.findOpenChangesetBySubject(context, subjectKind, subjectId)
    if (row === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
        '待签批变更不存在或已关闭',
        404,
      )
    }
    const groups = this.#repository.listGroupsByChangeset(context, row.changeset_id)
    const directives = this.#repository.listDirectiveReceiptsByChangeset(context, row.changeset_id)
    return this.#buildChangesetView(context, row, groups, directives, drafts => [...drafts])
  }

  #toDirectiveReceiptView(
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

  #canRestorePlanPreview(
    context: ActorContext,
    preview: NonNullable<ClinicalChangesetView['lastPreview']>,
  ): boolean {
    if (!this.planActions || (preview.subjectKind !== 'outpatient' && preview.subjectKind !== 'patient')) return false
    try {
      this.#plans(context).preview({
        subjectKind: preview.subjectKind,
        subjectId: preview.subjectId,
        expectedRev: preview.rev,
        selectedGroupIds: preview.selectedGroupIds,
        expectedVersions: preview.expectedVersions,
      }, false)
      return true
    } catch (error) {
      if (
        error instanceof ClinicalProposalError
        || error instanceof ExpectedVersionConflictError
        || (typeof error === 'object' && error !== null && 'status' in error
          && typeof error.status === 'number' && error.status >= 400 && error.status < 500)
      ) {
        return false
      }
      throw error
    }
  }

  #canRestorePreview(
    context: ActorContext,
    subject: { readonly subjectKind: ClinicalChangesetSubjectKind; readonly subjectId: string; readonly patientId: string },
    view: ClinicalChangesetView,
  ): boolean {
    const preview = view.lastPreview
    if (!preview || view.status === 'closed' || view.patientId !== subject.patientId
      || preview.subjectKind !== subject.subjectKind || preview.subjectId !== subject.subjectId
      || preview.changesetId !== view.changesetId || preview.rev !== view.rev
      || view.lastPreviewRev !== view.rev || view.lastPreviewAt !== preview.checkedAt
      || preview.groups.length !== preview.selectedGroupIds.length) return false

    const groups = new Map(view.groups.map(group => [group.groupId, group]))
    for (const [index, result] of preview.groups.entries()) {
      const group = groups.get(result.groupId)
      if (!group || group.status !== 'draft' || group.reportSummary?.status === 'stale' || result.groupId !== preview.selectedGroupIds[index]
        || group.groupKind !== result.groupKind || group.orderAction !== result.orderAction
        || group.investigationKind !== result.investigationKind
        || computeGroupPayloadSha256(group.payload) !== result.payloadSha256) return false
    }
    if (preview.groups.some(group => group.groupKind === 'longitudinal-action')) {
      return this.#canRestorePlanPreview(context, preview)
    }
    if (subject.subjectKind !== 'outpatient' && subject.subjectKind !== 'inpatient') return false
    if (computePreviewPayloadDigest(view.rev, preview.groups, preview) !== preview.payloadDigest) return false
    try {
      this.#assertExpectedVersionsCurrent(context, {
        subjectKind: subject.subjectKind,
        subjectId: subject.subjectId,
        patientId: subject.patientId,
      }, preview.expectedVersions)
      return true
    } catch (error) {
      if (error instanceof ExpectedVersionConflictError) return false
      throw error
    }
  }

  #buildChangesetView(
    context: ActorContext,
    row: ClinicalChangesetRow,
    groupRows: readonly ClinicalChangesetGroupRow[],
    directiveRows: readonly ClinicalDirectiveReceiptRow[],
    transformDrafts: (drafts: readonly ChangesetAgentDraftEntry[]) => ChangesetAgentDraftEntry[],
  ): ClinicalChangesetView {
    const directiveByGroupId = new Map<string, ClinicalDirectiveReceiptRow>(
      directiveRows.map(directive => [directive.group_id, directive]),
    )
    const groups: ClinicalChangesetGroupView[] = groupRows.map(group => {
      const parsedError = group.error_json === null
        ? null
        : changesetSignGroupErrorSchema.parse(JSON.parse(group.error_json))
      const directiveRow = directiveByGroupId.get(group.group_id)
      const directiveReceipt = directiveRow === undefined
        ? null
        : this.#toDirectiveReceiptView(directiveRow, group.investigation_kind)
      return {
        groupId: group.group_id,
        groupKind: group.group_kind,
        investigationKind: group.investigation_kind,
        orderAction: group.order_action,
        stepNo: group.step_no,
        createdSeq: group.created_seq,
        status: group.status,
        payload: parseGroupPayloadJson(group.payload_json),
        lockedFieldPaths: parseLockedFieldPathsJson(group.locked_field_paths_json),
        agentDrafts: transformDrafts(addressableDrafts(group)),
        ...(group.report_summary && { reportSummary: group.status === 'draft' && this.#reportSummaryStale(context, row.subject_id, group)
          ? { ...group.report_summary, status: 'stale' as const } : group.report_summary }),
        ...(group.field_origins && Object.keys(group.field_origins).length > 0 ? { fieldOrigins: group.field_origins } : {}),
        ...(group.dismissed_drafts && group.dismissed_drafts.length > 0 ? { dismissedAgentDrafts: group.dismissed_drafts } : {}),
        executionBinding: group.execution_binding,
        executionIdempotencyKey: group.execution_idempotency_key,
        attemptActorId: group.attempt_actor_id,
        attemptPractitionerRoleId: group.attempt_practitioner_role_id,
        leaseVersion: group.lease_version,
        reconciliationState: group.reconciliation_state,
        supersededByGroupId: group.superseded_by_group_id,
        directiveReceipt,
        error: parsedError,
        downstreamStatus: group.downstream_status,
        downstreamSource: group.downstream_source,
        downstreamReason: group.downstream_reason,
        ...(group.return_source ? { returnSource: group.return_source } : {}),
        ...(group.return_history.length ? { returnHistory: group.return_history } : {}),
        downstreamStatusSeq: group.downstream_status_seq,
        downstreamUpdatedAt: group.downstream_updated_at,
        returnResolvedByGroupId: group.return_resolved_by_group_id,
        returnResolvedAt: group.return_resolved_at,
        returnResolution: group.return_resolution,
        createdAt: group.created_at,
        updatedAt: group.updated_at,
      }
    })
    const lastPreview = row.last_preview_json === null
      ? null
      : clinicalChangesetSignPreviewResultSchema.parse(JSON.parse(row.last_preview_json))
    return clinicalChangesetViewSchema.parse({
      changesetId: row.changeset_id,
      patientId: row.patient_id,
      subjectKind: row.subject_kind,
      subjectId: row.subject_id,
      rev: row.rev,
      status: row.status,
      attentionReason: row.attention_reason,
      lastPreviewRev: row.last_preview_rev,
      lastPreviewAt: row.last_preview_at,
      lastPreview,
      openedByActorId: row.opened_by_actor_id,
      closedReason: row.closed_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      closedAt: row.closed_at,
      groups,
    })
  }

  // ── Operation 6: clinical-changeset.sign.preview ──────────────────────

  async previewSign(input: {
    readonly context: ActorContext
    readonly body: PreviewClinicalChangesetSignInput
  }): Promise<PreviewClinicalChangesetSignResponse> {
    if (this.planActions && this.#plans(input.context).selected(input.body)) {
      let stamp = this.#database.mainWriteStamp()
      const { result } = this.#database.withPreviewSnapshot(() => this.#commands.runSilentPreview(() => {
        const plans = this.#plans(input.context)
        const { preview } = plans.preview(input.body)
        plans.sign({ ...input.body, previewDigest: preview.payloadDigest }, randomUUID())
        return preview
      }))
      const nowMs = this.#testHooks?.nowMs ?? (() => performance.now())
      const publish = (preview: PreviewClinicalChangesetSignResponse) => {
        const previewJson = JSON.stringify(preview)
        const started = nowMs()
        return this.#commands.runInTransaction(() => {
          this.#assertPreviewStamp(stamp)
          if (!this.#repository.saveLastPreview(input.context, { changesetId: preview.changesetId,
            expectedRev: preview.rev, previewJson, previewAt: preview.checkedAt })) throw this.#stalePreview()
          const elapsed = nowMs() - started
          if (elapsed > CHANGESET_PREVIEW_BUDGET_MS && !preview.degraded) {
            stamp = this.#database.mainWriteStamp()
            throw new PreviewBudgetExceededError(elapsed)
          }
          return preview
        })
      }
      try { return publish(result) } catch (error) {
        if (!(error instanceof PreviewBudgetExceededError)) throw error
        return publish(this.#plans(input.context).bindPreview(result, true))
      }
    }
    return this.#runPreview(input, 'publish')
  }

  #reportReview(context: ActorContext, subject: ResolvedSubject,
    plans: readonly { groupKind: string; group: ClinicalChangesetGroupRow }[]) {
    if (subject.subjectKind !== 'outpatient') return
    const first = plans.find(plan => ['clinical-note', 'prescription-sheet', 'medication-conclusion'].includes(plan.groupKind))
    if (!first) return
    const reports = this.#optional.diagnostics?.pendingSameVisitReview(context, subject.subjectId)
    if (reports?.length) return { groupId: first.group.group_id, reports }
  }

  async #runPreview(input: {
    readonly context: ActorContext
    readonly body: PreviewClinicalChangesetSignInput
  }, mode: 'publish' | 'replay' | 'replay-degraded'): Promise<PreviewClinicalChangesetSignResponse> {
    const parsed = previewClinicalChangesetSignInputSchema.parse(input.body)
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)
    this.#assertSigningDoctorActor(input.context)

    return withChangesetTelemetryAsync(
      this.#telemetry,
      {
        stage: 'preview',
        subjectKind,
        groupCount: parsed.selectedGroupIds.length,
        workspaceId: input.context.workspaceId,
        epoch: input.context.epoch,
      },
      async (recordMeta) => this.#serializeWorkspacePreview(input.context.workspaceId, async () => {
        await this.#testHooks?.onPreviewEnterWorkspaceLock?.(input.context.workspaceId)
        let stamp = this.#database.mainWriteStamp()
        const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')

        const loaded = this.#loadAndValidateSelectedGroupsForSign(
          input.context,
          subject,
          parsed.expectedRev,
          parsed.selectedGroupIds,
        )
        const outpatientBaseline = this.#readOutpatientBaselineIfNeeded(input.context, subject)
        const inpatientBaseline = this.#readInpatientBaselineIfNeeded(input.context, subject)
        const orderedPlans = await this.#buildSignExecutionPlans(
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
        this.#assertOutpatientSignPrerequisites(subject, orderedPlans, outpatientBaseline)

        const initialExpectedVersions = this.#resolveInitialExpectedVersions(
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
        const preparedByGroupId = await this.#prepareAsyncGroupContexts(
          input.context,
          subject,
          orderedPlans,
        )
        const reportReview = this.#reportReview(input.context, subject, orderedPlans)
        const review = reportReview && await this.#optional.diagnostics!.prepareSameVisitReview(
          input.context, subject.subjectId, reportReview.reports)
        const checkedAt = this.#currentTime(input.context)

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
            cds: this.#optional.cds,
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
              this.#testHooks?.onPreviewGroupStart?.({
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
                const execResult = this.#commands.runInTransaction(() => (
                  this.#executeInternalGroup({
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
          const silentOutcome = this.#database.withPreviewSnapshot(() => this.#commands.runSilentPreview(runGroups))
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
        const nowMs = this.#testHooks?.nowMs ?? (() => performance.now())
        const publish = (preview: PreviewClinicalChangesetSignResponse) => {
          const previewJson = JSON.stringify(preview)
          const started = nowMs()
          this.#latestPreview = this.#commands.runInTransaction(() => {
            this.#assertPreviewStamp(stamp)
            for (const group of loaded.selectedGroups) this.#assertGroupAllowed(group)
            if (!this.#repository.saveLastPreview(input.context, {
              changesetId,
              expectedRev: loaded.changeset.rev,
              previewJson,
              previewAt: checkedAt,
            })) throw this.#stalePreview()
            const saved = { changesetId, stamp: this.#database.mainWriteStamp() }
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

  #stalePreview(): ClinicalProposalError {
    return new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_PREVIEW_STALE,
      '预演快照已变化，请重新预演后再签批',
      409,
    )
  }

  #assertPreviewStamp(stamp: string): void {
    if (stamp !== this.#database.mainWriteStamp()) throw this.#stalePreview()
  }

  // ── Operation 7: clinical-changeset.sign ──────────────────────────────

  async sign(input: {
    readonly context: ActorContext
    readonly body: SignClinicalChangesetInput
    readonly idempotencyKey: string
  }): Promise<SignClinicalChangesetResponse> {
    const parsed = signClinicalChangesetInputSchema.parse(input.body)
    if (this.planActions && this.#plans(input.context).selected(parsed)) {
      const { context, idempotencyKey } = input
      const plans = this.#plans(context)
      return this.#commands.execute({ context, idempotencyKey, input: parsed, operation: 'clinical-changeset.sign', contextRequirement: 'current',
        expectedVersions: {}, dataSchema: signClinicalChangesetDataSchema, authorize: plans.human, beforeReplay: plans.human }, () => {
        const { group, effects, runId } = plans.sign(parsed, idempotencyKey)
        this.#commands.recordAuditEventInCurrentTransaction(context, 'longitudinal.action.apply',
          { runId, payloadDigest: parsed.previewDigest, effects }, 'success', { entityReference: `ClinicalChangesetGroup/${group.group_id}` })
        return { data: { runId, outcome: 'committed' as const, groups: [this.#toSignGroupOutcome(group)],
          changeset: this.#loadChangesetViewOrThrow(context, parsed.subjectKind, parsed.subjectId) }, effects }
      })
    }
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)
    this.#assertSigningDoctorActor(input.context)

    // 若同幂等键已有已提交回执则直接重放（先于当前主体写权限校验，以便交接或转科后仍可取回已提交回执）
    const replayed = this.#commands.replayIfExists({
      context: input.context,
      dataSchema: signClinicalChangesetDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.sign',
    })
    if (replayed !== null) return replayed

    const freezeStamp = this.#database.mainWriteStamp()
    const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')

    const practitionerRoleId = input.context.practitionerRoleId!
    const loaded = this.#loadAndValidateSelectedGroupsForSign(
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

    const outpatientBaseline = this.#readOutpatientBaselineIfNeeded(input.context, subject)
    const inpatientBaseline = this.#readInpatientBaselineIfNeeded(input.context, subject)
    const orderedPlans = await this.#buildSignExecutionPlans(
      subject,
      loaded.selectedGroups,
      outpatientBaseline,
    )
    this.#assertOutpatientSignPrerequisites(subject, orderedPlans, outpatientBaseline)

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
    const reportReview = this.#reportReview(input.context, subject, orderedPlans)
    if (!isDeepStrictEqual(reportReview, persistedPreview.reportReview)
      || Boolean(reportReview) !== Boolean(parsed.confirmReportReview)) throw this.#stalePreview()
    const review = reportReview && await this.#optional.diagnostics!.prepareSameVisitReview(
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
    const matchesPublishedStamp = (stamp: string) => this.#latestPreview?.changesetId === loaded.changeset.changeset_id
      && this.#latestPreview.stamp === stamp
    const equivalentPreview = (preview: typeof persistedPreview) =>
      isDeepStrictEqual({ ...preview, checkedAt: persistedPreview.checkedAt }, persistedPreview)
    if (!matchesPublishedStamp(freezeStamp)) {
      this.#assertExpectedVersionsCurrent(input.context, subject, initialExpectedVersions)
      const fresh = await this.#runPreview({
        context: input.context,
        body: {
          subjectKind,
          subjectId: subject.subjectId,
          expectedRev: parsed.expectedRev,
          selectedGroupIds: parsed.selectedGroupIds,
        },
      }, persistedPreview.degraded ? 'replay-degraded' : 'replay')
      if (!equivalentPreview(fresh)) {
        if (this.#testHooks?.onBeforeClearMatchingPreview) await this.#testHooks.onBeforeClearMatchingPreview()
        this.#repository.clearMatchingPreview(input.context, loaded.changeset)
        assertNoHardBlock(fresh)
        throw this.#stalePreview()
      }
    }
    const preparedByGroupId = await this.#prepareAsyncGroupContexts(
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
        this.#resolveDraftingAgentActorIds(
          input.context,
          loaded.changeset.changeset_id,
          plan.group.group_id,
          loaded.allGroups,
        ),
      )
    }

    if (this.#testHooks?.onBeforeFreeze) await this.#testHooks.onBeforeFreeze()
    const runId = uuidv7()
    const frozenAt = this.#currentTime(input.context)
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
      this.#telemetry,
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
        this.#commands.runInTransaction(() => {
          const currentChangeset = this.#repository.findOpenChangesetBySubject(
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
          const currentGroups = this.#repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
          for (const group of currentGroups) {
            if (parsed.selectedGroupIds.includes(group.group_id)) this.#assertGroupAllowed(group)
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
          this.#assertExpectedVersionsCurrent(input.context, subject, initialExpectedVersions)
          const currentStamp = this.#database.mainWriteStamp()
          if (!equivalentPreview(currentPreview)) throw this.#stalePreview()
          if (currentStamp !== freezeStamp) {
            if (preparedByGroupId.size > 0 || !matchesPublishedStamp(currentStamp)) throw this.#stalePreview()
            const currentSubject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')
            if (currentSubject.patientId !== subject.patientId) throw this.#stalePreview()
          }
          const frozeChangeset = this.#repository.freezeChangesetForSign(input.context, {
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
            const frozen = this.#repository.freezeGroupToQueued(input.context, {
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
        this.#commands.runInTransaction(() => {
          const now = this.#currentTime(input.context)
          const currentChangeset = this.#repository.findChangesetById(input.context, loaded.changeset.changeset_id)
          if (
            currentChangeset === undefined
            || currentChangeset.status !== 'executing'
            || currentChangeset.execution_run_id !== runId
          ) {
            return
          }
          const causeSummary = cause === undefined ? undefined : summarizeSignGroupError(cause)
          const groupsBefore = this.#repository.listGroupsByChangeset(input.context, loaded.changeset.changeset_id)
          const interruptedGroupIds: string[] = []
          for (const group of groupsBefore) {
            if (group.status !== 'executing' || group.run_id !== runId) continue
            if (group.execution_binding === 'external-write-port') {
              const marked = this.#repository.markExecutingGroupInterruptedExternal(input.context, {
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
              const marked = this.#repository.markExecutingGroupInterruptedInternal(input.context, {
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
          this.#repository.revertRunQueuedGroupsToDraft(input.context, {
            changesetId: loaded.changeset.changeset_id,
            runId,
            updatedAt: now,
          })
          const currentGroups = this.#repository.listGroupsByChangeset(input.context, loaded.changeset.changeset_id)
          const nextAttentionReason = resolveChangesetAttentionReason(currentGroups)
          const nextStatus = nextAttentionReason === null ? 'open' : 'attention-required'
          const completed = this.#repository.completeExecutionRun(input.context, {
            changesetId: loaded.changeset.changeset_id,
            runId,
            nextStatus,
            attentionReason: nextAttentionReason,
            updatedAt: now,
          })
          if (completed || interruptedGroupIds.length > 0) {
            const abortCode = causeSummary?.code ?? 'CHANGESET_PROCESS_INTERRUPTED'
            this.#commands.recordAuditEventInCurrentTransaction(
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
      await this.#testHooks?.onAfterFreeze?.({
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
        if (index > 0) this.#testHooks?.onBetweenGroups?.()
        const plan = orderedPlans[index]!
        const groupIdempotencyKey = `changeset:${loaded.changeset.changeset_id}:g${plan.group.group_id}:r${loaded.changeset.rev}`
        const effectiveOverride = overridesByGroupId.get(plan.group.group_id) ?? parsed.clinicalOverride
        const draftingAgentActorIds = draftingAgentsByGroupId.get(plan.group.group_id) ?? []

        if (plan.executionBinding === 'external-write-port') {
          const leaseVersion = this.#commands.runInTransaction(() => {
            this.#assertExpectedVersionsCurrent(input.context, subject, workingVersions)
            this.#assertNonInternalStaticSafetyClear(input.context, subject, plan)
            const started = this.#repository.markExternalGroupExecuting(input.context, {
              changesetId: loaded.changeset.changeset_id,
              groupId: plan.group.group_id,
              runId,
              attemptActorId: input.context.actorId,
              attemptPractitionerRoleId: practitionerRoleId,
              frozenActingContextJson,
              frozenExpectedVersionsJson: JSON.stringify(workingVersions),
              updatedAt: this.#currentTime(input.context),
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
              this.#telemetry,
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
                await this.#testHooks?.onBeforeExternalSubmit?.({
                  changesetId: loaded.changeset.changeset_id,
                  groupId: plan.group.group_id,
                  groupKind: plan.groupKind,
                  idempotencyKey: groupIdempotencyKey,
                  leaseVersion,
                })
                const outcome = await this.#executeExternalWritePortAttempt({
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
              const committedAt = this.#currentTime(input.context)
              const projectedDownstream = projectExternalDownstreamStatus(externalAttempt.downstreamStatus)
              const applied = this.#commands.runInTransaction(() => {
                if (plan.group.return_source && !this.#repository.findPendingReturnSource(input.context, loaded.changeset.changeset_id, plan.group.return_source)) return null
                const updated = this.#repository.commitExternalGroupWithLease(input.context, {
                  changesetId: loaded.changeset.changeset_id,
                  groupId: plan.group.group_id,
                  leaseVersion,
                  receiptJson: JSON.stringify(externalAttempt.receipt),
                  updatedAt: committedAt,
                  ...(projectedDownstream === undefined ? {} : { downstream: projectedDownstream }),
                })
                if (!updated) return false
                this.#commands.recordAuditEventInCurrentTransaction(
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

            const externalAttempt = submitted.kind === 'committed' ? this.#freezeReturnConflict(submitted) : submitted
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
              return this.#commands.execute({
                context: input.context,
                dataSchema: signClinicalChangesetDataSchema,
                expectedVersions: {},
                idempotencyKey: input.idempotencyKey,
                input: parsed,
                operation: 'clinical-changeset.sign',
              }, () => {
                const frozenAtTs = this.#currentTime(input.context)
                const frozen = this.#repository.freezeExternalGroupAmbiguousWithLease(input.context, {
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
                this.#repository.revertRunQueuedGroupsAndMarkAttention(input.context, {
                  changesetId: loaded.changeset.changeset_id,
                  runId,
                  attentionReason: 'outcome-ambiguous',
                  updatedAt: frozenAtTs,
                })
                this.#commands.recordAuditEventInCurrentTransaction(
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
                const refreshedView = this.#loadChangesetViewOrThrow(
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
            return this.#commands.execute({
              context: input.context,
              dataSchema: signClinicalChangesetDataSchema,
              expectedVersions: {},
              idempotencyKey: input.idempotencyKey,
              input: parsed,
              operation: 'clinical-changeset.sign',
            }, () => {
              const failedAtTs = this.#currentTime(input.context)
              const failed = this.#repository.failExternalGroupWithLease(input.context, {
                changesetId: loaded.changeset.changeset_id,
                groupId: plan.group.group_id,
                leaseVersion,
                errorJson: JSON.stringify(externalAttempt.error),
                updatedAt: failedAtTs,
              })
              if (!failed) {
                throw new StaleExternalLeaseError(plan.group.group_id, leaseVersion)
              }
              this.#repository.revertRunQueuedGroupsAndMarkAttention(input.context, {
                changesetId: loaded.changeset.changeset_id,
                runId,
                attentionReason: 'group-failed',
                updatedAt: failedAtTs,
              })
              this.#commands.recordAuditEventInCurrentTransaction(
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
              const refreshedView = this.#loadChangesetViewOrThrow(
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
          this.#commands.runInTransaction(() => {
            this.#assertExpectedVersionsCurrent(input.context, subject, workingVersions)
            this.#assertNonInternalStaticSafetyClear(input.context, subject, plan)
            const started = this.#repository.markGroupExecuting(input.context, {
              changesetId: loaded.changeset.changeset_id,
              groupId: plan.group.group_id,
              runId,
              attemptActorId: input.context.actorId,
              attemptPractitionerRoleId: practitionerRoleId,
              frozenActingContextJson,
              frozenExpectedVersionsJson: JSON.stringify(workingVersions),
              updatedAt: this.#currentTime(input.context),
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
              this.#telemetry,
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
                const issued = this.#commands.runInTransaction(
                  () => {
                    const issuedAt = this.#currentTime(input.context)
                    const directiveId = uuidv7()
                    const directiveKind = plan.groupKind as ClinicalDirectiveKind
                    const structuredSummary = this.#buildDirectiveStructuredSummary({
                      context: input.context,
                      directiveKind,
                      investigationKind: plan.group.investigation_kind,
                      caseId: subject.subjectId,
                      encounterId: outpatientBaseline?.encounterId,
                      patientId: subject.patientId,
                      payload: plan.payload,
                    })
                    this.#repository.insertDirectiveReceipt(input.context, {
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
                    this.#commands.recordAuditEventInCurrentTransaction(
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
                    const directiveRow = this.#repository.findDirectiveReceiptById(input.context, directiveId)!
                    const directiveView = this.#toDirectiveReceiptView(directiveRow, plan.group.investigation_kind)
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
                      this.#testHooks?.onBeforeGroupCommit?.({
                        changesetId: loaded.changeset.changeset_id,
                        groupId: plan.group.group_id,
                        groupKind: plan.groupKind,
                        runId,
                      })
                      const fenced = this.#repository.commitGroupFenced(input.context, {
                        changesetId: loaded.changeset.changeset_id,
                        groupId: plan.group.group_id,
                        runId,
                        attemptActorId: input.context.actorId,
                        attemptPractitionerRoleId: practitionerRoleId,
                        receiptJson: JSON.stringify(execReceipt),
                        updatedAt: this.#currentTime(input.context),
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
            this.#commands.runInTransaction(() => {
              this.#repository.failGroupAndRevertQueuedToDraft(input.context, {
                changesetId: loaded.changeset.changeset_id,
                failedGroupId: plan.group.group_id,
                runId,
                errorJson: JSON.stringify(errorSummary),
                attentionReason: isFencingLost ? 'fencing-lost' : 'group-failed',
                updatedAt: this.#currentTime(input.context),
              })
            })
            throw error
          }
        }

        this.#commands.runInTransaction(() => {
          const started = this.#repository.markGroupExecuting(input.context, {
            changesetId: loaded.changeset.changeset_id,
            groupId: plan.group.group_id,
            runId,
            attemptActorId: input.context.actorId,
            attemptPractitionerRoleId: practitionerRoleId,
            frozenActingContextJson,
            frozenExpectedVersionsJson: JSON.stringify(workingVersions),
            updatedAt: this.#currentTime(input.context),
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
            this.#telemetry,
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
              const committedResult = this.#commands.runInTransaction(
                () => {
                  const result = this.#executeInternalGroup({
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
                    this.#testHooks?.onBeforeGroupCommit?.({
                      changesetId: loaded.changeset.changeset_id,
                      groupId: plan.group.group_id,
                      groupKind: plan.groupKind,
                      runId,
                    })
                    const fenced = this.#repository.commitGroupFenced(input.context, {
                      changesetId: loaded.changeset.changeset_id,
                      groupId: plan.group.group_id,
                      runId,
                      attemptActorId: input.context.actorId,
                      attemptPractitionerRoleId: practitionerRoleId,
                      receiptJson: JSON.stringify(execReceipt),
                      updatedAt: this.#currentTime(input.context),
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
            this.#commands.runInTransaction(() => {
              this.#repository.failGroupAndRevertQueuedToDraft(input.context, {
                changesetId: loaded.changeset.changeset_id,
                failedGroupId: plan.group.group_id,
                runId,
                errorJson: JSON.stringify(errorSummary),
                attentionReason: isFencingLost ? 'fencing-lost' : 'group-failed',
                updatedAt: this.#currentTime(input.context),
              })
              this.#commands.recordAuditEventInCurrentTransaction(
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

          return this.#commands.execute({
            context: input.context,
            dataSchema: signClinicalChangesetDataSchema,
            expectedVersions: {},
            idempotencyKey: input.idempotencyKey,
            input: parsed,
            operation: 'clinical-changeset.sign',
          }, () => {
            this.#repository.failGroupAndRevertQueuedToDraft(input.context, {
              changesetId: loaded.changeset.changeset_id,
              failedGroupId: plan.group.group_id,
              runId,
              errorJson: JSON.stringify(errorSummary),
              attentionReason: 'group-failed',
              updatedAt: this.#currentTime(input.context),
            })
            const refreshedView = this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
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
      return this.#commands.execute({
        context: input.context,
        dataSchema: signClinicalChangesetDataSchema,
        expectedVersions: {},
        idempotencyKey: input.idempotencyKey,
        input: parsed,
        operation: 'clinical-changeset.sign',
      }, () => {
        const currentGroups = this.#repository.listGroupsByChangeset(input.context, loaded.changeset.changeset_id)
        const nextAttentionReason = resolveChangesetAttentionReason(currentGroups)
        this.#repository.completeExecutionRun(input.context, {
          changesetId: loaded.changeset.changeset_id,
          runId,
          nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
          attentionReason: nextAttentionReason,
          updatedAt: this.#currentTime(input.context),
        })
        const refreshedView = this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId)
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

  async recover(input: {
    readonly context: ActorContext
    readonly body: RecoverClinicalChangesetInput
    readonly idempotencyKey: string
  }): Promise<RecoverClinicalChangesetResponse> {
    const parsed = recoverClinicalChangesetInputSchema.parse(input.body)
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)
    this.#assertSigningDoctorActor(input.context)

    return withChangesetTelemetryAsync(
      this.#telemetry,
      {
        stage: 'recover',
        subjectKind,
        groupId: parsed.groupId,
        recoverAction: parsed.action,
        workspaceId: input.context.workspaceId,
        epoch: input.context.epoch,
      },
      async (recordMeta) => {
        // 先于当前主体写权限校验重放同操作者已提交回执，以便交接或转科后仍可恢复结果
        const replayed = this.#commands.replayIfExists({
          context: input.context,
          dataSchema: recoverClinicalChangesetDataSchema,
          expectedVersions: {},
          idempotencyKey: input.idempotencyKey,
          input: parsed,
          operation: 'clinical-changeset.recover',
        })
        if (replayed !== null) {
          recordMeta({
            outcome: 'replayed',
            changesetId: replayed.data.changeset.changesetId,
            groupId: replayed.data.group.groupId,
            groupKind: replayed.data.group.groupKind,
          })
          return replayed
        }

        const subject = this.#resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')

        const changeset = this.#repository.findOpenChangesetBySubject(
          input.context,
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
        const group = this.#repository.findGroupById(input.context, changeset.changeset_id, parsed.groupId)
        if (group === undefined) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
            `待签批组 "${parsed.groupId}" 不存在`,
            404,
            { groupId: parsed.groupId },
          )
        }
        this.#assertGroupAllowed(group)
        recordMeta({
          outcome: 'error',
          changesetId: changeset.changeset_id,
          groupId: group.group_id,
          groupKind: group.group_kind,
          executionBinding: group.execution_binding ?? undefined,
        })

        // 处于执行中或对账冻结的外部组禁止重试、退回草稿、放弃或接手（409 CHANGESET_GROUP_RECONCILIATION_FROZEN）；
        // 对账冻结组仅允许经人工核实登记对账结论（reconcile-verdict）离开冻结；执行中的外部组一律拒绝。
        if (group.status === 'executing' && group.execution_binding === 'external-write-port') {
          this.#assertGroupNotReconciliationFrozen(group)
        }
        if (parsed.action !== 'reconcile-verdict') {
          this.#assertGroupNotReconciliationFrozen(group)
        }

        if (changeset.status === 'executing') {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
            '待签批变更正在签批执行中，拒绝恢复或同事接手操作',
            409,
          )
        }

        if (group.status !== parsed.expectedGroupStatus) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            `待签批组 "${group.group_id}" 当前状态为 "${group.status}"，与期望状态 "${parsed.expectedGroupStatus}" 不一致`,
            409,
            {
              groupId: group.group_id,
              currentStatus: group.status,
              expectedGroupStatus: parsed.expectedGroupStatus,
            },
          )
        }

        if (parsed.action === 'discard' && group.status === 'committed'
          && (group.downstream_status === 'returned' || group.downstream_status === 'cancelled') && group.return_resolution === null) {
          return this.#commands.execute({ context: input.context, dataSchema: recoverClinicalChangesetDataSchema, expectedVersions: {},
            idempotencyKey: input.idempotencyKey, input: parsed, operation: 'clinical-changeset.recover' }, () => {
            const now = this.#currentTime(input.context)
            if (!this.#repository.resolveDownstreamReturn(input.context, group, null, now)) {
              throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '退回已处理，请刷新后核对', 409)
            }
            this.#refreshDownstreamAttention(input.context, changeset.changeset_id, now)
            const current = this.#repository.findGroupById(input.context, changeset.changeset_id, group.group_id)!
            return { data: { action: parsed.action, outcome: 'discarded' as const, groupId: group.group_id, supersededByGroupId: null,
              changeset: this.#loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId),
              group: this.#toSignGroupOutcome(current), replacementGroup: null }, effects: [] }
          })
        }

        const groupKind = assertEnabledGroupKind(group.group_kind, subject.subjectKind, {
          investigationKind: group.investigation_kind,
          orderAction: group.order_action,
        })

        if (parsed.action === 'reconcile-verdict') {
          const verdict = parsed.reconciliationVerdict!
          if (
            group.execution_binding !== 'external-write-port'
            || group.status !== 'ambiguous'
            || group.reconciliation_state !== 'frozen'
          ) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '仅处于对账冻结态（ambiguous / frozen）的外部写端口组支持登记人工对账结论',
              409,
              {
                groupId: group.group_id,
                status: group.status,
                executionBinding: group.execution_binding,
                reconciliationState: group.reconciliation_state,
              },
            )
          }
          await this.#testHooks?.onBeforeRecoverClaim?.({
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            action: parsed.action,
            actorId: input.context.actorId,
          })

          const response = this.#commands.execute({
            context: input.context,
            dataSchema: recoverClinicalChangesetDataSchema,
            expectedVersions: {},
            idempotencyKey: input.idempotencyKey,
            input: parsed,
            operation: 'clinical-changeset.recover',
          }, () => {
            const now = this.#currentTime(input.context)
            const currentChangeset = this.#repository.findOpenChangesetBySubject(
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
            const currentGroup = this.#repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              parsed.groupId,
            )
            if (currentGroup === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                `待签批组 "${parsed.groupId}" 不存在`,
                404,
              )
            }
            if (currentGroup.status === 'executing' && currentGroup.execution_binding === 'external-write-port') {
              this.#assertGroupNotReconciliationFrozen(currentGroup)
            }
            if (currentChangeset.status === 'executing') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更正在签批执行中，拒绝登记对账结论',
                409,
              )
            }
            if (
              currentGroup.execution_binding !== 'external-write-port'
              || currentGroup.status !== 'ambiguous'
              || currentGroup.reconciliation_state !== 'frozen'
            ) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标外部组已离开对账冻结态，请刷新后核对',
                409,
                {
                  groupId: currentGroup.group_id,
                  currentStatus: currentGroup.status,
                  reconciliationState: currentGroup.reconciliation_state,
                },
              )
            }

            const accepted = currentGroup.receipt_json === null ? undefined : parseGroupPayloadJson(currentGroup.receipt_json)
            if (accepted && (verdict !== 'confirmed-applied' || (parsed.externalReceiptId && parsed.externalReceiptId !== accepted.externalReceiptId))) {
              throw new ClinicalProposalError('CHANGESET_GROUP_MISMATCH', '医院已受理，请核对原回执并确认已执行', 409)
            }
            const manualReceiptJson = verdict === 'confirmed-applied'
              ? JSON.stringify({
                  catalogOperationId: currentGroup.catalog_operation_id,
                  commandOperation: currentGroup.command_operation,
                  ...accepted,
                  idempotencyKey: currentGroup.execution_idempotency_key,
                  executionBinding: 'external-write-port',
                  reconciledByManualVerdict: true,
                  reconciliationVerdict: 'confirmed-applied',
                  verifiedByActorId: input.context.actorId,
                  verifiedByPractitionerRoleId: input.context.practitionerRoleId ?? null,
                  verifiedAt: now,
                  externalReceiptId: accepted?.externalReceiptId ?? parsed.externalReceiptId ?? null,
                  reason: parsed.reason ?? null,
                })
              : null
            const manualErrorJson = verdict === 'confirmed-not-applied'
              ? JSON.stringify({
                  code: 'EXTERNAL_WRITE_CONFIRMED_NOT_APPLIED',
                  message: parsed.reason ?? '医生人工核实外部系统未执行该写入，已解除对账冻结，可原键重试或放弃',
                  reason: 'confirmed-not-applied',
                  httpStatus: 409,
                })
              : null

            const updated = this.#repository.applyExternalReconciliationVerdict(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              verdict,
              receiptJson: manualReceiptJson,
              errorJson: manualErrorJson,
              updatedAt: now,
            })
            if (!updated) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标外部组状态已变化，未能登记对账结论',
                409,
              )
            }

            const allGroups = this.#repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
            const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
            this.#repository.updateChangesetAttentionState(input.context, {
              changesetId: currentChangeset.changeset_id,
              nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
              attentionReason: nextAttentionReason,
              updatedAt: now,
            })

            this.#commands.recordAuditEventInCurrentTransaction(
              input.context,
              'clinical-changeset.reconciliation-verdict',
              {
                changesetId: currentChangeset.changeset_id,
                groupId: currentGroup.group_id,
                idempotencyKey: currentGroup.execution_idempotency_key,
                verdict,
                ...(parsed.externalReceiptId === undefined ? {} : { externalReceiptId: parsed.externalReceiptId }),
                ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
              },
              'success',
              {
                action: 'E',
                entityReference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                entityRole: 'clinical-changeset-reconciliation',
              },
            )

            const refreshedView = this.#loadChangesetViewOrThrow(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            const refreshedRow = this.#repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              currentGroup.group_id,
            )!
            const outcome = verdict === 'confirmed-applied'
              ? 'reconciled-confirmed-applied' as const
              : 'reconciled-confirmed-not-applied' as const

            return {
              data: {
                action: 'reconcile-verdict' as const,
                outcome,
                groupId: currentGroup.group_id,
                changeset: refreshedView,
                group: this.#toSignGroupOutcome(refreshedRow),
                supersededByGroupId: null,
                replacementGroup: null,
              },
              effects: [{
                kind: 'updated' as const,
                reference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                versionId: String(refreshedView.rev),
              }],
            }
          })
          recordMeta({
            outcome: response.data.outcome,
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            groupKind,
            executionBinding: 'external-write-port',
          })
          return response
        }

        if (parsed.action === 'retry-original-key' && group.return_source) {
          this.#repository.requireReturnSource(input.context, group.changeset_id, group.return_source)
        }
        if (parsed.action === 'retry-original-key' && group.execution_binding === 'external-write-port') {
          if (
            parsed.expectedAttemptActorId !== undefined
            && group.attempt_actor_id !== null
            && parsed.expectedAttemptActorId !== group.attempt_actor_id
          ) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              `期望原执行医生 "${parsed.expectedAttemptActorId}" 与实际执行医生 "${group.attempt_actor_id}" 不一致`,
              409,
            )
          }

          const outpatientBaseline = this.#readOutpatientBaselineIfNeeded(input.context, subject)
          const inpatientBaseline = this.#readInpatientBaselineIfNeeded(input.context, subject)

          await this.#testHooks?.onBeforeRecoverClaim?.({
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            action: parsed.action,
            actorId: input.context.actorId,
          })

          const retryRunId = uuidv7()
          const retryStartedAt = this.#currentTime(input.context)
          const claimedExternal = this.#commands.runInTransaction(() => {
            const currentChangeset = this.#repository.findOpenChangesetBySubject(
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
            const currentGroup = this.#repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              parsed.groupId,
            )
            if (currentGroup === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                `待签批组 "${parsed.groupId}" 不存在`,
                404,
              )
            }
            this.#assertGroupNotReconciliationFrozen(currentGroup)
            if (currentChangeset.status === 'executing') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更正在签批执行中，拒绝并发重试',
                409,
              )
            }
            if (
              currentGroup.status !== 'failed'
              || currentGroup.execution_binding !== 'external-write-port'
              || currentGroup.execution_idempotency_key === null
              || currentGroup.approved_by_actor_id === null
              || currentGroup.approved_at === null
              || currentGroup.catalog_operation_id === null
              || currentGroup.command_operation === null
            ) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                `外部写端口组 "${currentGroup.group_id}" 当前状态为 "${currentGroup.status}"，不可原键重试`,
                409,
                { groupId: currentGroup.group_id, currentStatus: currentGroup.status },
              )
            }

            if (currentGroup.frozen_expected_versions_json !== null) {
              const frozenExpectedVersions = z.record(z.string(), z.string()).parse(
                JSON.parse(currentGroup.frozen_expected_versions_json),
              )
              this.#assertExpectedVersionsCurrent(input.context, subject, frozenExpectedVersions)
            }

            const currentPayload = parseGroupPayloadJson(currentGroup.payload_json)
            if (
              currentGroup.frozen_payload_sha256 !== null
              && computeGroupPayloadSha256(currentPayload) !== currentGroup.frozen_payload_sha256
            ) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '失败外部组冻结载荷摘要校验不一致，禁止原键重发',
                409,
              )
            }

            this.#assertNonInternalStaticSafetyClear(input.context, subject, {
              group: currentGroup,
              groupKind,
              payload: currentPayload,
            })

            const claim = this.#repository.claimFailedExternalGroupForRetry(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              runId: retryRunId,
              startedAt: retryStartedAt,
            })
            if (!claim.changesetClaimed) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更已被其他签批或恢复任务锁定',
                409,
              )
            }
            if (!claim.groupClaimed) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标外部失败组已被其他并发操作处理',
                409,
              )
            }
            return {
              lockedGroup: currentGroup,
              leaseVersion: claim.leaseVersion,
              frozenPayload: currentPayload,
            }
          })

          const lockedGroup = claimedExternal.lockedGroup
          const leaseVersion = claimedExternal.leaseVersion
          const originalIdempotencyKey = lockedGroup.execution_idempotency_key!

          await this.#testHooks?.onAfterRecoverClaim?.({
            changesetId: changeset.changeset_id,
            groupId: lockedGroup.group_id,
            action: 'retry-original-key',
            runId: retryRunId,
          })

          const submitted = await withChangesetTelemetryAsync(
            this.#telemetry,
            {
              stage: 'group_execute',
              changesetId: changeset.changeset_id,
              runId: retryRunId,
              subjectKind: subject.subjectKind,
              groupId: lockedGroup.group_id,
              groupKind,
              executionBinding: 'external-write-port',
              workspaceId: input.context.workspaceId,
              epoch: input.context.epoch,
            },
            async (groupMeta) => {
              await this.#testHooks?.onBeforeExternalSubmit?.({
                changesetId: changeset.changeset_id,
                groupId: lockedGroup.group_id,
                groupKind,
                idempotencyKey: originalIdempotencyKey,
                leaseVersion,
              })
              const outcome = await this.#executeExternalWritePortAttempt({
                returnSource: lockedGroup.return_source,
                context: input.context,
                subject,
                encounterId: outpatientBaseline?.encounterId ?? inpatientBaseline?.encounterId,
                changesetId: changeset.changeset_id,
                groupId: lockedGroup.group_id,
                groupKind,
                investigationKind: lockedGroup.investigation_kind,
                orderAction: lockedGroup.order_action,
                stepNo: lockedGroup.step_no,
                payload: claimedExternal.frozenPayload,
                catalogOperationId: lockedGroup.catalog_operation_id!,
                commandOperation: lockedGroup.command_operation!,
                idempotencyKey: originalIdempotencyKey,
                approvedByActorId: lockedGroup.approved_by_actor_id!,
                approvedAt: lockedGroup.approved_at!,
                leaseVersion,
              })
              groupMeta({
                outcome: outcome.kind === 'committed'
                  ? 'committed'
                  : outcome.kind === 'ambiguous'
                    ? 'ambiguous_frozen'
                    : 'failed',
              })
              return outcome
            },
          )

          // 在同一事务内按 lease_version 条件更新、落库外部写入审计并写入命令回执
          let response: RecoverClinicalChangesetResponse
          try {
            response = this.#commands.execute({
              context: input.context,
              dataSchema: recoverClinicalChangesetDataSchema,
              expectedVersions: {},
              idempotencyKey: input.idempotencyKey,
              input: parsed,
              operation: 'clinical-changeset.recover',
            }, () => {
              const now = this.#currentTime(input.context)
              const externalAttempt = submitted.kind === 'committed' && lockedGroup.return_source
                && !this.#repository.findPendingReturnSource(input.context, changeset.changeset_id, lockedGroup.return_source)
                ? this.#freezeReturnConflict(submitted) : submitted
              const recoverOutcome = externalAttempt.kind === 'committed'
                ? (externalAttempt.reconciledViaLookup ? 'reconciled-from-receipt' as const : 'replayed-and-committed' as const)
                : externalAttempt.kind === 'ambiguous' ? 'frozen-ambiguous' as const : 'retry-failed' as const
              if (externalAttempt.kind === 'committed') {
                const projectedDownstream = projectExternalDownstreamStatus(externalAttempt.downstreamStatus)
                const committed = this.#repository.commitExternalGroupWithLease(input.context, {
                  changesetId: changeset.changeset_id,
                  groupId: lockedGroup.group_id,
                  leaseVersion,
                  receiptJson: JSON.stringify(externalAttempt.receipt),
                  updatedAt: now,
                  ...(projectedDownstream === undefined ? {} : { downstream: projectedDownstream }),
                })
                if (!committed) {
                  throw new StaleExternalLeaseError(lockedGroup.group_id, leaseVersion)
                }
                const currentGroups = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)
                const nextAttentionReason = resolveChangesetAttentionReason(currentGroups)
                this.#repository.completeExecutionRun(input.context, {
                  changesetId: changeset.changeset_id,
                  runId: retryRunId,
                  nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
                  attentionReason: nextAttentionReason,
                  updatedAt: now,
                })
                this.#commands.recordAuditEventInCurrentTransaction(
                  input.context,
                  'clinical-changeset.external-write-committed',
                  {
                    changesetId: changeset.changeset_id,
                    groupId: lockedGroup.group_id,
                    idempotencyKey: originalIdempotencyKey,
                    leaseVersion,
                    externalReceiptId: externalAttempt.externalReceiptId,
                    reconciledViaLookup: externalAttempt.reconciledViaLookup,
                  },
                  'success',
                  {
                    action: 'E',
                    entityReference: `ClinicalChangesetGroup/${lockedGroup.group_id}`,
                    entityRole: 'clinical-changeset-external-write',
                  },
                )
              } else if (externalAttempt.kind === 'ambiguous') {
                const frozen = this.#repository.freezeExternalGroupAmbiguousWithLease(input.context, {
                  changesetId: changeset.changeset_id,
                  groupId: lockedGroup.group_id,
                  leaseVersion,
                  errorJson: JSON.stringify(externalAttempt.error),
                  receiptJson: JSON.stringify(externalAttempt.receipt),
                  updatedAt: now,
                })
                if (!frozen) {
                  throw new StaleExternalLeaseError(lockedGroup.group_id, leaseVersion)
                }
                const currentGroups = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)
                const nextAttentionReason = resolveChangesetAttentionReason(currentGroups) ?? 'outcome-ambiguous'
                this.#repository.completeExecutionRun(input.context, {
                  changesetId: changeset.changeset_id,
                  runId: retryRunId,
                  nextStatus: 'attention-required',
                  attentionReason: nextAttentionReason,
                  updatedAt: now,
                })
                this.#commands.recordAuditEventInCurrentTransaction(
                  input.context,
                  'clinical-changeset.external-write-ambiguous',
                  {
                    changesetId: changeset.changeset_id,
                    groupId: lockedGroup.group_id,
                    idempotencyKey: originalIdempotencyKey,
                    leaseVersion,
                    code: externalAttempt.error.code,
                  },
                  'failed',
                  {
                    action: 'E',
                    entityReference: `ClinicalChangesetGroup/${lockedGroup.group_id}`,
                    entityRole: 'clinical-changeset-external-write',
                  },
                )
              } else {
                const failed = this.#repository.failExternalGroupWithLease(input.context, {
                  changesetId: changeset.changeset_id,
                  groupId: lockedGroup.group_id,
                  leaseVersion,
                  errorJson: JSON.stringify(externalAttempt.error),
                  updatedAt: now,
                })
                if (!failed) {
                  throw new StaleExternalLeaseError(lockedGroup.group_id, leaseVersion)
                }
                const currentGroups = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)
                const nextAttentionReason = resolveChangesetAttentionReason(currentGroups) ?? 'group-failed'
                this.#repository.completeExecutionRun(input.context, {
                  changesetId: changeset.changeset_id,
                  runId: retryRunId,
                  nextStatus: 'attention-required',
                  attentionReason: nextAttentionReason,
                  updatedAt: now,
                })
                this.#commands.recordAuditEventInCurrentTransaction(
                  input.context,
                  'clinical-changeset.external-write-failed',
                  {
                    changesetId: changeset.changeset_id,
                    groupId: lockedGroup.group_id,
                    idempotencyKey: originalIdempotencyKey,
                    leaseVersion,
                    code: externalAttempt.error.code,
                  },
                  'failed',
                  {
                    action: 'E',
                    entityReference: `ClinicalChangesetGroup/${lockedGroup.group_id}`,
                    entityRole: 'clinical-changeset-external-write',
                  },
                )
              }
              const refreshedView = this.#loadChangesetViewOrThrow(
                input.context,
                subject.subjectKind,
                subject.subjectId,
              )
              const refreshedRow = this.#repository.findGroupById(
                input.context,
                changeset.changeset_id,
                lockedGroup.group_id,
              )!
              return {
                data: {
                  action: 'retry-original-key' as const,
                  outcome: recoverOutcome,
                  groupId: lockedGroup.group_id,
                  changeset: refreshedView,
                  group: this.#toSignGroupOutcome(refreshedRow),
                  supersededByGroupId: null,
                  replacementGroup: null,
                },
                effects: [{
                  kind: 'updated' as const,
                  reference: `ClinicalChangesetGroup/${lockedGroup.group_id}`,
                  versionId: String(refreshedView.rev),
                }],
              }
            })
          } catch (error) {
            if (error instanceof StaleExternalLeaseError) {
              recordMeta({
                outcome: 'stale_lease_ignored',
                changesetId: changeset.changeset_id,
                groupId: lockedGroup.group_id,
                groupKind,
                executionBinding: 'external-write-port',
              })
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST,
                `外部写入重试结果的租约版本已过期（groupId=${lockedGroup.group_id}, leaseVersion=${leaseVersion}），晚到结果已忽略`,
                409,
                { groupId: lockedGroup.group_id, leaseVersion, staleLeaseIgnored: true },
              )
            }
            throw error
          }
          recordMeta({
            outcome: response.data.outcome,
            changesetId: changeset.changeset_id,
            groupId: lockedGroup.group_id,
            groupKind,
            executionBinding: 'external-write-port',
          })
          return response
        }

        if (parsed.action === 'retry-original-key') {
          if (group.execution_binding !== 'internal-command' || group.attempt_actor_id === null) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '仅内部失败组支持原键重试',
              409,
              { groupId: group.group_id, executionBinding: group.execution_binding },
            )
          }
          if (group.attempt_actor_id !== input.context.actorId) {
            throw new ClinicalProposalError(
              'ROLE_NOT_ALLOWED',
              '原键重试仅限原执行医生本人操作，其他同事请使用同事接手（colleague-takeover）',
              403,
              { groupId: group.group_id, attemptActorId: group.attempt_actor_id },
            )
          }
          if (
            group.attempt_practitioner_role_id !== null
            && group.attempt_practitioner_role_id !== input.context.practitionerRoleId
          ) {
            throw new ClinicalProposalError(
              'ROLE_NOT_ALLOWED',
              '原键重试必须使用原冻结执业岗位，切岗后请改用退回草稿或同事接手',
              403,
              {
                groupId: group.group_id,
                attemptPractitionerRoleId: group.attempt_practitioner_role_id,
                currentPractitionerRoleId: input.context.practitionerRoleId ?? null,
              },
            )
          }
          if (
            parsed.expectedAttemptActorId !== undefined
            && parsed.expectedAttemptActorId !== group.attempt_actor_id
          ) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              `期望原执行医生 "${parsed.expectedAttemptActorId}" 与实际执行医生 "${group.attempt_actor_id}" 不一致`,
              409,
            )
          }
          const preparedByGroupId = await this.#prepareAsyncGroupContexts(
            input.context,
            subject,
            [{ group, groupKind }],
          )
          await this.#testHooks?.onBeforeRecoverClaim?.({
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            action: parsed.action,
            actorId: input.context.actorId,
          })

          const retryRunId = uuidv7()
          const retryStartedAt = this.#currentTime(input.context)
          const claimOutcome = this.#commands.runInTransaction(():
            | {
                readonly mode: 'reconcile'
                readonly receipt: RecoveredCommandReceipt
                readonly lockedGroup: ClinicalChangesetGroupRow
              }
            | {
                readonly mode: 'replay'
                readonly lockedGroup: ClinicalChangesetGroupRow
                readonly frozenExpectedVersions: Record<string, string>
              } => {
            const currentChangeset = this.#repository.findOpenChangesetBySubject(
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
                '待签批变更正在签批执行中，拒绝并发重试',
                409,
              )
            }
            const currentGroup = this.#repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              parsed.groupId,
            )
            if (currentGroup === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                `待签批组 "${parsed.groupId}" 不存在`,
                404,
              )
            }
            this.#assertGroupNotReconciliationFrozen(currentGroup)
            if (currentGroup.status !== 'failed') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                `待签批组 "${currentGroup.group_id}" 当前状态为 "${currentGroup.status}"，无法继续原键重试`,
                409,
                { groupId: currentGroup.group_id, currentStatus: currentGroup.status },
              )
            }
            if (
              currentGroup.execution_binding !== 'internal-command'
              || currentGroup.attempt_actor_id !== input.context.actorId
              || (
                currentGroup.attempt_practitioner_role_id !== null
                && currentGroup.attempt_practitioner_role_id !== input.context.practitionerRoleId
              )
              || currentGroup.command_operation === null
              || currentGroup.execution_idempotency_key === null
              || currentGroup.frozen_expected_versions_json === null
            ) {
              throw new ClinicalProposalError(
                'ROLE_NOT_ALLOWED',
                '原键重试仅限原执行医生在原执业岗位下对内部失败组操作',
                403,
              )
            }

            // 先经内核恢复查询核对原幂等键是否已提交
            const lookup = this.#commands.lookupRecoveryReceipt({
              workspaceId: input.context.workspaceId,
              epoch: input.context.epoch,
              actorId: currentGroup.attempt_actor_id,
              operation: currentGroup.command_operation,
              idempotencyKey: currentGroup.execution_idempotency_key,
            })
            if (lookup.found) {
              return { mode: 'reconcile', receipt: lookup.receipt, lockedGroup: currentGroup }
            }

            // 确认回执不存在后，校验全部冻结预期版本是否发生漂移
            const frozenExpectedVersions = z.record(z.string(), z.string()).parse(
              JSON.parse(currentGroup.frozen_expected_versions_json),
            )
            this.#assertExpectedVersionsCurrent(input.context, subject, frozenExpectedVersions)

            const currentPayload = parseGroupPayloadJson(currentGroup.payload_json)
            if (
              currentGroup.frozen_payload_sha256 !== null
              && computeGroupPayloadSha256(currentPayload) !== currentGroup.frozen_payload_sha256
            ) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '失败组冻结载荷摘要校验不一致，禁止原键重放',
                409,
              )
            }

            const claimed = this.#repository.claimFailedGroupForRetry(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              runId: retryRunId,
              attemptActorId: input.context.actorId,
              startedAt: retryStartedAt,
            })
            if (!claimed.changesetClaimed) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更已被其他签批或恢复任务锁定',
                409,
              )
            }
            if (!claimed.groupClaimed) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标失败组已被其他并发操作处理',
                409,
              )
            }
            return { mode: 'replay', lockedGroup: currentGroup, frozenExpectedVersions }
          })

          if (claimOutcome.mode === 'reconcile') {
            const response = this.#commands.execute({
              context: input.context,
              dataSchema: recoverClinicalChangesetDataSchema,
              expectedVersions: {},
              idempotencyKey: input.idempotencyKey,
              input: parsed,
              operation: 'clinical-changeset.recover',
            }, () => {
              const now = this.#currentTime(input.context)
              const currentChangeset = this.#repository.findOpenChangesetBySubject(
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
                  '待签批变更正在签批执行中，拒绝并发补记',
                  409,
                )
              }
              const receiptPayload = this.#buildRecoveredReceiptPayload(
                claimOutcome.lockedGroup,
                claimOutcome.receipt,
              )
              const reconciled = this.#repository.reconcileFailedGroupFromReceipt(input.context, {
                changesetId: changeset.changeset_id,
                groupId: claimOutcome.lockedGroup.group_id,
                attemptActorId: input.context.actorId,
                receiptJson: JSON.stringify(receiptPayload),
                updatedAt: now,
              })
              if (!reconciled) {
                throw new ClinicalProposalError(
                  CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                  '目标失败组状态已变化，无法补记已提交状态',
                  409,
                )
              }
              const allGroups = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)
              const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
              const updatedAttention = this.#repository.updateChangesetAttentionState(input.context, {
                changesetId: changeset.changeset_id,
                nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
                attentionReason: nextAttentionReason,
                updatedAt: now,
              })
              if (!updatedAttention) {
                throw new ClinicalProposalError(
                  CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                  '待签批变更状态已变化，无法更新待处理状态',
                  409,
                )
              }
              this.#commands.recordAuditEventInCurrentTransaction(
                input.context,
                'clinical-changeset.recover-reconciled',
                {
                  changesetId: changeset.changeset_id,
                  groupId: claimOutcome.lockedGroup.group_id,
                  idempotencyKey: claimOutcome.lockedGroup.execution_idempotency_key,
                },
                'success',
                {
                  action: 'E',
                  entityReference: `ClinicalChangeset/${changeset.changeset_id}`,
                  entityRole: 'clinical-changeset-recover',
                },
              )
              const refreshedView = this.#loadChangesetViewOrThrow(
                input.context,
                subject.subjectKind,
                subject.subjectId,
              )
              const refreshedRow = this.#repository.findGroupById(
                input.context,
                changeset.changeset_id,
                claimOutcome.lockedGroup.group_id,
              )!
              return {
                data: {
                  action: 'retry-original-key' as const,
                  outcome: 'reconciled-from-receipt' as const,
                  groupId: claimOutcome.lockedGroup.group_id,
                  changeset: refreshedView,
                  group: this.#toSignGroupOutcome(refreshedRow),
                  supersededByGroupId: null,
                  replacementGroup: null,
                },
                effects: [{
                  kind: 'updated' as const,
                  reference: `ClinicalChangesetGroup/${claimOutcome.lockedGroup.group_id}`,
                  versionId: String(refreshedView.rev),
                }],
              }
            })
            recordMeta({
              outcome: 'reconciled-from-receipt',
              changesetId: changeset.changeset_id,
              groupId: group.group_id,
              groupKind,
              executionBinding: 'internal-command',
            })
            return response
          }

          // 以原幂等键与原冻结载荷重放内部组，并在同一事务提交前栅栏中转为 committed
          const lockedGroup = claimOutcome.lockedGroup
          const practitionerRoleId = input.context.practitionerRoleId!
          const originalIdempotencyKey = lockedGroup.execution_idempotency_key!

          try {
            await this.#testHooks?.onAfterRecoverClaim?.({
              changesetId: changeset.changeset_id,
              groupId: lockedGroup.group_id,
              action: 'retry-original-key',
              runId: retryRunId,
            })
            const frozenPayload = parseGroupPayloadJson(lockedGroup.payload_json)
            const frozenOverride = lockedGroup.clinical_override_json === null
              ? undefined
              : clinicalOverrideInputSchema.parse(JSON.parse(lockedGroup.clinical_override_json))
            const outpatientBaseline = this.#readOutpatientBaselineIfNeeded(input.context, subject)
            const inpatientBaseline = this.#readInpatientBaselineIfNeeded(input.context, subject)
            const allGroupsForLineage = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)
            const draftingAgentActorIds = this.#resolveDraftingAgentActorIds(
              input.context,
              changeset.changeset_id,
              lockedGroup.group_id,
              allGroupsForLineage,
            )

            let execReceipt: Record<string, unknown> = {}
            const execResult = withChangesetTelemetry(
              this.#telemetry,
              {
                stage: 'group_execute',
                changesetId: changeset.changeset_id,
                runId: retryRunId,
                subjectKind: subject.subjectKind,
                groupId: lockedGroup.group_id,
                groupKind,
                executionBinding: 'internal-command',
                workspaceId: input.context.workspaceId,
                epoch: input.context.epoch,
              },
              (groupMeta) => {
                const replayedResult = this.#commands.runInTransaction(
                  () => {
                    const result = this.#executeInternalGroup({
                      context: input.context,
                      subject,
                      outpatientBaseline,
                      inpatientBaseline,
                      plan: {
                        group: lockedGroup,
                        groupKind,
                        payload: frozenPayload,
                      },
                      expectedVersions: claimOutcome.frozenExpectedVersions,
                      idempotencyKey: originalIdempotencyKey,
                      prepared: preparedByGroupId.get(lockedGroup.group_id),
                      clinicalOverride: frozenOverride,
                      draftingAgentActorIds,
                      isPreview: false,
                    })
                    execReceipt = {
                      catalogOperationId: result.catalogOperationId,
                      commandOperation: result.commandOperation,
                      idempotencyKey: originalIdempotencyKey,
                      data: result.data,
                      effects: result.effects,
                    }
                    return result
                  },
                  {
                    beforeCommit: () => {
                      this.#testHooks?.onBeforeGroupCommit?.({
                        changesetId: changeset.changeset_id,
                        groupId: lockedGroup.group_id,
                        groupKind,
                        runId: retryRunId,
                      })
                      const fenced = this.#repository.commitGroupFenced(input.context, {
                        changesetId: changeset.changeset_id,
                        groupId: lockedGroup.group_id,
                        runId: retryRunId,
                        attemptActorId: input.context.actorId,
                        attemptPractitionerRoleId: practitionerRoleId,
                        receiptJson: JSON.stringify(execReceipt),
                        updatedAt: this.#currentTime(input.context),
                      })
                      if (!fenced) {
                        throw new ClinicalProposalError(
                          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST,
                          '重放提交前栅栏校验失败：执行归属或组状态已变更，本组已完整回滚',
                          409,
                          { groupId: lockedGroup.group_id, runId: retryRunId },
                        )
                      }
                    },
                  },
                )
                groupMeta({ outcome: 'committed' })
                return replayedResult
              },
            )

            const response = this.#commands.execute({
              context: input.context,
              dataSchema: recoverClinicalChangesetDataSchema,
              expectedVersions: {},
              idempotencyKey: input.idempotencyKey,
              input: parsed,
              operation: 'clinical-changeset.recover',
            }, () => {
              const now = this.#currentTime(input.context)
              const currentGroups = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)
              const nextAttentionReason = resolveChangesetAttentionReason(currentGroups)
              this.#repository.completeExecutionRun(input.context, {
                changesetId: changeset.changeset_id,
                runId: retryRunId,
                nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
                attentionReason: nextAttentionReason,
                updatedAt: now,
              })
              const refreshedView = this.#loadChangesetViewOrThrow(
                input.context,
                subject.subjectKind,
                subject.subjectId,
              )
              const refreshedRow = this.#repository.findGroupById(
                input.context,
                changeset.changeset_id,
                lockedGroup.group_id,
              )!
              return {
                data: {
                  action: 'retry-original-key' as const,
                  outcome: 'replayed-and-committed' as const,
                  groupId: lockedGroup.group_id,
                  changeset: refreshedView,
                  group: this.#toSignGroupOutcome(refreshedRow),
                  supersededByGroupId: null,
                  replacementGroup: null,
                },
                effects: [...execResult.effects],
                warnings: [...execResult.warnings],
              }
            })
            recordMeta({
              outcome: 'replayed-and-committed',
              changesetId: changeset.changeset_id,
              groupId: lockedGroup.group_id,
              groupKind,
              executionBinding: 'internal-command',
            })
            return response
          } catch (error) {
            const errorSummary = summarizeSignGroupError(error)
            this.#commands.runInTransaction(() => {
              const now = this.#currentTime(input.context)
              this.#repository.failRetryingGroup(input.context, {
                changesetId: changeset.changeset_id,
                groupId: lockedGroup.group_id,
                runId: retryRunId,
                errorJson: JSON.stringify(errorSummary),
                updatedAt: now,
              })
              const currentGroups = this.#repository.listGroupsByChangeset(input.context, changeset.changeset_id)
              const nextAttentionReason = resolveChangesetAttentionReason(currentGroups)
              this.#repository.completeExecutionRun(input.context, {
                changesetId: changeset.changeset_id,
                runId: retryRunId,
                nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
                attentionReason: nextAttentionReason,
                updatedAt: now,
              })
              this.#commands.recordAuditEventInCurrentTransaction(
                input.context,
                'clinical-changeset.recover',
                {
                  changesetId: changeset.changeset_id,
                  groupId: lockedGroup.group_id,
                  action: 'retry-original-key',
                  code: errorSummary.code,
                },
                'failed',
                {
                  action: 'E',
                  entityReference: `ClinicalChangeset/${changeset.changeset_id}`,
                  entityRole: 'clinical-changeset-recover',
                },
              )
            })
            throw error
          }
        }

        // 其余三种恢复动作（return-to-draft / discard / colleague-takeover）在单一原子命令事务内完成
        await this.#testHooks?.onBeforeRecoverClaim?.({
          changesetId: changeset.changeset_id,
          groupId: group.group_id,
          action: parsed.action,
          actorId: input.context.actorId,
        })

        if (parsed.action === 'return-to-draft') {
          if (group.execution_binding !== 'internal-command' || group.attempt_actor_id === null) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '仅内部失败组支持退回草稿',
              409,
            )
          }
          if (group.attempt_actor_id !== input.context.actorId) {
            throw new ClinicalProposalError(
              'ROLE_NOT_ALLOWED',
              '退回草稿仅限原执行医生本人操作，其他同事请使用同事接手（colleague-takeover）',
              403,
              { groupId: group.group_id, attemptActorId: group.attempt_actor_id },
            )
          }

          const response = this.#commands.execute({
            context: input.context,
            dataSchema: recoverClinicalChangesetDataSchema,
            expectedVersions: {},
            idempotencyKey: input.idempotencyKey,
            input: parsed,
            operation: 'clinical-changeset.recover',
          }, () => {
            const now = this.#currentTime(input.context)
            const currentChangeset = this.#repository.findOpenChangesetBySubject(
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
            const currentGroup = this.#repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              parsed.groupId,
            )
            if (currentGroup === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                `待签批组 "${parsed.groupId}" 不存在`,
                404,
              )
            }
            this.#assertGroupNotReconciliationFrozen(currentGroup)
            if (currentChangeset.status === 'executing') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更正在签批执行中，拒绝退回草稿',
                409,
              )
            }
            if (
              currentGroup.status !== 'failed'
              || currentGroup.execution_binding !== 'internal-command'
              || currentGroup.attempt_actor_id !== input.context.actorId
            ) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标组状态或执行归属已变化，无法退回草稿',
                409,
              )
            }
            // 防重复执行：若原幂等键实际已有提交回执，拒绝退回草稿
            if (currentGroup.command_operation !== null && currentGroup.execution_idempotency_key !== null) {
              const existingReceipt = this.#commands.lookupRecoveryReceipt({
                workspaceId: input.context.workspaceId,
                epoch: input.context.epoch,
                actorId: currentGroup.attempt_actor_id,
                operation: currentGroup.command_operation,
                idempotencyKey: currentGroup.execution_idempotency_key,
              })
              if (existingReceipt.found) {
                throw new ClinicalProposalError(
                  CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                  '原幂等键命令回执已存在（实际已提交），不可退回草稿，请使用原键重试以补记已提交状态',
                  409,
                  { groupId: currentGroup.group_id },
                )
              }
            }
            const returned = this.#repository.returnFailedInternalGroupToDraft(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              attemptActorId: input.context.actorId,
              updatedAt: now,
            })
            if (!returned) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标失败组状态已变化，未能退回草稿',
                409,
              )
            }
            const allGroups = this.#repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
            const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
            this.#repository.updateChangesetAttentionState(input.context, {
              changesetId: currentChangeset.changeset_id,
              nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
              attentionReason: nextAttentionReason,
              updatedAt: now,
            })
            const refreshedView = this.#loadChangesetViewOrThrow(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            const refreshedRow = this.#repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              currentGroup.group_id,
            )!
            return {
              data: {
                action: 'return-to-draft' as const,
                outcome: 'returned-to-draft' as const,
                groupId: currentGroup.group_id,
                changeset: refreshedView,
                group: this.#toSignGroupOutcome(refreshedRow),
                supersededByGroupId: null,
                replacementGroup: null,
              },
              effects: [{
                kind: 'updated' as const,
                reference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                versionId: String(refreshedView.rev),
              }],
            }
          })
          recordMeta({
            outcome: 'returned-to-draft',
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            groupKind,
            executionBinding: 'internal-command',
          })
          return response
        }

        if (parsed.action === 'discard') {
          const response = this.#commands.execute({
            context: input.context,
            dataSchema: recoverClinicalChangesetDataSchema,
            expectedVersions: {},
            idempotencyKey: input.idempotencyKey,
            input: parsed,
            operation: 'clinical-changeset.recover',
          }, () => {
            const now = this.#currentTime(input.context)
            const currentChangeset = this.#repository.findOpenChangesetBySubject(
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
            const currentGroup = this.#repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              parsed.groupId,
            )
            if (currentGroup === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                `待签批组 "${parsed.groupId}" 不存在`,
                404,
              )
            }
            this.#assertGroupNotReconciliationFrozen(currentGroup)
            if (currentChangeset.status === 'executing') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更正在签批执行中，拒绝放弃失败组',
                409,
              )
            }
            if (currentGroup.status !== 'failed') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                `目标组 "${currentGroup.group_id}" 当前状态为 "${currentGroup.status}"，不可按失败组放弃`,
                409,
              )
            }
            if (
              currentGroup.execution_binding === 'internal-command'
              && currentGroup.attempt_actor_id !== null
              && currentGroup.command_operation !== null
              && currentGroup.execution_idempotency_key !== null
            ) {
              const existingReceipt = this.#commands.lookupRecoveryReceipt({
                workspaceId: input.context.workspaceId,
                epoch: input.context.epoch,
                actorId: currentGroup.attempt_actor_id,
                operation: currentGroup.command_operation,
                idempotencyKey: currentGroup.execution_idempotency_key,
              })
              if (existingReceipt.found) {
                throw new ClinicalProposalError(
                  CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                  '原幂等键命令回执已存在（实际已提交），不可放弃该失败组，请先补记已提交状态',
                  409,
                  { groupId: currentGroup.group_id },
                )
              }
            }
            const discarded = this.#repository.discardFailedGroup(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              updatedAt: now,
            })
            if (!discarded) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标失败组状态已变化，无法放弃',
                409,
              )
            }
            const allGroups = this.#repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
            const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
            this.#repository.updateChangesetAttentionState(input.context, {
              changesetId: currentChangeset.changeset_id,
              nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
              attentionReason: nextAttentionReason,
              updatedAt: now,
            })
            const refreshedView = this.#loadChangesetViewOrThrow(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            const refreshedRow = this.#repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              currentGroup.group_id,
            )!
            return {
              data: {
                action: 'discard' as const,
                outcome: 'discarded' as const,
                groupId: currentGroup.group_id,
                changeset: refreshedView,
                group: this.#toSignGroupOutcome(refreshedRow),
                supersededByGroupId: null,
                replacementGroup: null,
              },
              effects: [{
                kind: 'updated' as const,
                reference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                versionId: String(refreshedView.rev),
              }],
            }
          })
          recordMeta({
            outcome: 'discarded',
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            groupKind,
            executionBinding: group.execution_binding ?? undefined,
          })
          return response
        }

        // colleague-takeover（A5：同事接手其他医生留下的内部失败组）
        if (group.execution_binding !== 'internal-command' || group.attempt_actor_id === null) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '同事接手仅支持内部失败组',
            409,
          )
        }
        if (group.attempt_actor_id === input.context.actorId) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '原执行医生本人无需同事接手，请使用原键重试或退回草稿',
            409,
          )
        }
        if (
          parsed.expectedAttemptActorId !== undefined
          && parsed.expectedAttemptActorId !== group.attempt_actor_id
        ) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            `期望原执行医生 "${parsed.expectedAttemptActorId}" 与实际执行医生 "${group.attempt_actor_id}" 不一致`,
            409,
          )
        }

        let takeoverOutcome: 'taken-over' | 'takeover-voided-original-committed' = 'taken-over'
        const response = this.#commands.execute({
          context: input.context,
          dataSchema: recoverClinicalChangesetDataSchema,
          expectedVersions: {},
          idempotencyKey: input.idempotencyKey,
          input: parsed,
          operation: 'clinical-changeset.recover',
        }, () => {
          const now = this.#currentTime(input.context)
          const currentChangeset = this.#repository.findOpenChangesetBySubject(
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
          const currentGroup = this.#repository.findGroupById(
            input.context,
            currentChangeset.changeset_id,
            parsed.groupId,
          )
          if (currentGroup === undefined) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
              `待签批组 "${parsed.groupId}" 不存在`,
              404,
            )
          }
          this.#assertGroupNotReconciliationFrozen(currentGroup)
          if (currentChangeset.status === 'executing') {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
              '待签批变更正在签批执行中，拒绝同事接手',
              409,
            )
          }
          if (
            currentGroup.status !== 'failed'
            || currentGroup.execution_binding !== 'internal-command'
            || currentGroup.attempt_actor_id === null
            || currentGroup.attempt_actor_id === input.context.actorId
          ) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '原失败组状态或执行归属已发生变化，同事接手未生效',
              409,
              { groupId: currentGroup.group_id, currentStatus: currentGroup.status },
            )
          }
          if (
            parsed.expectedAttemptActorId !== undefined
            && parsed.expectedAttemptActorId !== currentGroup.attempt_actor_id
          ) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              `期望原执行医生 "${parsed.expectedAttemptActorId}" 与实际执行医生 "${currentGroup.attempt_actor_id}" 不一致`,
              409,
            )
          }

          // 若原医生事务实际已提交（存在已完成的 command_receipt），接手自动作废并补记原组为 committed
          const originalReceipt = currentGroup.command_operation !== null && currentGroup.execution_idempotency_key !== null
            ? this.#commands.lookupRecoveryReceipt({
                workspaceId: input.context.workspaceId,
                epoch: input.context.epoch,
                actorId: currentGroup.attempt_actor_id,
                operation: currentGroup.command_operation,
                idempotencyKey: currentGroup.execution_idempotency_key,
              })
            : { found: false as const }

          if (originalReceipt.found) {
            takeoverOutcome = 'takeover-voided-original-committed'
            const receiptPayload = this.#buildRecoveredReceiptPayload(currentGroup, originalReceipt.receipt)
            const reconciled = this.#repository.reconcileFailedGroupFromReceipt(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              attemptActorId: currentGroup.attempt_actor_id,
              receiptJson: JSON.stringify(receiptPayload),
              updatedAt: now,
            })
            if (!reconciled) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '原失败组状态已变化，无法补记已提交状态',
                409,
              )
            }
            const allGroups = this.#repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
            const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
            this.#repository.updateChangesetAttentionState(input.context, {
              changesetId: currentChangeset.changeset_id,
              nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
              attentionReason: nextAttentionReason,
              updatedAt: now,
            })
            this.#commands.recordAuditEventInCurrentTransaction(
              input.context,
              'clinical-changeset.takeover-voided',
              {
                changesetId: currentChangeset.changeset_id,
                groupId: currentGroup.group_id,
                originalAttemptActorId: currentGroup.attempt_actor_id,
                takeoverActorId: input.context.actorId,
              },
              'success',
              {
                action: 'E',
                entityReference: `ClinicalChangeset/${currentChangeset.changeset_id}`,
                entityRole: 'clinical-changeset-recover',
              },
            )
            const refreshedView = this.#loadChangesetViewOrThrow(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            const refreshedRow = this.#repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              currentGroup.group_id,
            )!
            return {
              data: {
                action: 'colleague-takeover' as const,
                outcome: 'takeover-voided-original-committed' as const,
                groupId: currentGroup.group_id,
                changeset: refreshedView,
                group: this.#toSignGroupOutcome(refreshedRow),
                supersededByGroupId: null,
                replacementGroup: null,
              },
              effects: [{
                kind: 'updated' as const,
                reference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                versionId: String(refreshedView.rev),
              }],
            }
          }

          // 同一事务内先条件置 skipped + superseded_by_group_id（自引用外键延迟到提交时校验），再插入承接草稿组
          const replacementGroupId = uuidv7()
          const skipped = this.#repository.skipFailedInternalGroupForTakeover(input.context, {
            changesetId: currentChangeset.changeset_id,
            groupId: currentGroup.group_id,
            attemptActorId: currentGroup.attempt_actor_id,
            supersededByGroupId: replacementGroupId,
            updatedAt: now,
          })
          if (!skipped) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '原失败组状态或执行归属已发生变化，同事接手未生效',
              409,
              { groupId: currentGroup.group_id },
            )
          }
          const createdSeq = this.#repository.nextGroupCreatedSeq(input.context, currentChangeset.changeset_id)
          this.#repository.insertDraftGroup(input.context, {
            returnSource: currentGroup.return_source,
            changesetId: currentChangeset.changeset_id,
            groupId: replacementGroupId,
            groupKind: currentGroup.group_kind,
            investigationKind: currentGroup.investigation_kind,
            orderAction: currentGroup.order_action,
            stepNo: currentGroup.step_no,
            createdSeq,
            payloadJson: currentGroup.payload_json,
            lockedFieldPathsJson: currentGroup.locked_field_paths_json,
            agentDraftJson: currentGroup.agent_draft_json,
            now,
          })
          const allGroups = this.#repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
          const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
          this.#repository.updateChangesetAttentionState(input.context, {
            changesetId: currentChangeset.changeset_id,
            nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
            attentionReason: nextAttentionReason,
            updatedAt: now,
          })
          this.#commands.recordAuditEventInCurrentTransaction(
            input.context,
            'clinical-changeset.colleague-takeover',
            {
              changesetId: currentChangeset.changeset_id,
              originalGroupId: currentGroup.group_id,
              originalAttemptActorId: currentGroup.attempt_actor_id,
              replacementGroupId,
              takeoverActorId: input.context.actorId,
            },
            'success',
            {
              action: 'E',
              entityReference: `ClinicalChangeset/${currentChangeset.changeset_id}`,
              entityRole: 'clinical-changeset-recover',
              details: [
                { type: 'originalGroupId', value: currentGroup.group_id },
                { type: 'replacementGroupId', value: replacementGroupId },
                { type: 'originalAttemptActorId', value: currentGroup.attempt_actor_id },
                { type: 'takeoverActorId', value: input.context.actorId },
              ],
            },
          )
          const refreshedView = this.#loadChangesetViewOrThrow(
            input.context,
            subject.subjectKind,
            subject.subjectId,
          )
          const refreshedRow = this.#repository.findGroupById(
            input.context,
            currentChangeset.changeset_id,
            currentGroup.group_id,
          )!
          const replacementGroup = refreshedView.groups.find(g => g.groupId === replacementGroupId)!
          return {
            data: {
              action: 'colleague-takeover' as const,
              outcome: 'taken-over' as const,
              groupId: currentGroup.group_id,
              changeset: refreshedView,
              group: this.#toSignGroupOutcome(refreshedRow),
              supersededByGroupId: replacementGroupId,
              replacementGroup,
            },
            effects: [
              {
                kind: 'updated' as const,
                reference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                versionId: String(refreshedView.rev),
              },
              {
                kind: 'created' as const,
                reference: `ClinicalChangesetGroup/${replacementGroupId}`,
                versionId: String(refreshedView.rev),
              },
            ],
          }
        })
        recordMeta({
          outcome: takeoverOutcome,
          changesetId: changeset.changeset_id,
          groupId: group.group_id,
          groupKind,
          executionBinding: 'internal-command',
        })
        return response
      },
    )
  }

  // ── Operation 9: clinical-changeset.directive.acknowledge ─────────────

  acknowledgeDirective(input: {
    readonly context: ActorContext
    readonly body: AcknowledgeClinicalDirectiveInput
    readonly idempotencyKey: string
  }): AcknowledgeClinicalDirectiveResponse {
    const parsed = acknowledgeClinicalDirectiveInputSchema.parse(input.body)
    const assertOutpatientHumanDoctor = () => {
      if (resolveActorKind(input.context) !== 'human') {
        throw new ClinicalProposalError(
          'OPERATION_IDENTITY_NOT_ALLOWED',
          '结构化指令确认已录入属于医生本人高危声明，仅允许人类门诊医生执行',
          403,
        )
      }
      if (
        input.context.roleCode !== 'outpatient-doctor'
        || input.context.practitionerRoleId === undefined
        || input.context.practitionerRoleId.trim().length === 0
      ) {
        throw new ClinicalProposalError(
          'ROLE_NOT_ALLOWED',
          '仅门诊医生可确认结构化临床指令已录入医院系统',
          403,
        )
      }
    }

    return this.#commands.execute({
      authorize: () => {
        assertOutpatientHumanDoctor()
        this.#resolveAndAuthorizeSubject(input.context, 'outpatient', parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: acknowledgeClinicalDirectiveDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.directive.acknowledge',
    }, () => {
      const now = this.#currentTime(input.context)
      const changeset = this.#repository.findOpenChangesetBySubject(
        input.context,
        'outpatient',
        parsed.subjectId,
      )
      if (changeset === undefined) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
          '当前门诊病例不存在未关闭的待签批变更',
          404,
        )
      }
      const directiveRow = this.#repository.findDirectiveReceiptById(input.context, parsed.directiveId)
      if (directiveRow === undefined || directiveRow.changeset_id !== changeset.changeset_id) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
          `结构化指令回执 "${parsed.directiveId}" 不存在或不属于当前门诊病例`,
          404,
          { directiveId: parsed.directiveId },
        )
      }
      const currentStatus = directiveRow.copy_acknowledged_at === null
        ? 'pending-copy-acknowledgement'
        : 'acknowledged'
      if (parsed.expectedStatus !== currentStatus || currentStatus !== 'pending-copy-acknowledgement') {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
          `结构化指令回执 "${parsed.directiveId}" 当前状态为 "${currentStatus}"，与期望状态 "${parsed.expectedStatus}" 不一致或已确认录入`,
          409,
          {
            directiveId: parsed.directiveId,
            currentStatus,
            expectedStatus: parsed.expectedStatus,
          },
        )
      }

      const acknowledged = this.#repository.acknowledgeDirectiveReceipt(input.context, {
        directiveId: directiveRow.directive_id,
        acknowledgedByActorId: input.context.actorId,
        acknowledgedAt: now,
      })
      if (!acknowledged) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
          `结构化指令回执 "${parsed.directiveId}" 状态已变更，无法重复确认录入`,
          409,
          { directiveId: parsed.directiveId },
        )
      }

      this.#commands.recordAuditEventInCurrentTransaction(
        input.context,
        'clinical-changeset.directive-acknowledged',
        {
          changesetId: changeset.changeset_id,
          groupId: directiveRow.group_id,
          directiveId: directiveRow.directive_id,
          directiveKind: directiveRow.directive_kind,
          acknowledgedByActorId: input.context.actorId,
          acknowledgedByPractitionerRoleId: input.context.practitionerRoleId ?? null,
          acknowledgedAt: now,
        },
        'success',
        {
          action: 'E',
          entityReference: `ClinicalDirectiveReceipt/${directiveRow.directive_id}`,
          entityRole: 'clinical-directive-receipt',
        },
      )

      const refreshedDirectiveRow = this.#repository.findDirectiveReceiptById(
        input.context,
        directiveRow.directive_id,
      )!
      const groupRow = this.#repository.findGroupById(
        input.context,
        changeset.changeset_id,
        directiveRow.group_id,
      )
      const directiveView = this.#toDirectiveReceiptView(
        refreshedDirectiveRow,
        groupRow?.investigation_kind ?? null,
      )
      const refreshedView = this.#loadChangesetViewOrThrow(
        input.context,
        'outpatient',
        parsed.subjectId,
      )
      return {
        data: {
          directive: directiveView,
          changeset: refreshedView,
        },
        effects: [{
          kind: 'updated' as const,
          reference: `ClinicalDirectiveReceipt/${directiveRow.directive_id}`,
          versionId: '2',
        }],
      }
    })
  }

  // ── Internal Sign / Preview / Recover Orchestration Helpers ────────────────

  #assertGroupNotReconciliationFrozen(group: ClinicalChangesetGroupRow): void {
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

  #assertNonInternalStaticSafetyClear(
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
      cds: this.#optional.cds,
      subject: {
        subjectKind: subject.subjectKind,
        subjectId: subject.subjectId,
        patientId: subject.patientId,
        asOf: this.#currentTime(context),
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

  #assertExpectedVersionsCurrent(
    context: ActorContext,
    subject: ResolvedSubject,
    expectedVersions: Readonly<Record<string, string>>,
  ): void {
    this.#assertFrozenExpectedVersionsUnchanged(context, expectedVersions)
    if (subject.subjectKind === 'outpatient' && this.#optional.outpatientExecutor !== undefined) {
      const currentBaseline = this.#optional.outpatientExecutor.readOutpatientSignBaseline(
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

  #assertFrozenExpectedVersionsUnchanged(
    context: ActorContext,
    frozenExpectedVersions: Readonly<Record<string, string>>,
  ): void {
    for (const [reference, expectedVersion] of Object.entries(frozenExpectedVersions)) {
      const parsedRef = parseResourceReference(reference)
      if (parsedRef === undefined) continue
      const resource = this.#tryReadFhirResource(context, parsedRef.resourceType, parsedRef.id)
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

  #toSignGroupOutcome(row: ClinicalChangesetGroupRow): ChangesetSignGroupOutcome {
    const parsedReceipt = row.receipt_json === null
      ? null
      : z.record(z.string(), z.unknown()).parse(JSON.parse(row.receipt_json))
    const parsedError = row.error_json === null
      ? null
      : changesetSignGroupErrorSchema.parse(JSON.parse(row.error_json))
    const directiveRow = row.execution_binding === 'structured-directive'
      ? this.#repository.findDirectiveReceiptByGroup(
          { workspaceId: row.workspace_id, epoch: row.epoch },
          row.changeset_id,
          row.group_id,
        )
      : undefined
    const directiveReceipt = directiveRow === undefined
      ? null
      : this.#toDirectiveReceiptView(directiveRow, row.investigation_kind)
    return {
      groupId: row.group_id,
      groupKind: row.group_kind,
      investigationKind: row.investigation_kind,
      orderAction: row.order_action,
      stepNo: row.step_no,
      status: row.status,
      executionBinding: row.execution_binding,
      catalogOperationId: row.catalog_operation_id,
      commandOperation: row.command_operation,
      executionIdempotencyKey: row.execution_idempotency_key,
      frozenPayloadSha256: row.frozen_payload_sha256,
      leaseVersion: row.lease_version,
      reconciliationState: row.reconciliation_state,
      directiveReceipt,
      receipt: parsedReceipt,
      error: parsedError,
    }
  }

  #buildRecoveredReceiptPayload(
    group: ClinicalChangesetGroupRow,
    recovered: RecoveredCommandReceipt,
  ): Record<string, unknown> {
    return {
      catalogOperationId: group.catalog_operation_id,
      commandOperation: group.command_operation ?? recovered.operation,
      idempotencyKey: group.execution_idempotency_key ?? recovered.idempotencyKey,
      recoveredFromCommandReceipt: true,
      recoveredAt: recovered.updatedAt,
      response: recovered.response,
    }
  }

  #assertSigningDoctorActor(context: ActorContext): void {
    this.#assertClinicianActor(context)
    if (context.practitionerRoleId === undefined || context.practitionerRoleId.trim().length === 0) {
      throw new ClinicalProposalError(
        'ROLE_NOT_ALLOWED',
        '签批与签批前预演需要有效的执业岗位绑定',
        403,
      )
    }
  }

  async #serializeWorkspacePreview<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#previewQueues.get(workspaceId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(work)
    const cleanup = run
      .then(() => undefined, () => undefined)
      .finally(() => {
        if (this.#previewQueues.get(workspaceId) === cleanup) {
          this.#previewQueues.delete(workspaceId)
        }
      })
    this.#previewQueues.set(workspaceId, cleanup)
    return run
  }

  #assertGroupAllowed(group: ClinicalChangesetGroupRow): void {
    if (group.investigation_kind === 'pathology') {
      assertDemoProfileCapabilityAllowed(this.#demoProfile, 'pathology-consultation', 'changeset:pathology')
    }
  }

  #loadAndValidateSelectedGroupsForSign(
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
    const changeset = this.#repository.findOpenChangesetBySubject(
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
    const allGroups = this.#repository.listGroupsByChangeset(context, changeset.changeset_id)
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
      this.#assertGroupAllowed(group)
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
      if (group.return_source) this.#repository.requireReturnSource(context, changeset.changeset_id, group.return_source)
      this.#assertCurrentReports(context, subject.subjectId, group)
      selectedGroups.push(group)
    }
    return { changeset, allGroups, selectedGroups }
  }

  #readOutpatientBaselineIfNeeded(
    context: ActorContext,
    subject: ResolvedSubject,
  ): OutpatientChangesetSignBaseline | undefined {
    if (subject.subjectKind !== 'outpatient') return undefined
    const executor = this.#optional.outpatientExecutor
    if (executor === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
        '门诊签批执行器尚未装配',
        422,
      )
    }
    return executor.readOutpatientSignBaseline(context, subject.subjectId)
  }

  #readInpatientBaselineIfNeeded(
    context: ActorContext,
    subject: ResolvedSubject,
  ): InpatientChangesetSignBaseline | undefined {
    if (subject.subjectKind !== 'inpatient') return undefined
    const executor = this.#optional.inpatientExecutor
    if (executor === undefined) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
        '住院签批执行器尚未装配',
        422,
      )
    }
    return executor.readInpatientSignBaseline(context, subject.subjectId)
  }

  async #buildSignExecutionPlans(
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
    const hasOutpatientModule = this.#optional.outpatientExecutor !== undefined
    const hasInpatientModule = this.#optional.inpatientExecutor !== undefined
    const hasDiagnosticsModule = this.#optional.diagnosticsExecutor !== undefined
    const hasPharmacyModule = this.#optional.pharmacyExecutor !== undefined
    const externalPort = this.#optional.resolveExternalClinicalWrite?.()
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

  #assertOutpatientSignPrerequisites(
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

  #resolveInitialExpectedVersions(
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

  async #prepareAsyncGroupContexts(
    context: ActorContext,
    subject: ResolvedSubject,
    orderedPlans: ReadonlyArray<{
      readonly group: ClinicalChangesetGroupRow
      readonly groupKind: EnabledChangesetGroupKind
      readonly executionBinding?: 'internal-command' | 'external-write-port' | 'structured-directive' | undefined
    }>,
  ): Promise<Map<string, DiagnosticsPreparedBatchContext>> {
    const prepared = new Map<string, DiagnosticsPreparedBatchContext>()
    const diagnosticsExecutor = this.#optional.diagnosticsExecutor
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

  #executeInternalGroup(input: InternalGroupInput & {
    readonly review?: ((key: string) => readonly CommandEffect[]) | undefined
  }) {
    const effects = input.review?.(`${input.idempotencyKey}:review`)
    const result = this.#executeGroup(input)
    return effects ? { ...result, effects: [...effects, ...result.effects] } : result
  }

  #executeGroup(input: InternalGroupInput): {
    readonly catalogOperationId: string
    readonly commandOperation: string
    readonly data: Record<string, unknown>
    readonly effects: readonly CommandEffect[]
    readonly warnings: readonly string[]
    readonly updatedVersions: Readonly<Record<string, string>>
  } {
    const { groupKind, payload, group } = input.plan
    this.#assertCurrentReports(input.context, input.subject.subjectId, group)
    if (!input.isPreview) {
      this.#assertExpectedVersionsCurrent(input.context, input.subject, input.expectedVersions)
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
        this.#testHooks?.onBeforeInpatientGroupExecute?.({
          changesetId: group.changeset_id,
          groupId: group.group_id,
          groupKind,
          orderAction: group.order_action,
          idempotencyKey: input.idempotencyKey,
        })
      }
      if (groupKind === 'inpatient-order') {
        if (group.order_action === 'issue') {
          const executor = this.#optional.pharmacyExecutor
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
          const executor = this.#optional.pharmacyExecutor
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
          const executor = this.#optional.diagnosticsExecutor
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
        const executor = this.#optional.inpatientExecutor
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
      const executor = this.#optional.outpatientExecutor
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
        onBeforeStep: input.isPreview ? undefined : this.#testHooks?.onBeforeClinicalNoteStep,
      })
    }

    if (groupKind === 'diagnosis-set') {
      const executor = this.#optional.outpatientExecutor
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
      const executor = this.#optional.diagnosticsExecutor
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
        onBeforeItemIssue: input.isPreview ? undefined : this.#testHooks?.onBeforeInvestigationItem,
      })
    }

    if (groupKind === 'prescription-sheet') {
      const executor = this.#optional.pharmacyExecutor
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
      const executor = this.#optional.pharmacyExecutor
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

  #resolveDraftingAgentActorIds(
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

    const auditIds = this.#auditQuery.listAuditIdsByOperation(context, 'clinical-changeset.draft-adopted')
    const agentActorIds = new Set<string>()
    const expectedRef = `ClinicalChangeset/${changesetId}`

    for (const auditId of auditIds) {
      const resource = this.#tryReadFhirResource(context, 'AuditEvent', auditId)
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

  #buildDirectiveStructuredSummary(input: {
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
    const catalog = this.#optional.catalog
    const { workspaceId, epoch } = input.context
    const hospital = this.#optional.hospitalCatalog
    const pack = hospital?.getEpochBoundPack(workspaceId, epoch) ?? hospital?.getActivePack(workspaceId)
    const items = rawItems.map(item => {
      if (input.directiveKind === 'prescription-sheet' && typeof item.catalogItemId === 'string') {
        const local = catalog?.findOutpatientMedicationItem(workspaceId, epoch, item.catalogItemId)
        const product = local === undefined ? this.#optional.referenceData?.medicationById(input.context, item.catalogItemId) : undefined
        return { ...item, display: local?.name_zh ?? product?.genericName ?? pack?.standardMedications.find(medication => medication.id === item.catalogItemId)?.name ?? item.catalogItemId,
          ...(product === undefined ? {} : { strength: product.strength, packageDescription: product.packageDescription, manufacturer: product.manufacturer }),
        }
      }
      if (input.investigationKind === 'laboratory' && typeof item.catalogItemId === 'string') {
        const local = catalog?.findOutpatientCatalogItemById(workspaceId, epoch, item.catalogItemId)
          ?? catalog?.findDoctorOrderableLaboratoryService(workspaceId, epoch, item.catalogItemId)
        const concept = local === undefined ? this.#optional.referenceData?.laboratoryById(input.context, item.catalogItemId) : undefined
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
        const evidence = this.#optional.resolveExternalEvidence?.()?.queryPatientEvidence({ context: { workspaceId, epoch }, subject: { kind: 'outpatient', id: input.caseId, patientId: input.patientId }, scope: 'visible-history-only' })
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

  #freezeReturnConflict(submitted: { externalReceiptId: string; receipt: Record<string, unknown> }) {
    return {
      kind: 'ambiguous' as const,
      receipt: submitted.receipt,
      error: { code: 'CHANGESET_GROUP_MISMATCH', reason: 'stale-return-source', httpStatus: 409,
        message: `医院已受理，重签来源已变化，请核对回执 ${submitted.externalReceiptId}，勿重复提交` },
    }
  }

  async #executeExternalWritePortAttempt(input: {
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
    if (input.returnSource && !this.#repository.findPendingReturnSource(input.context, input.changesetId, input.returnSource)) {
      return {
        kind: 'failed',
        error: {
          code: 'CHANGESET_GROUP_MISMATCH', message: '重签来源已失效，未发送外部申请',
          reason: 'stale-return-source', httpStatus: 409,
        },
      }
    }
    const externalPort = this.#optional.resolveExternalClinicalWrite?.()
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

function projectExternalDownstreamStatus(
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
