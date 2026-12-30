import type { ClinicalCatalog, ClinicalDocumentContent, DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { VisitFacts } from '@clinmesh/contracts/visit-facts'
import type {
  DismissClinicalChangesetInput,
  DismissClinicalChangesetResponse,
  ProposeClinicalChangesetInput,
  ProposeClinicalChangesetResponse,
  ReadClinicalChangesetQuery,
  ReadClinicalChangesetResponse,
} from '@clinmesh/contracts/clinical-proposal'
import type {
  ClinicalFactCategory,
  ClinicalFactLedger,
} from '@clinmesh/contracts/clinical-fact-ledger'
import type {
  ChestPainAssessment,
  ClinicalPromptBundle,
  ClinicalPromptCard,
  clinicalPromptDismissReplayBodySchema,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type {
  ClinicalOverrideInput,
  ClinicalQualityCheck,
  ClinicalQualityGate,
  ClinicalQualityPendingIndication,
  ClinicalQualityReceipt,
} from '@clinmesh/contracts/clinical-quality'
import type {
  BedsideQuestionnaireState,
  ClinicalRiskAssessmentRecord,
  ClinicalScoreBundle,
  InpatientBedsideQuestionnaireRecordInput,
  InpatientRiskAssessmentInput,
  InpatientVitalSignsInput,
  InpatientVitalSignsRecord,
  OutpatientBedsideQuestionnaireRecordInput,
  OutpatientRiskAssessmentInput,
  outpatientRiskAssessmentResponseSchema,
} from '@clinmesh/contracts/clinical-scores'
import type {
  DeduplicatedQuestionnaireItem,
  DiseasePackRuntimeEntry,
  EffectiveDiseasePack,
} from '@clinmesh/contracts/disease-pack'
import type { GuidelineEvidence } from '@clinmesh/contracts/doctor-recommendations'
import type {
  GuidelineTopicBundle,
  GuidelineTopicEvidence,
  GuidelineTopicId,
  PackSourceSummary,
} from '@clinmesh/contracts/guideline-topics'
import type { ExaminationServiceSnapshot } from '@clinmesh/contracts/his'
import type { CoronaryVesselFinding } from '@clinmesh/contracts/inpatient-angiography'
import type { inpatientFullClinicalResponseSchema } from '@clinmesh/contracts/inpatient-clinical'
import type { pciMeasurementSchema } from '@clinmesh/contracts/inpatient-pci-selection'
import type { MedicationSafetyRule } from '@clinmesh/contracts/medication-safety'
import type { FhirObservationLike } from '@clinmesh/core/clinical-fact-ledger'
import type { QualityMedication } from '@clinmesh/core/clinical-quality'
import type { OrderIndicationOrderKind } from '@clinmesh/core/indication-rules'
import type { z } from 'zod'
import {
  createPortToken,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
  type CommandResponse,
  type RepositoryContext,
} from '../../kernel/index.ts'
import type { ClinicalEvidenceInpatientHost } from '../clinical-evidence/ports.ts'
import type { GuidelinePatientPopulation } from './domain/guideline-corpus-policy.ts'
import type {
  GuidelineTopicDefinition,
  SupplementaryClinicalIndicators,
} from './domain/guideline-topic-rules.ts'

export { buildVitalObservationComponents } from './domain/clinical-score-helpers.ts'

/** 事中临床质控拒绝：红线不可越权；警示须补齐事实或附覆盖全部警示的 Clinical Override。 */
export class ClinicalQualityError extends Error {
  readonly status = 409 as const
  constructor(
    readonly code: 'CLINICAL_QUALITY_ALERT' | 'CLINICAL_QUALITY_RED_LINE',
    message: string,
    readonly check: ClinicalQualityCheck,
  ) {
    super(message)
    this.name = 'ClinicalQualityError'
  }
}

export class ClinicalQualityReadError extends Error {
  readonly code = 'CLINICAL_QUALITY_INPUT_INVALID' as const
  readonly status = 404 as const
}

export type CdsDomainErrorStatus = 400 | 403 | 404 | 409 | 503

export class CdsDomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: CdsDomainErrorStatus = 409,
  ) {
    super(message)
    this.name = 'CdsDomainError'
  }
}

export class ClinicalPromptCardError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 409,
  ) {
    super(message)
    this.name = 'ClinicalPromptCardError'
  }
}

interface AdviceCommand<T> {
  context: ActorContext
  body: T
  idempotencyKey: string
}

