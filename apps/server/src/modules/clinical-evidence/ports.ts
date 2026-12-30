import type { VisitFacts, VisitFactSource, VisitFactWrite } from '@clinmesh/contracts/visit-facts'
import type { SubjectPackBinding, SubjectPackKey, SubjectPackWriteInput, PatientPackEnrollment } from '@clinmesh/contracts/patient-pack-binding'
import type { packBindingPlanInventorySchema, packBindingPlanSnapshotSchema } from '@clinmesh/contracts/patient-pack-binding'
import type { ClinicalReportedFact, ClinicalReportedFactInput, ClinicalReportedFactReference, PatientClinicalFactVerificationInput } from '@clinmesh/contracts/clinical-reported-fact'
import type { DiseasePackTriggerCandidate } from '@clinmesh/contracts/disease-pack-declarations'
import type {
  ClinicalFactCategory,
  ClinicalFactLedger,
  ClinicalFactSubjectKind,
  PatientClinicalFactSubjectKind,
  RecordClinicalFactVerificationBody,
} from '@clinmesh/contracts/clinical-fact-ledger'
import type {
  IngestExternalReportInput,
  IngestExternalReportResponse,
  ListClinicalFindingLinksQuery,
  ListClinicalFindingLinksResponse,
  ExternalReportReceipt,
  ListExternalReportReceiptsQuery,
  ListExternalReportReceiptsResponse,
  RecordClinicalFindingLinkBody,
  RecordClinicalFindingLinkResponse,
  RevokeClinicalFindingLinkBody,
  RevokeClinicalFindingLinkResponse,
} from '@clinmesh/contracts/external-reports'
import type { DiseasePackComparisonResult } from '@clinmesh/contracts/disease-pack-operators'
import type { BedsideQuestionnaireValueInput, ClinicalScoreBundle } from '@clinmesh/contracts/clinical-scores'
import type { ConceptVocabulary } from '@clinmesh/contracts/concept-vocabulary'
import type {
  DeduplicatedQuestionnaireItem,
  DiseasePackDeclaration,
  DiseasePackDegradationState,
  DiseasePackRuntimeEntry,
  EffectiveDiseasePack,
  OperatorParamValue,
  PlatformOperatorResult,
  diseasePackCatalogQuerySchema,
  diseasePackToggleBodySchema,
  diseasePackToolAuthorizeBodySchema,
} from '@clinmesh/contracts/disease-pack'
import type {
  adminDiseasePackExamRunInputSchema,
} from '@clinmesh/contracts/disease-pack-exam'
import type { PackSourceSummary } from '@clinmesh/contracts/guideline-topics'
import type {
  confirmIdentityQuarantineMergeBodySchema,
  ingestLocalSourceBatchRequestSchema,
  listIdentityQuarantineQuerySchema,
} from '@clinmesh/contracts/local-source-ingestion'
import type { MedicationSafetyRule } from '@clinmesh/contracts/medication-safety'
import type {
  DiagnosticReportFeedEnvelope,
  ExternalEvidenceQueryInputContract,
  ExternalEvidenceQueryResultStrict,
  ExternalEvidenceQueryScope,
  ExternalEvidenceSourcePort,
  ExternalIngestedObservationRecordContract,
  ExternalVisibleHistoryReaderContract,
  ExternalVisibleHistoryRecordContract,
} from '@clinmesh/contracts/narrow-ports'
import type { FhirObservationLike } from '@clinmesh/core/clinical-fact-ledger'
import type { z } from 'zod'
import {
  EXTERNAL_EVIDENCE_SOURCE_PORT,
  createInTransactionHookToken,
  createPortToken,
  type ActorContext,
  type CommandEffect,
  type InboundMessageHandler,
  type ClinMeshDatabase,
  type CommandExecutor,
  type FhirRepository,
  type RepositoryContext,
} from '../../kernel/index.ts'
import type { AccessJudgmentPort } from '../identity/ports.ts'
import {
  createRequestScopedPassageVerifier,
  type RequestGuidelineReadCache,
} from './application/guideline-anchor-verifier.ts'
import {
  ClinicalFactLedgerError,
  ClinicalFindingLinkError,
  DiseasePackRuntimeError,
  ExternalReportIdempotencyConflictError,
  ExternalReportIngestionError,
  ExternalReportPatientUnmatchedError,
  KnowledgePipelineError,
  KnowledgeSemanticError,
  LocalSourceIngestionError,
  type ExternalReportIdempotencyConflictDetails,
  type ExternalReportPatientUnmatchedDetails,
} from './domain/errors.ts'
import {
  expectedSystemActorIdForReportCategory,
  expectedSystemRoleForReportCategory,
} from './domain/external-report-rules.ts'

export type { GuidelineAnchorFingerprintIndex } from './application/guideline-anchor-fingerprints.ts'

export {
  ClinicalFactLedgerError,
  ClinicalFindingLinkError,
  DiseasePackRuntimeError,
  ExternalReportIdempotencyConflictError,
  ExternalReportIngestionError,
  ExternalReportPatientUnmatchedError,
  KnowledgePipelineError,
  KnowledgeSemanticError,
  LocalSourceIngestionError,
  createRequestScopedPassageVerifier,
  expectedSystemActorIdForReportCategory,
  expectedSystemRoleForReportCategory,
  type ExternalReportIdempotencyConflictDetails,
  type ExternalReportPatientUnmatchedDetails,
  type RequestGuidelineReadCache,
}

// ── Subject & Host Structural Contracts ─────────────────────────────────────

export interface ClinicalEvidenceInpatientOrderFact {
  readonly id: string
  readonly kind: string
  readonly catalogItemId: string
  readonly display: string
  readonly signedAt: string
  readonly state: string
  readonly stoppedAt?: string | null | undefined
}

export interface ClinicalEvidenceInpatientHost {
  readonly commands: CommandExecutor
  readonly orders: {
    assertAdmitted(context: ActorContext, admissionId: string): unknown
    facts(context: ActorContext, admissionId: string): {
      readonly orders: readonly ClinicalEvidenceInpatientOrderFact[]
    }
  }
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertReadRole(context: ActorContext, roles: readonly string[]): void
  assertNotArchived(context: ActorContext, admissionId: string): void
  admissionBinding(
    context: ActorContext,
    admissionId: string,
    options?: { readonly allowCompletedContext?: boolean | undefined },
  ): {
    readonly id: string
    readonly patientId: string
    readonly status: string
    readonly versionId?: string | undefined
  }
  readAdmissionBinding(context: ActorContext, admissionId: string): {
    readonly id: string
    readonly patientId: string
    readonly status: string
    readonly versionId?: string | undefined
  }
  virtualTime(context: ActorContext): string
}

export interface ClinicalEvidenceOutpatientContext {
  isActiveResponsibleCase?(context: ActorContext, caseId: string): boolean
  assertRole(context: ActorContext, roles: readonly string[]): void
  requireDoctorCase(context: ActorContext, caseId: string): void
  assertCaseResponsibility(context: ActorContext, caseId: string): void
  assertCaseReadable?(context: ActorContext, caseId: string): void
  patientAllergyCodes(context: ActorContext, patientId: string): Set<string>
  virtualTime(context: ActorContext): string
}

export type DsapInpatientOrderFact = ClinicalEvidenceInpatientOrderFact
export type DsapInpatientHost = ClinicalEvidenceInpatientHost
export type DsapOutpatientContext = ClinicalEvidenceOutpatientContext

// ── Consumer-Defined Subject Resolver Ports (implemented by outpatient / inpatient) ─

export interface ClinicalReportedFactsPort {
  recordPatientVerification(input: { context: ActorContext; body: PatientClinicalFactVerificationInput; idempotencyKey: string }): import('@clinmesh/contracts/clinical-fact-ledger').ClinicalFactVerificationResponse
  registerInCurrentTransaction(context: ActorContext, input: ClinicalReportedFactInput): ClinicalReportedFact
  verifyInCurrentTransaction(context: ActorContext, subject: { kind: ClinicalFactSubjectKind; id: string; patientId: string }, references: readonly ClinicalReportedFactReference[]): void
}

export interface PackBindingPlanImpactPort {
  listCompletePlans(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    query: { readonly patientId: string; readonly packId: string },
  ): z.infer<typeof packBindingPlanInventorySchema>
  assertPlanWrite(context: ActorContext, plan: z.infer<typeof packBindingPlanSnapshotSchema>): void
}

export const PACK_BINDING_PLAN_IMPACT_PORT = createPortToken<PackBindingPlanImpactPort>(
  'clinical-evidence.pack-binding-plan-impact',
  { owner: 'clinical-evidence', description: 'Complete unfiltered patient/pack plan inventory and owning-module responsibility check; absent port means unavailable, never verified empty' },
)

export interface LongitudinalEvidenceSubjectResolverPort {
  resolveSubject(context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>, kind: 'care-plan' | 'diagnostic-closure', id: string): { patientId: string } | undefined
}

export const LONGITUDINAL_EVIDENCE_SUBJECT_RESOLVER_PORT = createPortToken<LongitudinalEvidenceSubjectResolverPort>(
  'clinical-evidence.longitudinal-subject-resolver', { owner: 'clinical-evidence', description: 'Owning module resolves plan and closure patient binding; absent bindings are rejected' },
)
export const CLINICAL_REPORTED_FACTS_PORT = createPortToken<ClinicalReportedFactsPort>(
  'clinical-evidence.reported-facts', { owner: 'clinical-evidence', description: 'Trusted in-process registration and clinician verification in the caller command transaction' },
)

export interface VisitFactScope {
  readonly patientId: string
  readonly visitId: string
}

type SourceLocator<T> = T extends VisitFactSource ? Omit<T, 'quote'> : never

export class InvalidVisitFactSource extends Error {
  readonly code = 'INVALID_VISIT_FACT_SOURCE' as const
  constructor(message = '就诊事实出处不符', options?: ErrorOptions) {
    super(message.trim().length > 0 ? message : '就诊事实出处不符', options)
    this.name = 'InvalidVisitFactSource'
  }
}

export interface VisitFactsPort {
  pendingClues(actor: Pick<ActorContext, 'workspaceId' | 'epoch'>, scope: VisitFactScope, clues: VisitFacts['clues']): VisitFacts['clues']
  read(actor: Pick<ActorContext, 'workspaceId' | 'epoch'>, scope: VisitFactScope, version?: number): VisitFacts | undefined
  writeInCurrentTransaction(actor: ActorContext, scope: VisitFactScope, input: VisitFactWrite,
    resolveSource: (source: SourceLocator<VisitFactSource>) => string | undefined): VisitFacts
}

export const VISIT_FACTS_PORT = createPortToken<VisitFactsPort>(
  'clinical-evidence.visit-facts', { owner: 'clinical-evidence', description: '按就诊版本读取，在调用方命令事务中核对出处并写入' },
)

export interface OutpatientSubjectResolution {
  readonly triage?: { id: string; version: number; chiefComplaint: string } | undefined
  readonly registrationId?: string | undefined
  readonly visitTypeId?: string | undefined
  readonly writable?: boolean
  readonly departmentId?: string | undefined
  readonly caseId: string
  readonly encounterId: string
  readonly patientId: string
  readonly arrivedAt?: string | undefined
  readonly revisitSourceCaseId?: string | undefined
}