export interface AdviceProposalPort {
  readChangeset(context: ActorContext, query: ReadClinicalChangesetQuery): ReadClinicalChangesetResponse
  dismiss(command: AdviceCommand<DismissClinicalChangesetInput>): DismissClinicalChangesetResponse
  propose(command: AdviceCommand<ProposeClinicalChangesetInput>): ProposeClinicalChangesetResponse
}

export interface AdviceHost {
  proposal: AdviceProposalPort
  diagnoses(context: ActorContext): ClinicalCatalog['diagnoses']
  readContext(context: ActorContext, caseId: string): Pick<DoctorCaseDetail,
    'patient' | 'triage' | 'laboratoryRequests' | 'examinationRequests' | 'imagingRequests' | 'pathologyRequests'
  > & { signed: ClinicalDocumentContent | undefined; chiefComplaint: string }
}

export interface ClinicalPromptCardReadPort {
  adviceFacts?(context: ActorContext, caseId: string): VisitFacts | undefined
  findOutpatientCaseByEncounter(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    encounterId: string,
  ): { readonly case_id: string; readonly encounter_id: string; readonly patient_id: string } | undefined
  readBoundComplaint?(context: ActorContext, caseId: string, concept: string): Pick<ChestPainAssessment, 'sessionId' | 'respondent' | 'complaint' | 'interview'> | undefined
  findOutpatientCaseById(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): { readonly encounter_id: string; readonly patient_id: string } | undefined
  findInpatientAdmissionBasic(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): { readonly admission_id: string; readonly patient_id: string } | undefined
  listActiveMedicationCatalogItems(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): ReadonlyArray<{
    readonly code: string
    readonly config_json: string
    readonly item_id: string
    readonly name_zh: string
  }>
  listActiveHospitalServiceCatalogItems(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): ReadonlyArray<{
    readonly code: string
    readonly config_json: string
    readonly name_zh: string
    readonly service_id: string
    readonly version: number
  }>
  listActiveOutpatientOrderCatalogItems(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): ReadonlyArray<{
    readonly code: string
    readonly config_json: string
    readonly item_id: string
    readonly kind: string
    readonly name_zh: string
    readonly price_fen: number
    readonly version: number
  }>
  findActiveHospitalServiceCatalogItem(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    serviceId: string,
  ): {
    readonly code: string
    readonly config_json: string
    readonly name_zh: string
    readonly service_id: string
  } | undefined
  findActiveOutpatientCatalogItem(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    itemId: string,
  ): {
    readonly code: string
    readonly config_json: string
    readonly item_id: string
    readonly kind: string
    readonly name_zh: string
  } | undefined
  findMedicationRequestCompletedAt(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    orderId: string,
  ): string | null | undefined
}

export interface ClinicalPromptCardInpatientHost extends ClinicalEvidenceInpatientHost {
  readonly cdsInpatientPort?: CdsInpatientDataPort | undefined
}

export type { QualityMedication }
export type QualityMedicationCandidate = QualityMedication & { code?: string | undefined }

export type InpatientFullClinicalData = z.infer<typeof inpatientFullClinicalResponseSchema.shape.data>
export type OutpatientRiskAssessmentData = z.infer<typeof outpatientRiskAssessmentResponseSchema.shape.data>

export interface CdsGuidelinePdfStorePort {
  hasPdf(sourceId: string, expectedSha256: string): Promise<boolean>
  readPdf(sourceId: string, expectedSha256: string): Promise<Uint8Array | undefined>
}

export interface CdsGuidelineCorpusPort {
  findUsablePdfSource?(
    sourceId: string,
    options?: { population?: GuidelinePatientPopulation },
  ): { id: string; sha256: string; title: string; version: string } | undefined
  readReferences(
    references: readonly { sourceId: string; version: string; sha256: string; page: number }[],
    options?: { population?: GuidelinePatientPopulation },
  ): {
    guidelines: GuidelineEvidence[]
    missing: Array<{ sourceId: string; page: number; status?: 'withheld'; reason: string }>
    revision: string
  }
}

export interface CdsMedicationCatalogEntry {
  readonly code: string
  readonly configJson: string
  readonly nameZh: string
}

export interface CdsMedicationCatalogPort {
  readMedication(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    catalogItemId: string,
    options?: { readonly activeOnly?: boolean; readonly medicationKindOnly?: boolean },
  ): CdsMedicationCatalogEntry | undefined
  standardMedicationSafety(catalogItemId: string): MedicationSafetyRule | undefined
}

export interface CdsOutpatientTriageSnapshot {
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
}