export interface OutpatientSubjectResolverPort {
  readPatientTurn?(actor: ActorContext, visit: OutpatientSubjectResolution, sessionId: string, turn: number): string | undefined
  listOpenVisits?(scope: DiseasePackDeclarationContext, patientId?: string): PackVisit[]
  resolveOutpatientSubject(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): OutpatientSubjectResolution | undefined
  listPatientOutpatientEncounters(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{ readonly case_id: string; readonly encounter_id: string }>
}

export interface InpatientSubjectResolution {
  readonly writable?: boolean
  readonly wardId?: string | undefined
  readonly departmentId?: string | undefined
  readonly admissionId: string
  readonly patientId: string
  readonly sourceCaseId?: string | undefined
}

export interface InpatientSubjectResolverPort {
  listOpenVisits?(scope: DiseasePackDeclarationContext, patientId?: string): PackVisit[]
  resolveInpatientSubject(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientSubjectResolution | undefined
  listPatientInpatientDischarges(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{ readonly admission_id: string; readonly event_id: string }>
  listPatientInpatientVitalRevisions?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{ readonly admission_id: string; readonly observation_id: string; readonly revision: number }>
  listPlannedInpatientSurgeries?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{ readonly planned_procedure_json: string; readonly request_id: string; readonly requested_at: string }>
  listEffectiveInpatientDischarges?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
    asOf: string,
  ): ReadonlyArray<{ readonly event_id: string; readonly virtual_time: string }>
}

export interface ClinicalEvidenceDiagnosticsReadPort {
  listPatientEcgExaminationReports?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>, patientId: string,
  ): ReadonlyArray<{ readonly diagnosticReportId: string; readonly contentJson: string }>
  listPatientLaboratoryRequests(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly authored_at: string
    readonly diagnostic_report_id: string | null
    readonly request_id: string
    readonly service_request_id: string
  }>
  listPatientLaboratoryReportRevisions(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly diagnostic_report_id: string
    readonly request_id: string
    readonly revision_of_diagnostic_report_id: string
  }>
  listClosedLabServiceRequestIds(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
    asOf: string,
  ): readonly string[]
  listActiveLaboratoryPanelSnapshots(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly authored_at: string
    readonly request_kind: string
    readonly service_request_id: string
    readonly service_snapshot_json: string
  }>
  listPatientRequestCaseIds?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): readonly string[]
}

export interface ClinicalEvidenceCdsReadPort {
  listPromptPackVersions?(context: RepositoryContext, kind: 'outpatient' | 'inpatient', id: string, packId: string): readonly { version: string; asOf: string }[]
  listClinicalRiskAssessmentsByCaseIds(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseIds: readonly string[],
  ): ReadonlyArray<{
    readonly assessment_json: string
    readonly case_id: string
    readonly observation_id: string
    readonly observation_version: string
    readonly recorded_at: string
    readonly revision: number
  }>
  listPatientBedsideQuestionnaireAnswers(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly answers_json: string
    readonly recorded_at: string
    readonly revision: number
    readonly subject_id: string
    readonly subject_kind: ClinicalFactSubjectKind
  }>
}

export interface PrivateClinicalOperator {
  readonly id: string
  readonly kind: string
  readonly version: string
  evaluate(input: unknown): unknown
}

export interface PrivateClinicalOperatorsPort {
  readonly operators?: readonly PrivateClinicalOperator[] | undefined
  readonly diseasePacks?: readonly unknown[] | undefined
  readonly hospitalOverlays?: readonly unknown[] | undefined
  readonly baselineProvider?: DiseasePackGoldenBaselineProvider | undefined
}

export const CLINICAL_EVIDENCE_DIAGNOSTICS_READ_PORT = createPortToken<ClinicalEvidenceDiagnosticsReadPort>(
  'clinical-evidence.diagnostics-read',
  {
    owner: 'clinical-evidence',
    description: 'Consumer-defined diagnostics read port implemented by diagnostics when enabled',
  },
)

export const CLINICAL_EVIDENCE_CDS_READ_PORT = createPortToken<ClinicalEvidenceCdsReadPort>(
  'clinical-evidence.cds-read',
  {
    owner: 'clinical-evidence',
    description: 'Consumer-defined CDS read port implemented by cds when enabled',
  },
)

export const CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT = createPortToken<ClinicalEvidenceOutpatientContext>(
  'clinical-evidence.outpatient-context',
  {
    owner: 'clinical-evidence',
    description: 'Consumer-defined outpatient workflow context port implemented by outpatient when enabled',
  },
)

export const CLINICAL_EVIDENCE_INPATIENT_HOST_PORT = createPortToken<ClinicalEvidenceInpatientHost>(
  'clinical-evidence.inpatient-host',
  {
    owner: 'clinical-evidence',
    description: 'Consumer-defined inpatient host port implemented by inpatient when enabled',
  },
)

export const PRIVATE_CLINICAL_OPERATORS_PORT = createPortToken<PrivateClinicalOperatorsPort>(
  'clinical-evidence.private-clinical-operators',
  {
    owner: 'clinical-evidence',
    description: 'External injection port for private clinical operators, private disease packs, and overlays',
  },
)

export const OUTPATIENT_SUBJECT_RESOLVER_PORT = createPortToken<OutpatientSubjectResolverPort>(
  'clinical-evidence.outpatient-subject-resolver',
  {
    owner: 'clinical-evidence',
    description: 'Consumer-defined outpatient subject resolver port implemented by outpatient when enabled',
  },
)