export interface CdsOutpatientCaseSnapshotFacts {
  readonly caseId: string
  readonly diagnosticReportId: string | null
  readonly encounterId: string
  readonly patientId: string
  readonly triage: CdsOutpatientTriageSnapshot | null
  readonly visitDate: string | null
}

export interface CdsOutpatientCaseBinding {
  readonly caseId: string
  readonly encounterId: string
  readonly patientId: string
  readonly status: string
}

export interface CdsOutpatientDataPort {
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertCaseResponsibility(context: ActorContext, caseId: string): void
  assertCaseReadable?(context: ActorContext, caseId: string): void
  assertExpectedVersions(expectedVersions: Record<string, string>, references: string[]): void
  requireDoctorCase(context: ActorContext, caseId: string): void
  caseByEncounter(context: ActorContext, encounterId: string): CdsOutpatientCaseBinding
  readCaseSnapshotFacts(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): CdsOutpatientCaseSnapshotFacts | undefined
  patientAllergyCodes(context: ActorContext, patientId: string): ReadonlySet<string>
  confirmedDiagnosisCodes(context: ActorContext, caseId: string): readonly string[]
  virtualTime(context: ActorContext): string
  createConflictError?: (code: 'WORKFLOW_CONFLICT', message: string) => Error
}

export interface CdsInpatientAdmissionBinding {
  readonly id: string
  readonly patientId: string
  readonly status: string
  readonly versionId?: string | undefined
}

export interface CdsInpatientAngiographyReport {
  readonly id: string
  readonly status: string
  readonly version: number
  readonly vessels: readonly CoronaryVesselFinding[]
}

export interface CdsInpatientSurgeryRequestItem {
  readonly adHocPci?: {
    readonly procedure: { readonly coding: { readonly code: string; readonly display: string } }
    readonly status: string
  } | undefined
  readonly id: string
  readonly plannedProcedure: { readonly coding: { readonly code: string; readonly display: string } }
  readonly status: string
  readonly version: number
}

export interface CdsInpatientSurgeryExecutionItem {
  readonly actualProcedure: { readonly coding: { readonly code: string; readonly display: string } }
  readonly id: string
  readonly requestId?: string | undefined
}

export interface CdsInpatientSurgerySummary {
  readonly executions: readonly CdsInpatientSurgeryExecutionItem[]
  readonly inProgress: ReadonlyArray<{ readonly requestId: string }>
  readonly requests: readonly CdsInpatientSurgeryRequestItem[]
}

export interface CdsInpatientPciSelectionParameters {
  readonly measurements: Array<z.infer<typeof pciMeasurementSchema>>
  readonly requestId?: string | undefined
  readonly targetSite?: string | null | undefined
}

export interface CdsInpatientPciSelectionDraft {
  readonly parameters: CdsInpatientPciSelectionParameters
  readonly reportId: string
  readonly reportVersion: number
  readonly requestId: string
  readonly version: number
}

export interface CdsInpatientPciSelectionView {
  readonly candidates: ReadonlyArray<{ readonly eligibility: string }>
  readonly confirmation?: {
    readonly parameters: CdsInpatientPciSelectionParameters
    readonly version: number
  } | null | undefined
  readonly drafts?: readonly CdsInpatientPciSelectionDraft[] | undefined
}

export interface CdsInpatientVitalSignsInsertInput {
  readonly admissionId: string
  readonly observationId: string
  readonly observationVersion: string
  readonly provenanceId: string
  readonly recordedAt: string
  readonly recordedBy: string
  readonly revision: number
  readonly values: {
    readonly bloodPressure: { readonly diastolicMmHg: number; readonly systolicMmHg: number }
    readonly consciousness?: 'alert' | 'voice' | 'pain' | 'unresponsive' | undefined
    readonly heightCm?: number | undefined
    readonly note?: string | undefined
    readonly oxygenSaturationPct: number
    readonly oxygenSupport?: 'room-air' | 'nasal-cannula' | 'mask' | 'high-flow' | undefined
    readonly painNrs?: number | undefined
    readonly pulseBpm: number
    readonly respirationBpm: number
    readonly shiftCode?: 'day' | 'evening' | 'night' | undefined
    readonly temperatureC: number
    readonly weightKg?: number | undefined
  }
}

export interface CdsInpatientDataPort {
  readonly commands?: CommandExecutor
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertReadRole(context: ActorContext, roles: readonly string[]): void
  assertNotArchived(context: ActorContext, admissionId: string): void
  admissionBinding(
    context: ActorContext,
    admissionId: string,
    options?: { readonly allowCompletedContext?: boolean | undefined },
  ): CdsInpatientAdmissionBinding
  readAdmissionBinding(context: ActorContext, admissionId: string): CdsInpatientAdmissionBinding
  readAdmissionDetail(context: ActorContext, admissionId: string): CdsInpatientAdmissionBinding
  readAdmissionTiming(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): { readonly admittedAt: string | null; readonly registeredAt: string } | undefined
  readActiveDepartureTime(context: ActorContext, admissionId: string): string | undefined
  readLatestDischargeIssueEvent(
    context: ActorContext,
    admissionId: string,
  ): { readonly id: string; readonly virtualTime: string } | undefined
  virtualTime(context: ActorContext): string
  readVitalSigns(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
    direction: 'ASC' | 'DESC',
    requiredField?: 'weightKg' | 'heightCm',
  ): InpatientVitalSignsRecord | undefined
  insertVitalSigns(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: CdsInpatientVitalSignsInsertInput,
  ): void
  readFullClinical(context: ActorContext, admissionId: string): InpatientFullClinicalData
  listDiagnosisCodes(context: ActorContext, admissionId: string): readonly string[]
  listActiveMedicationOrders(
    context: ActorContext,
    admissionId: string,
  ): ReadonlyArray<{ readonly catalogItemId: string; readonly display: string }>
  listSurgeryExecutionTimes(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): readonly string[]
  readAngiographyReports(context: ActorContext, admissionId: string): readonly CdsInpatientAngiographyReport[]
  readSurgerySummary(context: ActorContext, admissionId: string): CdsInpatientSurgerySummary
  readPciSelection(context: ActorContext, admissionId: string, requestId: string): CdsInpatientPciSelectionView
  listPciSelectionDrafts(context: ActorContext, admissionId: string): readonly CdsInpatientPciSelectionDraft[]
  createConflictError?: (
    code: 'INPATIENT_STATE_CONFLICT' | 'INPATIENT_VITAL_SIGNS_CONFLICT' | 'INPATIENT_RISK_ASSESSMENT_CONFLICT',
    message: string,
  ) => Error
}

export interface CdsClinicalDataPort {
  listLaboratoryReportRevisions(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): ReadonlyArray<{ readonly diagnosticReportId: string; readonly revisionOfDiagnosticReportId: string }>
  readExaminationReportIssuedAt(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    diagnosticReportId: string,
  ): string | undefined
  listCaseEcgExaminationReports(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
    options?: { readonly excludeSuperseded?: boolean },
  ): ReadonlyArray<{
    readonly authoredAt: string | null
    readonly contentJson: string
    readonly diagnosticReportId: string
    readonly issuedAt: string | null
  }>
  listCaseExaminationReports(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): ReadonlyArray<{
    readonly contentJson: string
    readonly diagnosticReportId: string
    readonly examCode: ExaminationServiceSnapshot['examCode']
  }>
  listCaseActiveLaboratoryReports(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): ReadonlyArray<{ readonly diagnosticReportId: string; readonly reportTime: string | null }>
  readOutpatientTriageChiefComplaint(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): { readonly chiefComplaint: string; readonly observationId: string | null; readonly observationVersion: string | null } | undefined
  readOutpatientPrescriptionDraftItems(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): ReadonlyArray<{
    readonly catalogItemId: string
    readonly doseText?: string | undefined
    readonly frequencyCode?: string | undefined
  }>
  readActiveOutpatientPrescriptionItems?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): ReadonlyArray<{
    readonly catalogItemId: string
    readonly external: boolean
    readonly doseText: string
    readonly frequencyCode: string
  }>
  readLocalPrescriptionMetaByMedicationRequestId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): ReadonlyMap<string, { readonly courseDurationMs: number; readonly prescriptionStatus: string }>
  listWithdrawnPrescriptionMedicationRequestIds(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): ReadonlySet<string>
  listCompletedInpatientMedicationExecutions(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): ReadonlyArray<{ readonly administrationId: string | null; readonly scheduledFor: string }>
  listActiveExecutedInpatientMedicationOrders(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): ReadonlyArray<{
    readonly catalogItemId: string
    readonly display: string
    readonly orderId: string
    readonly version: number
  }>
  listPatientInpatientMedicationOrdersWithExecutions(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): ReadonlyArray<{
    readonly admissionId: string
    readonly catalogItemId: string
    readonly completedExecutions: ReadonlyArray<{ readonly administrationId: string | null; readonly scheduledFor: string }>
    readonly display: string
    readonly orderId: string
    readonly signedAt: string
    readonly state: string
    readonly stoppedAt: string | null
    readonly version: number
  }>
  listActiveLongTermInpatientMedicationsAtDischarge(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
    cutoff: string,
    issueEventId?: string,
  ): ReadonlyArray<{ readonly catalogItemId: string; readonly orderId: string }>
  readInpatientVitalSigns?: (
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
    direction: 'ASC' | 'DESC',
    requiredField?: 'weightKg' | 'heightCm',
  ) => InpatientVitalSignsRecord | undefined
}