export const INPATIENT_SUBJECT_RESOLVER_PORT = createPortToken<InpatientSubjectResolverPort>(
  'clinical-evidence.inpatient-subject-resolver',
  {
    owner: 'clinical-evidence',
    description: 'Consumer-defined inpatient subject resolver port implemented by inpatient when enabled',
  },
)

// ── Previsit Clinical Context Port (provided by clinical-evidence, consumed by outpatient) ─

export interface PrevisitPackQuestionHint {
  readonly itemId: string
  readonly promptZh: string
  readonly priority: 'high' | 'normal'
}

export interface PrevisitMatchedPackContext {
  readonly packId: string
  readonly displayNameZh: string
  readonly questionHints: readonly PrevisitPackQuestionHint[]
  readonly ruleOutChecklist: readonly string[]
}

export interface PrevisitClinicalContextSnapshot {
  /** Server-only silent guidance; NEVER echo matched pack names or prior diagnoses to unverified mobile clients. */
  readonly matchedPacks: readonly PrevisitMatchedPackContext[]
  readonly visiblePriorConditions: readonly string[]
  readonly visiblePriorMedications: readonly string[]
  readonly visibleAllergies: readonly string[]
  readonly priorVisitCount: number
}

export interface PrevisitClinicalContextPort {
  resolveContext(input: {
    readonly context: ActorContext
    readonly patientId: string
    readonly departmentId: string
    readonly departmentCode?: string | undefined
    readonly chiefComplaintText?: string | undefined
  }): PrevisitClinicalContextSnapshot
}

export const PREVISIT_CLINICAL_CONTEXT_PORT = createPortToken<PrevisitClinicalContextPort>(
  'outpatient.previsit-clinical-context',
  {
    owner: 'clinical-evidence',
    description: 'Data-driven silent disease-pack and visible patient history context port for Previsit Assistant (zero hardcoded pack IDs; stripped before reaching unverified mobile clients)',
  },
)

// ── Re-exported Kernel Narrow Port: external-evidence-source (synchronous query) ─

export type ExternalVisibleHistoryRecord = ExternalVisibleHistoryRecordContract
export type ExternalIngestedObservationRecord = ExternalIngestedObservationRecordContract
export type ExternalEvidenceQueryInput = ExternalEvidenceQueryInputContract
export type ExternalEvidenceQueryResult = ExternalEvidenceQueryResultStrict
export type ExternalVisibleHistoryReader = ExternalVisibleHistoryReaderContract
export {
  EXTERNAL_EVIDENCE_SOURCE_PORT,
  type ExternalEvidenceQueryScope,
  type ExternalEvidenceSourcePort,
}

// ── Consumer-Defined Disease-Pack Exam Scorer Port (provided by cds) ────────

export interface EphemeralExamScorerInstance {
  outpatientSnapshot(
    context: ActorContext,
    caseId: string,
    referenceCutoffIso?: string,
    enforceAsOfCutoff?: boolean,
  ): ClinicalScoreBundle
}

export interface EphemeralExamOutpatientCaseSnapshotFacts {
  readonly caseId: string
  readonly diagnosticReportId: string | null
  readonly encounterId: string
  readonly patientId: string
  readonly triage: {
    readonly bloodPressure: { readonly diastolicMmHg: number; readonly systolicMmHg: number }
    readonly heightCm?: number | undefined
    readonly observationId: string | null
    readonly observationVersion: string | null
    readonly oxygenSaturationPct: number
    readonly pulseBpm: number
    readonly recordedAt: string
    readonly respirationBpm: number
    readonly temperatureC: number
    readonly weightKg?: number | undefined
  } | null
  readonly visitDate: string
}

export interface EphemeralExamScorerDeps {
  readonly commands: CommandExecutor
  readonly database: ClinMeshDatabase
  readonly factLedger: {
    buildInternalLedger(
      context: ActorContext,
      subject: { readonly id: string; readonly kind: ClinicalFactSubjectKind; readonly patientId: string },
      options?: {
        readonly asOf?: string | undefined
        readonly categories?: readonly ClinicalFactCategory[] | undefined
        readonly includeSuperseded?: boolean | undefined
        readonly itemCodes?: readonly string[] | undefined
      },
    ): ClinicalFactLedger
    listEligibleIngestedObservations(
      context: RepositoryContext,
      patientId: string,
      asOf?: string,
    ): ReadonlyArray<{
      readonly ingestedAt: string
      readonly observation: FhirObservationLike & {
        readonly interpretation?: ReadonlyArray<{ readonly coding?: ReadonlyArray<{ readonly code?: string; readonly display?: string }> }>
        readonly referenceRange?: ReadonlyArray<{ readonly high?: { readonly value?: number }; readonly low?: { readonly value?: number } }>
      }
      readonly orderedAt: string | null
      readonly sourceSystemId: string
    }>
  }
  readonly fhir: FhirRepository
  readonly outpatientContext: ClinicalEvidenceOutpatientContext & {
    caseByEncounter(context: ActorContext, encounterId: string): {
      readonly caseId: string
      readonly encounterId: string
      readonly patientId: string
      readonly status: string
    }
    createConflictError(code: 'WORKFLOW_CONFLICT', message: string): Error
  }
  readonly readMedication: (
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    catalogItemId: string,
    options?: { readonly activeOnly?: boolean; readonly medicationKindOnly?: boolean },
  ) => { readonly code: string; readonly configJson: string; readonly nameZh: string } | undefined
  readonly readOutpatientCaseSnapshot: (
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ) => EphemeralExamOutpatientCaseSnapshotFacts | undefined
  readonly readOutpatientTriageChiefComplaint: (
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ) => {
    readonly chiefComplaint: string
    readonly observationId: string | null
    readonly observationVersion: string | null
  } | undefined
  readonly standardMedicationSafety: (catalogItemId: string) => MedicationSafetyRule | undefined
}