export interface GuidelineTopicSourceReadResult {
  degradedReason: string | null
  definition: GuidelineTopicDefinition
  guidelines: GuidelineTopicEvidence[]
  missing: string[]
  sourceStatus: 'available' | 'unavailable' | 'read-failed'
  topic: {
    id: GuidelineTopicId
    limitations: string[]
    navigation: string
    version: string
  }
}

export interface CdsDiseasePackRegistryPort {
  listEffective(): readonly EffectiveDiseasePack[]
  getOrComputeDerived?<T>(
    namespace: string,
    effective: EffectiveDiseasePack,
    compute: (effective: EffectiveDiseasePack) => T,
  ): T
}

export interface CdsActiveRuntimeSummary {
  readonly registry: CdsDiseasePackRegistryPort
  readonly activePacks: readonly EffectiveDiseasePack[]
  readonly activeQuestionnaireItems: readonly DeduplicatedQuestionnaireItem[]
  readonly allowedPackOrderSetIds: readonly string[]
  readonly allowedPackTopicIds: readonly string[]
  readonly entries: readonly DiseasePackRuntimeEntry[]
  readonly hasStageScopeRestriction: boolean
  readonly primaryPack: PackSourceSummary | undefined
  readonly sourcePacks: readonly PackSourceSummary[]
}