export interface EphemeralExamScorer extends EphemeralExamScorerInstance {
  seedBedsideAnswers(context: ActorContext, input: {
    readonly subjectId: string
    readonly patientId: string
    readonly encounterId: string
    readonly recordedAt: string
    readonly answers: readonly BedsideQuestionnaireValueInput[]
  }): void
}

export interface DiseasePackExamScorerPort extends EphemeralExamScorerInstance {
  createEphemeralScorer(deps: EphemeralExamScorerDeps): EphemeralExamScorer
}

export const DISEASE_PACK_EXAM_SCORER_PORT = createPortToken<DiseasePackExamScorerPort>(
  'clinical-evidence.disease-pack-exam-scorer',
  {
    owner: 'clinical-evidence',
    description: 'Consumer-defined clinical score snapshot port provided by cds for disease-pack exam evaluation',
  },
)

// ── Optional Golden Baseline Provider (wired in sandbox when case-simulation is enabled) ─

export interface DiseasePackGoldenBaselineProvider {
  readonly knownSourceCaseIds: ReadonlySet<string>
  readonly baselinePackContentHashes: readonly string[]
  runBaseline(): Promise<unknown>
}

// ── Structural Ports Consumed by L2 cds (one-way cds -> clinical-evidence) ──

export interface ClinicalEvidenceFactLedgerPort {
  canMemoizePreviewReads?(): boolean
  activeMedicationAllergyCodesAt(
    context: RepositoryContext,
    patientId: string,
    asOf: string,
  ): Set<string>
  buildInternalLedger(
    context: ActorContext,
    subject: { readonly id: string; readonly kind: ClinicalFactSubjectKind; readonly patientId: string },
    options?: {
      readonly asOf?: string | undefined
      readonly categories?: readonly ClinicalFactCategory[] | undefined
      readonly includeSuperseded?: boolean | undefined
      readonly itemCodes?: readonly string[] | undefined
    },
  ): ClinicalFactLedger
  listEligibleIngestedObservations(
    context: RepositoryContext,
    patientId: string,
    asOf?: string,
  ): ReadonlyArray<{
    readonly ingestedAt: string
    readonly observation: FhirObservationLike & {
      readonly interpretation?: ReadonlyArray<{ readonly coding?: ReadonlyArray<{ readonly code?: string; readonly display?: string }> }>
      readonly referenceRange?: ReadonlyArray<{ readonly high?: { readonly value?: number }; readonly low?: { readonly value?: number } }>
    }
    readonly orderedAt: string | null
    readonly sourceSystemId: string
  }>
}

export interface ClinicalEvidenceDiseasePackRegistryPort {
  listEffective(): readonly EffectiveDiseasePack[]
  getEffective(packId: string, version?: string): EffectiveDiseasePack
  getOrComputeDerived?<T>(
    namespace: string,
    effective: EffectiveDiseasePack,
    compute: (effective: EffectiveDiseasePack) => T,
  ): T
  getPackDegradation?(packId: string, version?: string): DiseasePackDegradationState | undefined
  hasPack(packId: string, version?: string): boolean
  resolvePackVocabulary(effective: EffectiveDiseasePack): ConceptVocabulary
}

export type ExecuteDiseasePackOperatorInput = {
  readonly asOf: string
  readonly context: ActorContext
  readonly operatorId: string
  readonly operatorVersion?: number | undefined
  readonly params?: Readonly<Record<string, OperatorParamValue>> | undefined
  readonly patientId: string
  readonly encounterId?: string | undefined
} & (
  | { readonly packId: string; readonly packVersion: string }
  | { readonly packId?: undefined; readonly packVersion?: undefined }
)

export interface ClinicalEvidenceActiveRuntimeSummary {
  readonly registry: ClinicalEvidenceDiseasePackRegistryPort
  readonly activePacks: readonly EffectiveDiseasePack[]
  readonly activeQuestionnaireItems: readonly DeduplicatedQuestionnaireItem[]
  readonly allowedPackOrderSetIds: readonly string[]
  readonly allowedPackTopicIds: readonly string[]
  readonly entries: readonly DiseasePackRuntimeEntry[]
  readonly hasStageScopeRestriction: boolean
  readonly primaryPack: PackSourceSummary | undefined
  readonly sourcePacks: readonly PackSourceSummary[]
}