export interface CdsDiseasePackRuntimePort {
  readonly registry: CdsDiseasePackRegistryPort
  declaresActionContext?(context: ActorContext, subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient' }, action: import('@clinmesh/contracts/clinical-prompt-context').ClinicalPromptActionContext): boolean
  registryForSubject?(context: ActorContext, subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient' }): CdsDiseasePackRegistryPort
  registryForContext?(context: ActorContext): CdsDiseasePackRegistryPort
  activeRuntimeSummaryForSubject(
    context: ActorContext,
    subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient'; readonly patientId: string },
    asOf: string,
    precomputedLedger?: ClinicalFactLedger,
    currentBindings?: boolean,
  ): CdsActiveRuntimeSummary
  resolvePatientEncounterMap(
    context: ActorContext,
    patientId: string,
  ): Record<string, string>
}

export interface CdsFactLedgerPort {
  canMemoizePreviewReads?(): boolean
  buildInternalLedger(
    context: ActorContext,
    subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient'; readonly patientId: string },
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

export interface CdsGuidelineTopicPort {
  listTopicDefinitions(registry?: CdsDiseasePackRegistryPort): readonly GuidelineTopicDefinition[]
  getTopicDefinition(topicId: GuidelineTopicId, registry?: CdsDiseasePackRegistryPort): GuidelineTopicDefinition
  collectActivePackTopicIds(
    activeRuntime: {
      readonly allowedPackTopicIds: readonly string[]
      readonly entries?: ReadonlyArray<{ readonly activationStatus: string; readonly currentStageId: string | null; readonly packId: string }>
    } | undefined,
    registry?: CdsDiseasePackRegistryPort,
  ): GuidelineTopicId[]
  readTopicSource(
    topicId: GuidelineTopicId,
    options?: {
      readonly population?: GuidelinePatientPopulation | undefined
      readonly registry?: CdsDiseasePackRegistryPort | undefined
    },
  ): GuidelineTopicSourceReadResult
  extractSupplementaryIndicators(options: {
    readonly caseId: string
    readonly context: RepositoryContext
    readonly encounterId?: string | undefined
    readonly ineligibleObservationIds?: ReadonlySet<string> | undefined
    readonly inpatient?: { readonly actor: ActorContext; readonly data: CdsInpatientDataPort } | undefined
    readonly isArchivedCutoff?: boolean | undefined
    readonly patientId?: string | undefined
    readonly referenceCutoffIso?: string | undefined
  }): SupplementaryClinicalIndicators
}

export interface CdsReadInpatientQualityInput {
  readonly admissionId: string
  readonly catalogItemId?: string | undefined
  readonly doseText?: string | undefined
  readonly frequencyCode?: string | undefined
  readonly gate: 'inpatient-order' | 'inpatient-pci-plan' | 'inpatient-discharge'
}

export interface CdsReadOutpatientQualityInput {
  readonly encounterId: string
  readonly gate: 'outpatient-prescription' | 'outpatient-completion'
}

export interface CdsPort {
  readonly guidelineTopics: CdsGuidelineTopicPort
  setDiseasePacks(diseasePacks: CdsDiseasePackRuntimePort): void
  readOutpatientClinicalScores(context: ActorContext, caseId: string): ClinicalScoreBundle
  readOutpatientGuidelineTopics(context: ActorContext, caseId: string, topicId?: GuidelineTopicId): Promise<GuidelineTopicBundle>
  readOutpatientGuidelineSourcePdf(
    context: ActorContext,
    caseId: string,
    sourceId: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly sourceId: string; readonly title: string }>
  readOutpatientBedsideQuestionnaire(context: ActorContext, caseId: string): BedsideQuestionnaireState
  recordOutpatientBedsideQuestionnaire(
    context: ActorContext,
    input: OutpatientBedsideQuestionnaireRecordInput,
    idempotencyKey: string,
  ): CommandResponse<BedsideQuestionnaireState>
  recordOutpatientRiskAssessment(input: {
    readonly context: ActorContext
    readonly encounterId: string
    readonly expectedVersions: Record<string, string>
    readonly idempotencyKey: string
    readonly payload: OutpatientRiskAssessmentInput
  }): CommandResponse<OutpatientRiskAssessmentData>
  previewOutpatientClinicalQuality(context: ActorContext, input: CdsReadOutpatientQualityInput): ClinicalQualityCheck
  readOutpatientClinicalQuality(context: ActorContext, input: CdsReadOutpatientQualityInput): ClinicalQualityCheck
  outpatientClinicalScoreSnapshot(
    context: ActorContext,
    caseId: string,
    referenceCutoffIso?: string,
    enforceAsOfCutoff?: boolean,
  ): ClinicalScoreBundle
  inpatientClinicalScoreSnapshot(
    context: ActorContext,
    admissionId: string,
    referenceTimeIso?: string,
    enforceAsOfCutoff?: boolean,
  ): ClinicalScoreBundle
  evaluateOutpatientPrescriptionQuality(
    context: ActorContext,
    input: {
      readonly caseId?: string | undefined
      readonly patientId?: string | undefined
      readonly diagnosisCodes?: readonly string[] | undefined
      readonly activeMedications?: readonly QualityMedication[] | undefined
      readonly medications: readonly QualityMedicationCandidate[]
    },
  ): ClinicalQualityCheck
  evaluateOutpatientCompletionQuality(
    context: ActorContext,
    input: {
      readonly caseId: string
      readonly encounterId: string
    },
  ): ClinicalQualityCheck
  hasUndismissedHighRiskBlockingPrompts?(context: ActorContext, caseId: string): boolean
  evaluateInpatientOrderQuality(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly patientId: string
      readonly medication: QualityMedicationCandidate
      readonly active: readonly QualityMedication[]
      readonly skipRenal?: boolean | undefined
    },
  ): ClinicalQualityCheck
  evaluateInpatientDischargeQuality(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly patientId: string
      readonly cutoff: string
      readonly issueEventId?: string | undefined
    },
  ): ClinicalQualityCheck
  evaluateInpatientPciPlanQuality(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly requestId?: string | undefined
      readonly reportReferences?: readonly string[] | undefined
    },
  ): ClinicalQualityCheck
  checkOrderIndication(input: {
    readonly asOf: string
    readonly candidateCodes?: readonly string[] | undefined
    readonly catalogItemId?: string | undefined
    readonly context: ActorContext
    readonly gate: ClinicalQualityGate
    readonly itemCode: string
    readonly orderDisplay?: string | undefined
    readonly orderKind: OrderIndicationOrderKind
    readonly subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient'; readonly patientId: string }
  }): ClinicalQualityCheck
  mergeChecks(base: ClinicalQualityCheck, extra: ClinicalQualityCheck): ClinicalQualityCheck
  enforceOrderIndication(
    context: ActorContext,
    input: {
      readonly asOf: string
      readonly candidateCodes?: readonly string[] | undefined
      readonly catalogItemId?: string | undefined
      readonly clinicalOverride?: ClinicalOverrideInput | undefined
      readonly gate: ClinicalQualityGate
      readonly itemCode: string
      readonly operation: string
      readonly orderDisplay?: string | undefined
      readonly orderKind: OrderIndicationOrderKind
      readonly subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient'; readonly patientId: string }
      readonly subjectReference: string
    },
  ): {
    effects: CommandEffect[]
    pendingIndications?: ClinicalQualityPendingIndication[]
    receipt?: ClinicalQualityReceipt
  }
  readInpatientClinicalScores(context: ActorContext, admissionId: string): ClinicalScoreBundle
  readInpatientGuidelineTopics(context: ActorContext, admissionId: string, topicId?: GuidelineTopicId): GuidelineTopicBundle
  readInpatientBedsideQuestionnaire(context: ActorContext, admissionId: string): BedsideQuestionnaireState
  recordInpatientBedsideQuestionnaire(
    context: ActorContext,
    input: InpatientBedsideQuestionnaireRecordInput,
    idempotencyKey: string,
  ): CommandResponse<BedsideQuestionnaireState>
  recordInpatientVitalSigns(
    context: ActorContext,
    input: InpatientVitalSignsInput,
    idempotencyKey: string,
  ): CommandResponse<InpatientFullClinicalData>
  recordInpatientRiskAssessment(
    context: ActorContext,
    input: InpatientRiskAssessmentInput,
    idempotencyKey: string,
  ): CommandResponse<InpatientFullClinicalData>
  previewInpatientClinicalQuality(context: ActorContext, input: CdsReadInpatientQualityInput): ClinicalQualityCheck
  readInpatientClinicalQuality(context: ActorContext, input: CdsReadInpatientQualityInput): ClinicalQualityCheck
  satisfiedBedsideCodes(context: RepositoryContext, subjectId: string, cutoffIso?: string): string[]
  latestRiskAssessment(context: RepositoryContext, caseId: string, cutoffIso?: string): ClinicalRiskAssessmentRecord
  latestInpatientVitalSigns(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientVitalSignsRecord | undefined
  latestInpatientVitalSignsWithWeight(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientVitalSignsRecord | undefined
  medicationSafety(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    catalogItemId: string,
  ): MedicationSafetyRule | undefined
  medicationClasses(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    catalogItemId: string,
  ): string[]
  inpatientSafetyDose(configJson: string, doseText: string | undefined, doseQuantity?: number): string | undefined
  enforceClinicalQuality(
    context: ActorContext,
    input: {
      readonly check: ClinicalQualityCheck
      readonly operation: string
      readonly override?: ClinicalOverrideInput | undefined
      readonly patientId: string
      readonly subjectReference: string
    },
  ): {
    effects: CommandEffect[]
    pendingIndications?: ClinicalQualityPendingIndication[]
    receipt?: ClinicalQualityReceipt
  }
  attachAdviceHost?(host: AdviceHost): void
  readAdviceHistory(context: ActorContext, caseId: string): {
    adviceHistory: NonNullable<ClinicalPromptBundle['adviceHistory']>
    adviceRuns: NonNullable<ClinicalPromptBundle['adviceRun']>[]
  }
  readOutpatientClinicalPrompts(
    context: ActorContext,
    caseId: string,
    query: Record<string, string>,
  ): Promise<ClinicalPromptBundle>
  dismissOutpatientClinicalPrompt(
    context: ActorContext,
    input: z.infer<typeof clinicalPromptDismissReplayBodySchema> & { cardId: string; caseId: string },
    idempotencyKey: string,
  ): CommandResponse<ClinicalPromptCard>
  readInpatientClinicalPrompts(
    context: ActorContext,
    admissionId: string,
    query: Record<string, string>,
  ): Promise<ClinicalPromptBundle>
  dismissInpatientClinicalPrompt(
    context: ActorContext,
    input: z.infer<typeof clinicalPromptDismissReplayBodySchema> & { admissionId: string; cardId: string },
    idempotencyKey: string,
  ): CommandResponse<ClinicalPromptCard>
}

export const CDS_PORT = createPortToken<CdsPort>('cds.service', {
  owner: 'cds',
  description: 'Clinical Decision Support: clinical risk scoring, clinical quality gates, overrides, and deterministic guideline topics',
})

export const CDS_GUIDELINE_TOPIC_PORT = createPortToken<CdsGuidelineTopicPort>('cds.guideline-topics', {
  owner: 'cds',
  description: 'Deterministic offline clinical guideline topic registry and fixed-reference evidence reader',
})

export interface CdsDiagnosticsPeerPort {
  listLaboratoryReportRevisions(context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>): Array<{
    readonly diagnosticReportId: string
    readonly revisionOfDiagnosticReportId: string
  }>
  readExaminationReportIssuedAt(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    diagnosticReportId: string,
  ): string | undefined
  listCaseEcgExaminationReports(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
    options?: { readonly excludeSuperseded?: boolean },
  ): Array<{
    readonly authoredAt: string | null
    readonly contentJson: string
    readonly diagnosticReportId: string
    readonly issuedAt: string | null
  }>
  listCaseExaminationReports(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): Array<{
    readonly contentJson: string
    readonly diagnosticReportId: string
    readonly examCode: ExaminationServiceSnapshot['examCode']
  }>
  listCaseActiveLaboratoryReports(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): Array<{
    readonly diagnosticReportId: string
    readonly reportTime: string | null
  }>
}

export interface CdsPharmacyPeerPort {
  readOutpatientPrescriptionDraftItems(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): Array<{ readonly catalogItemId: string; readonly doseText?: string | undefined; readonly frequencyCode?: string | undefined }>
  readActiveOutpatientPrescriptionItems?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): Array<{
    readonly catalogItemId: string
    readonly external: boolean
    readonly doseText: string
    readonly frequencyCode: string
  }>
  readLocalPrescriptionMetaByMedicationRequestId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): Map<string, { readonly courseDurationMs: number; readonly prescriptionStatus: string }>
  listWithdrawnPrescriptionMedicationRequestIds(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  ): Set<string>
  listCompletedInpatientMedicationExecutions(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): Array<{ readonly administrationId: string | null; readonly scheduledFor: string }>
  listActiveExecutedInpatientMedicationOrders(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): Array<{ readonly catalogItemId: string; readonly display: string; readonly orderId: string; readonly version: number }>
  listInpatientMedicationOrdersWithExecutionsByAdmissionIds(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionIds: readonly string[],
  ): Array<{
    readonly admissionId: string
    readonly catalogItemId: string
    readonly completedExecutions: Array<{ readonly administrationId: string | null; readonly scheduledFor: string }>
    readonly display: string
    readonly orderId: string
    readonly signedAt: string
    readonly state: string
    readonly stoppedAt: string | null
    readonly version: number
  }>
  listLongTermInpatientMedicationsBeforeCutoff(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
    cutoff: string,
    includeStoppedAfterCutoff: boolean,
  ): Array<{ readonly catalogItemId: string; readonly orderId: string; readonly stoppedAt: string | null }>
}

export interface CdsOutpatientPeerPort extends CdsOutpatientDataPort {
  readOutpatientTriageChiefComplaint(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): { readonly chiefComplaint: string; readonly observationId: string | null; readonly observationVersion: string | null } | undefined
  findOutpatientCaseByEncounter(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    encounterId: string,
  ): { readonly case_id: string; readonly encounter_id: string; readonly patient_id: string } | undefined
  readBoundComplaint?(context: ActorContext, caseId: string, concept: string): Pick<ChestPainAssessment, 'sessionId' | 'respondent' | 'complaint' | 'interview'> | undefined
  findOutpatientCaseById(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): { readonly encounter_id: string; readonly patient_id: string } | undefined
}

export interface CdsInpatientPeerPort extends CdsInpatientDataPort {
  listAdmissionIdsForPatient(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): readonly string[]
  findInpatientAdmissionBasic(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): { readonly admission_id: string; readonly patient_id: string } | undefined
  readonly promptCardsHost?: ClinicalPromptCardInpatientHost | undefined
}

export const CDS_DIAGNOSTICS_PEER_PORT = createPortToken<CdsDiagnosticsPeerPort>(
  'cds.diagnostics-peer',
  { owner: 'cds', description: 'Consumer-defined diagnostics clinical data port implemented by diagnostics' },
)

export const CDS_PHARMACY_PEER_PORT = createPortToken<CdsPharmacyPeerPort>(
  'cds.pharmacy-peer',
  { owner: 'cds', description: 'Consumer-defined pharmacy clinical data port implemented by pharmacy' },
)

export const CDS_OUTPATIENT_PEER_PORT = createPortToken<CdsOutpatientPeerPort>(
  'cds.outpatient-peer',
  { owner: 'cds', description: 'Consumer-defined outpatient clinical data port implemented by outpatient' },
)

export const CDS_INPATIENT_PEER_PORT = createPortToken<CdsInpatientPeerPort>(
  'cds.inpatient-peer',
  { owner: 'cds', description: 'Consumer-defined inpatient clinical data port implemented by inpatient' },
)