export interface ClinicalEvidenceDiseasePackRuntimePort {
  declaresActionContext?(context: ActorContext, subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient' }, action: import('@clinmesh/contracts/clinical-prompt-context').ClinicalPromptActionContext): boolean
  registryForSubject?(context: ActorContext, subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient' }): ClinicalEvidenceDiseasePackRegistryPort
  registryForContext?(context: ActorContext): ClinicalEvidenceDiseasePackRegistryPort
  readonly registry: ClinicalEvidenceDiseasePackRegistryPort
  activeRuntimeSummaryForSubject(
    context: ActorContext,
    subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient'; readonly patientId: string },
    asOf: string,
    precomputedLedger?: ClinicalFactLedger,
    currentBindings?: boolean,
  ): ClinicalEvidenceActiveRuntimeSummary
  evaluateComparisonResults(
    context: ActorContext,
    subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient'; readonly patientId: string },
    asOf: string,
    entries: readonly DiseasePackRuntimeEntry[],
    ledger: ClinicalFactLedger,
  ): Promise<ReadonlyMap<string, readonly DiseasePackComparisonResult[]>>
  executePackOperator(input: ExecuteDiseasePackOperatorInput): Promise<PlatformOperatorResult>
  resolvePatientEncounterMap(
    context: ActorContext,
    patientId: string,
  ): Record<string, string>
  resolvePackVocabularyForContext?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    effective: EffectiveDiseasePack,
  ): ConceptVocabulary
}

// ── Public ClinicalEvidencePort (HTTP Router + Module Boundary) ─────────────

export interface ClinicalEvidenceFactQueryFilter {
  readonly asOf?: string | undefined
  readonly categories?: readonly ClinicalFactCategory[] | undefined
  readonly includeSuperseded?: boolean | undefined
  readonly itemCodes?: readonly string[] | undefined
}

export interface ClinicalEvidencePatientFactQueryFilter extends ClinicalEvidenceFactQueryFilter {
  readonly subjectId?: string | undefined
  readonly subjectKind?: PatientClinicalFactSubjectKind | undefined
}

export interface ClinicalEvidenceRouterPort {
  readonly reportedFacts?: ClinicalReportedFactsPort | undefined
  readPatientClinicalFactLedger(
    context: ActorContext,
    patientId: string,
    filter: ClinicalEvidencePatientFactQueryFilter,
  ): ClinicalFactLedger
  ingestExternalReport(input: {
    readonly context: ActorContext
    readonly body: IngestExternalReportInput
    readonly idempotencyKey: string
  }): IngestExternalReportResponse
  ingestFromDiagnosticReportFeed(input: {
    readonly context: ActorContext
    readonly envelope: DiagnosticReportFeedEnvelope
    readonly idempotencyKey?: string | undefined
  }): IngestExternalReportResponse
  listExternalReportReceipts(
    context: ActorContext,
    query: ListExternalReportReceiptsQuery,
  ): ListExternalReportReceiptsResponse
  listClinicalFindingLinks(
    context: ActorContext,
    patientId: string,
    query: ListClinicalFindingLinksQuery,
  ): ListClinicalFindingLinksResponse
  recordClinicalFindingLink(input: {
    readonly context: ActorContext
    readonly patientId: string
    readonly body: RecordClinicalFindingLinkBody
    readonly idempotencyKey: string
  }): RecordClinicalFindingLinkResponse
  revokeClinicalFindingLink(input: {
    readonly context: ActorContext
    readonly patientId: string
    readonly linkId: string
    readonly body: RevokeClinicalFindingLinkBody
    readonly idempotencyKey: string
  }): RevokeClinicalFindingLinkResponse
  readOutpatientClinicalFactLedger(
    context: ActorContext,
    caseId: string,
    filter: ClinicalEvidenceFactQueryFilter,
  ): unknown
  recordOutpatientClinicalFactVerification(input: {
    context: ActorContext
    caseId: string
    body: RecordClinicalFactVerificationBody
    idempotencyKey: string
  }): unknown
  readInpatientClinicalFactLedger(
    context: ActorContext,
    admissionId: string,
    filter: ClinicalEvidenceFactQueryFilter,
  ): unknown
  recordInpatientClinicalFactVerification(
    context: ActorContext,
    admissionId: string,
    body: RecordClinicalFactVerificationBody,
    idempotencyKey: string,
  ): unknown
  ingestLocalBatch(input: {
    context: ActorContext
    body: z.infer<typeof ingestLocalSourceBatchRequestSchema>
    idempotencyKey: string
  }): unknown
  listIdentityQuarantine(
    context: ActorContext,
    query: z.infer<typeof listIdentityQuarantineQuerySchema>,
  ): unknown
  confirmIdentityQuarantineMerge(input: {
    context: ActorContext
    candidateId: string
    body: z.infer<typeof confirmIdentityQuarantineMergeBodySchema>
    idempotencyKey: string
  }): unknown
  listDiseasePackCatalog(context: ActorContext, query?: z.infer<typeof diseasePackCatalogQuerySchema>): unknown
  runDiseasePackExamSuite(
    administrator: ActorContext,
    input: z.infer<typeof adminDiseasePackExamRunInputSchema>,
  ): Promise<unknown>
  readOutpatientDiseasePacks(context: ActorContext, caseId: string): unknown
  toggleOutpatientDiseasePack(
    context: ActorContext,
    caseId: string,
    packId: string,
    body: z.infer<typeof diseasePackToggleBodySchema>,
    idempotencyKey: string,
  ): unknown
  readOutpatientDiseasePackTaskReadiness(
    context: ActorContext,
    caseId: string,
    packId: string,
    taskId: string,
  ): unknown
  readOutpatientDiseasePackTaskFacts(
    context: ActorContext,
    caseId: string,
    packId: string,
    taskId: string,
  ): unknown
  authorizeOutpatientDiseasePackTool(input: {
    context: ActorContext
    caseId: string
    packId: string
    rawBody: z.infer<typeof diseasePackToolAuthorizeBodySchema>
  }): unknown
  readOutpatientDiseasePackKnowledge(
    context: ActorContext,
    caseId: string,
    packId: string,
    query: Record<string, string>,
  ): unknown
  readInpatientDiseasePacks(context: ActorContext, admissionId: string): unknown
  toggleInpatientDiseasePack(
    context: ActorContext,
    admissionId: string,
    packId: string,
    body: z.infer<typeof diseasePackToggleBodySchema>,
    idempotencyKey: string,
  ): unknown
  readInpatientDiseasePackTaskReadiness(
    context: ActorContext,
    admissionId: string,
    packId: string,
    taskId: string,
  ): unknown
  readInpatientDiseasePackTaskFacts(
    context: ActorContext,
    admissionId: string,
    packId: string,
    taskId: string,
  ): unknown
  authorizeInpatientDiseasePackTool(input: {
    context: ActorContext
    admissionId: string
    packId: string
    rawBody: z.infer<typeof diseasePackToolAuthorizeBodySchema>
  }): unknown
  readInpatientDiseasePackKnowledge(
    context: ActorContext,
    admissionId: string,
    packId: string,
    query: Record<string, string>,
  ): unknown
  readConceptVocabularyCatalog(context: ActorContext, query: Record<string, string>): unknown
  runKnowledgeClaimDraftPipeline(context: ActorContext, rawBody: unknown): unknown
  buildGuidelineDiffReport(context: ActorContext, rawBody: unknown): unknown
  adjudicateGuidelineConflict(context: ActorContext, rawBody: unknown): unknown
  buildConceptMappingImpactReport(context: ActorContext, rawBody: unknown): unknown
  searchGuidelinesWithSynonyms(context: ActorContext, rawBody: unknown): unknown
}

export type DiseasePackDeclarationScope =
  | { readonly kind: 'hospital' }
  | { readonly kind: 'department'; readonly departmentCode: string }

export interface DiseasePackDeclarationContext {
  readonly workspaceId: string
  readonly epoch: string
}

export type { DiseasePackTriggerCandidate } from '@clinmesh/contracts/disease-pack-declarations'

export interface PlanPackSignatureOwner {
  resolveForSignature(context: ActorContext, planId: string): { patientId: string; scope: DiseasePackDeclarationScope } | undefined
}

export type PackVisit = { kind: 'outpatient' | 'inpatient'; id: string; patientId: string }
export type PackRecallCue = { kind: 'candidate-preload' | 'launch-intent' | 'phenotype'; sourceId: string; version: string; conceptCodes: string[] }
export interface PackSelectionPort {
  registerOrdinaryPatientFeed(handler: InboundMessageHandler): () => void
  suggest(context: ActorContext, visit: PackVisit, cue: PackRecallCue): void
  visitCreated(context: ActorContext, visit: PackVisit): CommandEffect[]
  factsChanged(context: ActorContext, visit: PackVisit): CommandEffect[]
}
export const PACK_SELECTION_PORT = createPortToken<PackSelectionPort>(
  'clinical-evidence.pack-selection', { owner: 'clinical-evidence', description: '就诊和事实所属模块在写事务内触发受信选包' },
)

export interface SubjectPackTransactionPort {
  adoptInTransaction(context: ActorContext, input: SubjectPackWriteInput & { subjectKind: 'care-plan' }, owner: PlanPackSignatureOwner,
    choices?: SubjectPackBinding['decisionChoices']): SubjectPackBinding
}

export const SUBJECT_PACK_TRANSACTION_PORT = createPortToken<SubjectPackTransactionPort>(
  'clinical-evidence.subject-pack-transaction', { owner: 'clinical-evidence', description: '计划签批事务内采用指定版本及医生明确选择' },
)

export interface DiseasePackDeclarationReadPort {
  readSubjectBindings?(context: DiseasePackDeclarationContext, key: SubjectPackKey): {
    enrollments: PatientPackEnrollment[]
    followUpDecisions?: readonly { decisionId: string; packId: string; packVersion: string; protocolId: string; protocolVersion: string }[]
    items: Array<{ binding: SubjectPackBinding; declaration: DiseasePackDeclaration }>
  }
  /** 按包 ID 与版本读取完整声明；版本不存在返回 undefined */
  getDeclaration(packId: string, version: string): DiseasePackDeclaration | undefined
  /** 列出某范围已启用包的声明 */
  listEnabledDeclarations(
    context: DiseasePackDeclarationContext,
    scope: DiseasePackDeclarationScope,
  ): readonly DiseasePackDeclaration[]
  /** 按主诉文本或事实概念查询命中触发条件的候选包；只用于诊前追加问题与提示，不建立绑定 */
  findTriggerCandidates(input: {
    readonly context: DiseasePackDeclarationContext
    readonly scope: DiseasePackDeclarationScope
    readonly conceptCodes?: readonly string[]
    readonly chiefComplaintText?: string
    readonly ledger?: ClinicalFactLedger
    readonly asOf?: string
  }): readonly DiseasePackTriggerCandidate[]
}

export const DISEASE_PACK_DEV_RELOAD_PORT = createPortToken<{ isAllowed(workspaceId: string): boolean }>('clinical-evidence.pack-dev-reload')

export const DISEASE_PACK_DECLARATION_READ_PORT = createPortToken<DiseasePackDeclarationReadPort>(
  'clinical-evidence.disease-pack-declaration-read',
  {
    owner: 'clinical-evidence',
    description: 'Read-only Disease Pack declaration port returning immutable snapshots and deterministic trigger candidates',
  },
)

export interface ExternalOrderTracking {
  resolve(actor: ActorContext, patient: string, no: string): string | undefined
  publish(actor: ActorContext, receipt: ExternalReportReceipt): readonly CommandEffect[]
}

export type PatientMaterialReader = (input: {workspaceId: string; epoch: string; registrationId: string}) =>
  import('zod').infer<typeof import('@clinmesh/contracts/external-documents').patientMaterialSchema> | undefined

export interface DocumentRecognitionContext {
  readonly documentId: string
  readonly digest: string
  readonly mediaType: 'image/jpeg' | 'application/pdf' | 'application/json'
  readonly size: number
  readonly uploadedAt: string
  readonly force: boolean
  readonly signal?: AbortSignal | undefined
  readonly workspaceId?: string | undefined
  readonly epoch?: string | undefined
  readonly sessionId?: string | undefined
  readonly bytes?: Buffer | undefined
  readonly assertCurrent?: (() => void) | undefined
}

export type DocumentRecognizer = (
  context: DocumentRecognitionContext,
) => Promise<import('@clinmesh/contracts/patient-channel').DocumentRecognition | undefined>
  | import('@clinmesh/contracts/patient-channel').DocumentRecognition | undefined

export interface ClinicalEvidencePort extends ClinicalEvidenceRouterPort {
  attachDocumentRecognition?(results: ReadonlyMap<string, import('@clinmesh/contracts/patient-channel').DocumentRecognition>): void
  attachDocumentRecognizer?(recognizer: DocumentRecognizer | undefined): void
  attachPatientMaterialReader?(reader: PatientMaterialReader | undefined): void
  listVisitAttachments?(actor: ActorContext, scope: { patientId: string; visitId: string }): readonly {
    documentId: string
    version: number
    status: 'pending-verification' | 'verified' | 'expired' | 'archived'
    mediaType?: string | undefined
    sizeBytes?: number | undefined
  }[]
  submittedMaterials?(session: Pick<import('../identity/ports.ts').PatientChannelSession, 'workspaceId' | 'epoch' | 'scopeKind' | 'scopeId' | 'patientId'>): readonly import('@clinmesh/contracts/patient-channel').PrevisitRecord[]
  submitMaterial?(actor: ActorContext, session: import('../identity/ports.ts').PatientChannelSession): { documentId: string; version: number } | undefined
  onExternalDocumentChanged?(listener: ExternalDocumentEvidenceChangeListener): () => void
  orphanReceipt(actor: ActorContext, patientId: string, receiptId: string): ExternalReportReceipt | undefined
  registerOrphanClaims(reader: OrphanClaims): () => void
  reconcileOrder(actor: ActorContext, patient: string, no: string): void
  registerOrderTracking(tracking: ExternalOrderTracking): () => void
  matchFeedPatient(context: RepositoryContext, sourceSystem: string, externalId: string): string | undefined
  readonly factLedger: ClinicalEvidenceFactLedgerPort
  readonly diseasePacks: ClinicalEvidenceDiseasePackRuntimePort
  readonly packDeclarations: DiseasePackDeclarationReadPort
  readonly externalEvidenceSource: ExternalEvidenceSourcePort
  executePackOperator(input: ExecuteDiseasePackOperatorInput): Promise<PlatformOperatorResult>
  setExternalEvidenceSource?(source: ExternalEvidenceSourcePort): void
  attachOutpatientSubjectResolver(resolver: OutpatientSubjectResolverPort | undefined): void
  attachInpatientSubjectResolver(resolver: InpatientSubjectResolverPort | undefined): void
  attachExternalVisibleHistoryReader(reader: ExternalVisibleHistoryReader | undefined): void
  attachExamScorer(scorer: DiseasePackExamScorerPort | undefined): void
  attachBaselineProvider?(provider: DiseasePackGoldenBaselineProvider | undefined): void
  attachAccessJudgment?(port: AccessJudgmentPort | undefined): void
  setInpatientHost?(host: ClinicalEvidenceInpatientHost | undefined): void
  readonly privateOperators?: readonly PrivateClinicalOperator[] | undefined
  verifyStartupActivePacks?(): { readonly demotedPackIds: readonly string[]; readonly verifiedPackIds: readonly string[] }
  readonly collectPatientDocuments?: (() => void) | undefined
}

export interface OrphanClaims {
  reportIds(actor: ActorContext, patientId?: string): string[]
  publish: ExternalOrderTracking['publish']
}

export const CLINICAL_EVIDENCE_PORT = createPortToken<ClinicalEvidencePort>('clinical-evidence.service', {
  owner: 'clinical-evidence',
  description: 'L2 Clinical Evidence: Clinical Fact Ledger, external verification, Disease Pack registry/runtime/exam harness, local ingestion, and identity quarantine',
})

// ── In-Transaction Hooks ────────────────────────────────────────────────────

export interface ClinicalEvidenceReportIngestedHookPayload {
  readonly context: ActorContext
  readonly patientId: string
  readonly diagnosticReportId: string
  readonly diagnosticReportVersion: number
  readonly receiptId: string
  readonly category: 'laboratory' | 'imaging' | 'pathology' | 'examination'
  readonly outcome: 'created' | 'superseded'
  readonly recordedAt: string
}

export const CLINICAL_EVIDENCE_REPORT_INGESTED_HOOK = createInTransactionHookToken<ClinicalEvidenceReportIngestedHookPayload>(
  'clinical-evidence.report.ingested',
  {
    publisherModuleId: 'clinical-evidence',
    description: '外部诊断报告入账创建或修订时在命令事务内同步触发的同事务钩子',
  },
)

export interface ExternalDocumentEvidenceChangedHookPayload {
  readonly context: ActorContext
  readonly patientId: string
  readonly caseId?: string | undefined
  readonly registrationId?: string | undefined
  readonly documentId: string
  readonly documentVersion: number
  readonly changeKind: 'adopted' | 'replaced' | 'archived'
  readonly supersededDocumentId?: string | undefined
  readonly factId?: string | undefined
  readonly invalidatedFactIds?: readonly string[] | undefined
  readonly metric?: string | undefined
  readonly recordedAt: string
}

export type ExternalDocumentEvidenceChangeListener = (
  payload: ExternalDocumentEvidenceChangedHookPayload,
) => void

export const CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK =
  createInTransactionHookToken<ExternalDocumentEvidenceChangedHookPayload>(
    'clinical-evidence.external-document.changed',
    {
      publisherModuleId: 'clinical-evidence',
      description: '患者外院资料采信、原件替换失效或归档提交时在命令事务内同步触发的临床证据变更钩子，供变更集失效与 L4 Ambient Trigger 订阅',
    },
  )
