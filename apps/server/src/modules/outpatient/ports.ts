import type {
  DoctorCaseHistoryDetail,
  DoctorCaseHistoryDetailInput,
  DoctorCaseHistoryInput,
  doctorCaseHistorySchema,
  doctorCompletedHistoryDetailSchema,
  doctorInpatientHistoryRecordSchema,
  doctorVisibleHistoryDetailSchema,
} from '@clinmesh/contracts/agent'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { PrevisitSummary } from '@clinmesh/contracts/previsit-summary'
import type {
  ConfirmDoctorPreparationRequest,
  confirmDoctorPreparationResponseSchema,
  DoctorRecommendationKind,
} from '@clinmesh/contracts/doctor-recommendations'
import type { FhirResource } from '@clinmesh/contracts/fhir'
import type { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import type {
  cancelClinicalDocumentSignResponseSchema,
  caseImagingServiceCatalogSchema,
  caseLaboratoryCatalogSearchSchema,
  casePathologyServiceCatalogSchema,
  ClinicalCatalog,
  ClinicalDocumentContent,
  clinicalDocumentAgentFactSchema,
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentRevisionResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  clinicalSignPreviewResponseSchema,
  clinicalSignResponseSchema,
  completeHospitalServiceResponseSchema,
  confirmClinicalVisitKindRequestSchema,
  confirmClinicalVisitKindResponseSchema,
  confirmDiagnosisResponseSchema,
  consultationReplyAttemptSchema,
  consultationReplyErrorCodeSchema,
  createPatientResponseSchema,
  DiagnosisDraftEntry,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  doctorCompletedCaseDetailSchema,
  doctorCompletedCaseListSchema,
  DoctorQueueView,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  firstVisitDraftResponseSchema,
  orderHospitalServiceResponseSchema,
  PatientSummary,
  PrescriptionConflictReason,
  registrationCatalogSchema,
  registrationResponseSchema,
  revisitDraftResponseSchema,
  serviceCatalogSearchSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import type { ReferenceConcept, ReferenceMedicationCatalogItem } from '@clinmesh/contracts/reference-data'
import type {
  PatientPersonaRevision,
  PatientPersonaRevisionContent,
  SyntheticCaseInstance,
  SyntheticPatientProfile,
} from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import {
  createPortToken,
  defineDomainEvent,
  type ActorContext,
  type CommandEffect,
  type CommandResponse,
  type CommandTransaction,
  type DomainEventBus,
  type RepositoryContext,
} from '../../kernel/index.ts'
import type {
  PrevisitAssistInput,
  PrevisitAssistResponse,
  PrevisitAttachmentKind,
  PrevisitAttachmentMimeType,
  PrevisitAttachmentRef,
  PrevisitIntakeSubmitInput,
  PrevisitIntakeView,
  PrevisitRecognitionInput,
  PrevisitRecognitionResult,
  PrevisitRecognized,
} from '@clinmesh/contracts/patient-channel'
import type { ModelUsageContext } from '@clinmesh/contracts/model-usage'
import type {
  PatientChannelResolvedSubject,
  PatientChannelSession,
  PatientChannelTarget,
} from '../identity/ports.ts'
import type { DoctorRecommendationMedicationCatalogItem } from '../pharmacy/ports.ts'
import { WorkflowError, type WorkflowErrorCode } from './domain/workflow-error.ts'
import type { ConsultationTurnDto } from './domain/outpatient-rules.ts'

export { WorkflowError, type WorkflowErrorCode }
export type { ConsultationTurnDto }

// ── Typed Domain Events ─────────────────────────────────────────────────────

export const outpatientRegistrationCreatedPayloadSchema = z.object({
  caseId: z.string().min(1),
  registrationId: z.string().min(1),
  registrationNumber: z.string().min(1),
  patientId: z.string().min(1),
  encounterId: z.string().min(1),
  departmentId: z.string().min(1),
  visitDate: z.string().min(1),
}).strict()

export const outpatientTriageRecordedPayloadSchema = z.object({
  caseId: z.string().min(1),
  encounterId: z.string().min(1),
  triageId: z.string().min(1),
  acuityCode: z.enum(['level-1', 'level-2', 'level-3', 'level-4']),
  doctorTaskId: z.string().min(1),
}).strict()

export const outpatientConsultationStartedPayloadSchema = z.object({
  caseId: z.string().min(1),
  encounterId: z.string().min(1),
  mode: z.enum(['first-visit', 'revisit']),
  practitionerRoleId: z.string().min(1),
}).strict()

export const outpatientDocumentSignedPayloadSchema = z.object({
  caseId: z.string().min(1),
  encounterId: z.string().min(1),
  documentId: z.string().min(1),
  compositionId: z.string().min(1),
  kind: z.enum(['structured', 'legacy', 'revision']),
  signedBy: z.string().min(1),
  signedAt: z.iso.datetime({ offset: true }),
}).strict()

export const outpatientDiagnosisConfirmedPayloadSchema = z.object({
  caseId: z.string().min(1),
  encounterId: z.string().min(1),
  confirmationId: z.string().min(1),
  revisionNumber: z.number().int().positive(),
  primaryDiagnosisCode: z.string().min(1),
  entryCount: z.number().int().positive(),
}).strict()

export const outpatientEncounterCompletedPayloadSchema = z.object({
  caseId: z.string().min(1),
  encounterId: z.string().min(1),
  completedAt: z.iso.datetime({ offset: true }),
  caseStatus: z.string().min(1),
  scenarioStatus: z.enum(['active', 'completed']),
}).strict()

export type OutpatientRegistrationCreatedPayload = z.infer<typeof outpatientRegistrationCreatedPayloadSchema>
export type OutpatientTriageRecordedPayload = z.infer<typeof outpatientTriageRecordedPayloadSchema>
export type OutpatientConsultationStartedPayload = z.infer<typeof outpatientConsultationStartedPayloadSchema>
export type OutpatientDocumentSignedPayload = z.infer<typeof outpatientDocumentSignedPayloadSchema>
export type OutpatientDiagnosisConfirmedPayload = z.infer<typeof outpatientDiagnosisConfirmedPayloadSchema>
export type OutpatientEncounterCompletedPayload = z.infer<typeof outpatientEncounterCompletedPayloadSchema>

export const OUTPATIENT_REGISTRATION_CREATED_EVENT = defineDomainEvent(
  'outpatient.registration.created',
  outpatientRegistrationCreatedPayloadSchema,
  { producerModuleId: 'outpatient' },
)

export const OUTPATIENT_TRIAGE_RECORDED_EVENT = defineDomainEvent(
  'outpatient.triage.recorded',
  outpatientTriageRecordedPayloadSchema,
  { producerModuleId: 'outpatient' },
)

export const OUTPATIENT_CONSULTATION_STARTED_EVENT = defineDomainEvent(
  'outpatient.consultation.started',
  outpatientConsultationStartedPayloadSchema,
  { producerModuleId: 'outpatient' },
)

export const OUTPATIENT_DOCUMENT_SIGNED_EVENT = defineDomainEvent(
  'outpatient.document.signed',
  outpatientDocumentSignedPayloadSchema,
  { producerModuleId: 'outpatient' },
)

export const OUTPATIENT_DIAGNOSIS_CONFIRMED_EVENT = defineDomainEvent(
  'outpatient.diagnosis.confirmed',
  outpatientDiagnosisConfirmedPayloadSchema,
  { producerModuleId: 'outpatient' },
)

export const OUTPATIENT_ENCOUNTER_COMPLETED_EVENT = defineDomainEvent(
  'outpatient.encounter.completed',
  outpatientEncounterCompletedPayloadSchema,
  { producerModuleId: 'outpatient' },
)

export const OUTPATIENT_DOMAIN_EVENTS = [
  OUTPATIENT_REGISTRATION_CREATED_EVENT,
  OUTPATIENT_TRIAGE_RECORDED_EVENT,
  OUTPATIENT_CONSULTATION_STARTED_EVENT,
  OUTPATIENT_DOCUMENT_SIGNED_EVENT,
  OUTPATIENT_DIAGNOSIS_CONFIRMED_EVENT,
  OUTPATIENT_ENCOUNTER_COMPLETED_EVENT,
] as const

// ── Narrow Catalog & External Context Ports ─────────────────────────────────

export interface OutpatientCatalogItemRow {
  code: string
  config_json?: string | undefined
  item_id: string
  name_en: string
  name_zh: string
  price_fen: number
  version: number
}

export interface OutpatientDiagnosisCatalogRow {
  code: string
  code_system: string
  item_id: string
  name_en: string
  name_zh: string
  version: number
}

export interface OutpatientHospitalServiceRow {
  code: string
  config_json: string
  name_en: string
  name_zh: string
  service_id: string
  version: number
}

export interface OutpatientCatalogPort {
  findActiveOutpatientItem(
    context: RepositoryContext,
    itemId: string,
    kind: 'department' | 'laboratory' | 'medication' | 'visit-type',
  ): OutpatientCatalogItemRow | undefined
  findOutpatientDepartmentCode(context: RepositoryContext, departmentId: string): string | undefined
  listActiveRegistrationItems(context: RepositoryContext): Array<{
    item_id: string
    kind: string
    name_en: string
    name_zh: string
    price_fen: number
    version: number
  }>
  listOutpatientItemsByKindAndIds(
    context: RepositoryContext,
    kind: 'department' | 'visit-type',
    ids: readonly string[],
  ): Map<string, { item_id: string; name_en: string; name_zh: string }>
  listActiveClinicalItems(context: RepositoryContext): Array<{
    code: string
    config_json: string
    item_id: string
    kind: 'laboratory' | 'medication'
    name_en: string
    name_zh: string
    price_fen: number
    version: number
  }>
  listActiveDiagnoses(context: RepositoryContext): OutpatientDiagnosisCatalogRow[]
  findActiveDiagnosisById(context: RepositoryContext, itemId: string): OutpatientDiagnosisCatalogRow | undefined
  findDiagnosisByIdAnyStatus(
    context: RepositoryContext,
    itemId: string,
  ): { code: string; code_system: string; item_id: string } | undefined
  findDiagnosisItemIdByCode(context: RepositoryContext, codeSystem: string, code: string): string | undefined
  searchGeneralHospitalServices(
    context: RepositoryContext,
    input: { page: number; pageSize: number; query?: string },
  ): { total: number; rows: OutpatientHospitalServiceRow[] }
  findActiveGeneralHospitalService(
    context: RepositoryContext,
    serviceId: string,
  ): { code: string; config_json: string; name_zh: string; service_id: string } | undefined
  diagnosisReferenceById(context: ActorContext, itemId: string): ReferenceConcept | undefined
  diagnosisReferenceByCode(
    context: ActorContext,
    codeSystem: string,
    code: string,
  ): ReferenceConcept | undefined
  medicationReferenceById?(
    context: ActorContext,
    productId: string,
  ): ReferenceMedicationCatalogItem | undefined
}

export interface SyntheticCaseReplayRecord {
  readonly brief_content_json: string
  readonly brief_revision: number
  readonly case_id: string
  readonly case_revision: number
  readonly demographics_json: string
  readonly department_id: string
  readonly identity_json: string
  readonly location_id: string
  readonly profile_id: string
  readonly profile_revision: number
  readonly visit_type_id: string
}

export interface SyntheticCaseInstanceRecord {
  readonly active_brief_revision: number | null
  readonly profile_id: string
  readonly profile_revision: number
  readonly revision: number
  readonly status: 'brief-pending' | 'brief-ready' | 'started' | 'completed' | 'retired'
}

export interface OutpatientCaseSourceBinding {
  readonly case_id: string
  readonly brief_revision: number
}

export interface OutpatientExternalContextPort {
  virtualTime(context: ActorContext): string
  assertCurrentWorkspaceContext(context: ActorContext): void
  assertActiveWorkspaceContext(context: ActorContext): void
  readWorkspaceContextStatus(context: ActorContext): 'active' | 'inactive' | 'superseded'
  allocateRegistrationNumber(visitDate: string): string
  runImmediateTransaction<T>(work: () => T): T
  runWithSavepoint<T>(name: string, work: () => T): T
  isInpatientCase(context: RepositoryContext, caseId: string): boolean
  hasPendingModelReplyWait(context: RepositoryContext, attemptId: string): boolean
  hasActiveInpatientWork(context: RepositoryContext): boolean
  markScenarioRunCompleted(context: ActorContext, now: string): boolean
  hasActiveInpatientAdmission(context: RepositoryContext, patientId: string): boolean
  readCasePersonaBinding(
    context: ActorContext,
    sourceCaseId: string,
  ): {
    readonly content: PatientPersonaRevisionContent
    readonly revision: number
    readonly syntheticCaseId: string
  } | undefined
  listDraftDeletionTraceRows(context: ActorContext): Array<{
    readonly trace_id: string
    readonly operation:
      | 'encounter.delete-prescription-draft'
      | 'examination-request.delete-draft'
      | 'imaging-request.delete-draft'
      | 'laboratory-request.delete-draft'
      | 'pathology-request.delete-draft'
    readonly effect_json: string
    readonly virtual_timestamp: string
  }>
  readOutpatientCaseSource(
    context: ActorContext,
    caseId: string,
    patientId?: string,
  ): OutpatientCaseSourceBinding | undefined
  readUniquePatientCaseSource(
    context: RepositoryContext,
    patientId: string,
  ): OutpatientCaseSourceBinding | undefined
  hasVisibleHistoryEntry(workspaceId: string, sourceCaseId: string, entryId: string): boolean
  listVisibleHistory(input: {
    workspaceId: string
    caseId: string
    page: number
    pageSize: number
  }): {
    items: Array<{
      clinicalDate: string
      sourceReference: string
      resourceType: string
      title: string
    }>
    page: number
    pageSize: number
    total: number
  }
  readVisibleHistoryDetail(
    workspaceId: string,
    sourceCaseId: string,
    entryId: string,
  ): {
    clinicalDate: string
    resourceType: string
    title: string
    resource: unknown
  } | undefined
  listVisibleHistoryDetails(
    workspaceId: string,
    sourceCaseId: string,
  ): Array<{
    clinicalDate: string
    resourceType: string
    title: string
    sourceReference: string
    resourceJson: string
  }>
  listInpatientHistoryItems(
    context: ActorContext,
    patientId: string,
  ): Array<{
    entryId: string
    clinicalDate: string
    source: 'local-completed'
    resourceType: string
    title: string
  }>
  readInpatientHistoryDetail(
    context: ActorContext,
    patientId: string,
    entryId: string,
  ): {
    source: 'local-completed'
    entryId: string
    clinicalDate: string
    title: string
    record: z.infer<typeof doctorInpatientHistoryRecordSchema>
  }
  listSyntheticCaseReplays(context: ActorContext): SyntheticCaseReplayRecord[]
  listPatientInsuranceDisplays(context: RepositoryContext, patientIds: readonly string[]): ReadonlyMap<string, string>
  findSyntheticCaseInstance(workspaceId: string, caseId: string): SyntheticCaseInstanceRecord | undefined
  hasSyntheticCaseMaterialization(workspaceId: string, caseId: string): boolean
  markSyntheticCaseStarted(input: {
    workspaceId: string
    caseId: string
    expectedCaseRevision: number
    briefRevision: number
    now: string
  }): boolean
  insertSyntheticPatientMaterialization(
    context: RepositoryContext,
    input: {
      profileId: string
      patientId: string
      profileRevision: number
      createdAt: string
    },
  ): void
  insertSyntheticCaseMaterialization(
    context: ActorContext,
    input: {
      caseId: string
      caseRevision: number
      profileId: string
      profileRevision: number
      briefRevision: number
      patientId: string
      outpatientCaseId: string
      registrationId: string
      encounterId: string
      queueTaskId: string
      createdAt: string
    },
  ): void
}

export interface OutpatientInvestigationCatalogOfferings {
  laboratory?: z.infer<typeof caseLaboratoryCatalogSearchSchema>
  imaging?: z.infer<typeof caseImagingServiceCatalogSchema>
  pathology?: z.infer<typeof casePathologyServiceCatalogSchema>
}

export interface OutpatientConsultationDialoguePort {
  ask(input: {
    context: ActorContext
    encounterId: string
    expectedConsultationVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    message: string
    llmHeaders: Headers
  }): Promise<unknown>
  retryReply(input: {
    context: ActorContext
    encounterId: string
    expectedConsultationVersion: number
    idempotencyKey: string
    llmHeaders: Headers
  }): Promise<unknown>
}

export type ConsultationReplyAttempt = {
  readonly attempt_id: string
  readonly doctor_turn_id: string
  readonly encounter_id: string
  readonly status: z.infer<typeof consultationReplyAttemptSchema.shape.status>
  readonly started_at: string
  readonly deadline_at: string
  readonly error_code: z.infer<typeof consultationReplyErrorCodeSchema> | null
}

// ── Public OutpatientPort ───────────────────────────────────────────────────

export interface OutpatientPort {
  attachEventBus(eventBus: DomainEventBus): void
  detachEventBus(): void
  attachConsultationDialogue(dialogue: OutpatientConsultationDialoguePort): void

  // Catalogs & Hospital Services
  registrationCatalog(context: ActorContext): z.infer<typeof registrationCatalogSchema>
  clinicalCatalog(context: ActorContext): ClinicalCatalog
  serviceCatalog(
    context: ActorContext,
    input: { page: number; pageSize: number; query?: string },
  ): z.infer<typeof serviceCatalogSearchSchema>
  orderHospitalService(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
    serviceId: string
  }): CommandResponse<z.infer<typeof orderHospitalServiceResponseSchema.shape.data>>
  completeHospitalService(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    serviceRequestId: string
  }): CommandResponse<z.infer<typeof completeHospitalServiceResponseSchema.shape.data>>

  // Registration & Patients
  registrationQueue(context: ActorContext, pageSize: number, page?: number): unknown
  createPatient(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    patient: {
      birthDate: string
      gender: 'female' | 'male' | 'other' | 'unknown'
      identifier: string
      name: string
    }
  }): CommandResponse<z.infer<typeof createPatientResponseSchema.shape.data>>
  searchPatients(input: {
    context: ActorContext
    page: number
    pageSize: number
    query: string
  }): { items: PatientSummary[]; page: number; pageSize: number; total: number }
  register(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    registration: {
      departmentId: string
      locationId: string
      patientId: string
      visitDate: string
      visitTypeId: string
    }
  }): CommandResponse<z.infer<typeof registrationResponseSchema.shape.data>>
  replaySyntheticCases(input: {
    fromContext: ActorContext
    toContext: ActorContext
    transaction: CommandTransaction
  }): void
  startSyntheticCase(input: {
    brief: PatientPersonaRevision
    context: ActorContext
    departmentId: string
    expectedCaseRevision: number
    idempotencyKey: string
    locationId: string
    profile: SyntheticPatientProfile
    syntheticCase: SyntheticCaseInstance
    visitDate: string
    visitTypeId: string
  }): CommandResponse<{
    encounterId: string
    outpatientCaseId: string
    patientId: string
    queueTaskId: string
    registrationId: string
    status: 'awaiting-triage'
    syntheticCaseId: string
  }>
  applyMaterializeSyntheticOutpatientVisit(
    transaction: CommandTransaction,
    input: {
      brief: PatientPersonaRevision
      context: ActorContext
      departmentId: string
      expectedCaseRevision: number
      locationId: string
      profile: SyntheticPatientProfile
      syntheticCase: SyntheticCaseInstance
      visitDate: string
      visitTypeId: string
    },
  ): {
    data: {
      encounterId: string
      outpatientCaseId: string
      patientId: string
      queueTaskId: string
      registrationId: string
      status: 'awaiting-triage'
      syntheticCaseId: string
    }
    effects: CommandEffect[]
  }
  applyStartSyntheticCase<Data>(
    transaction: CommandTransaction,
    input: {
      brief: PatientPersonaRevision
      context: ActorContext
      expectedCaseRevision: number
      profile: SyntheticPatientProfile
      syntheticCase: SyntheticCaseInstance
    },
    materialize: (transaction: CommandTransaction) => { data: Data; effects: CommandEffect[] },
  ): { data: Data; effects: CommandEffect[] }
  applyMaterializeSyntheticPatient(input: {
    caseId: string
    context: ActorContext
    profile: Pick<SyntheticPatientProfile, 'demographics' | 'identity' | 'profileId' | 'revision'>
    transaction: CommandTransaction
  }): FhirResource

  // Triage
  triageQueue(
    context: ActorContext,
    pageSize: number,
    status?: 'completed' | 'exception' | 'pending',
    page?: number,
  ): unknown
  recordTriage(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
    triage: {
      acuityCode: 'level-1' | 'level-2' | 'level-3' | 'level-4'
      bloodPressure: { diastolicMmHg: number; systolicMmHg: number }
      chiefComplaint: string
      heightCm?: number | undefined
      oxygenSaturationPct: number
      pulseBpm: number
      respirationBpm: number
      temperatureC: number
      weightKg?: number | undefined
    }
  }): CommandResponse<z.infer<typeof triageResponseSchema.shape.data>>

  // Doctor Workbench, Queue, History & Consultation
  doctorQueue(context: ActorContext, pageSize: number, page?: number, view?: DoctorQueueView): unknown
  doctorCaseDetail(context: ActorContext, caseId: string): z.infer<typeof doctorCaseDetailSchema>
  doctorRecommendationCase(
    context: ActorContext,
    caseId: string,
    inactiveReason?: PrescriptionConflictReason,
  ): z.infer<typeof doctorCaseDetailSchema>
  doctorRecommendationMedications(context: ActorContext): DoctorRecommendationMedicationCatalogItem[]
  doctorCompletedCases(context: ActorContext, filters: {
    completedFrom?: string | undefined
    completedTo?: string | undefined
    diagnosisCatalogItemId?: string | undefined
    page: number
    pageSize: number
    patientId?: string | undefined
  }): z.infer<typeof doctorCompletedCaseListSchema>
  doctorCompletedCaseDetail(context: ActorContext, caseId: string): z.infer<typeof doctorCompletedCaseDetailSchema>
  doctorCaseHistory(
    context: ActorContext,
    currentCaseId: string,
    input: DoctorCaseHistoryInput,
  ): z.infer<typeof doctorCaseHistorySchema>
  doctorCaseHistoryDetail(
    context: ActorContext,
    currentCaseId: string,
    input: DoctorCaseHistoryDetailInput,
  ): z.infer<typeof doctorCompletedHistoryDetailSchema> | z.infer<typeof doctorVisibleHistoryDetailSchema>
  doctorRecommendationHistory(context: ActorContext, currentCaseId: string): DoctorCaseHistoryDetail[]
  previsitSummary(context: ActorContext, caseId: string): PrevisitSummary
  previsitAttachment?(context: ActorContext, caseId: string, attachmentId: string): PrevisitAttachmentBinary
  startFirstVisit(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<{ encounterVersion: string; status: 'first-visit'; taskVersion: string }>
  startRevisit(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<{ encounterVersion: string; status: 'revisit-draft'; taskVersion: string }>
  authorizeConsultation(context: ActorContext, encounterId: string, doctorSequence?: number): string
  casePersonaBinding(
    context: ActorContext,
    caseId: string,
  ): {
    content: PatientPersonaRevisionContent
    revision: number
    syntheticCaseId: string
  } | undefined
  caseIdByEncounter(context: ActorContext, encounterId: string): string
  appendDoctorConsultationTurn(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    expectedConsultationVersion: number
    idempotencyKey: string
    message: string
  }): CommandResponse<{
    caseId: string
    consultationVersion: number
    turn: ConsultationTurnDto
  }>
  appendPatientConsultationTurn(input: {
    context: ActorContext
    encounterId: string
    doctorSequence: number
    idempotencyKey: string
    message: string
    personaRevision: number
  }): CommandResponse<{
    caseId: string
    consultationVersion: number
    turn: ConsultationTurnDto
  }>
  patientTurnAfter(
    context: ActorContext,
    encounterId: string,
    doctorSequence: number,
  ): { consultationVersion: number; turn: ConsultationTurnDto } | undefined
  lastUnansweredDoctorTurn(context: ActorContext, encounterId: string): {
    caseId: string
    consultationVersion: number
    turn: ConsultationTurnDto
  } | undefined
  askConsultationQuestion(input: {
    context: ActorContext
    encounterId: string
    expectedConsultationVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    message: string
    llmHeaders: Headers
  }): Promise<unknown>
  retryConsultationReply(input: {
    context: ActorContext
    encounterId: string
    expectedConsultationVersion: number
    idempotencyKey: string
    llmHeaders: Headers
  }): Promise<unknown>

  // Diagnosis
  saveDiagnosisDraft(input: {
    context: ActorContext
    encounterId: string
    entries: DiagnosisDraftEntry[]
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof diagnosisDraftResponseSchema.shape.data>>
  confirmDiagnosis(input: {
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof confirmDiagnosisResponseSchema.shape.data>>

  // Clinical Documents & Encounter Completion (7-Point Gate)
  encounterCompletionPreview(context: ActorContext, encounterId: string): z.infer<typeof encounterCompletionPreviewSchema>
  completeEncounter(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof encounterCompletionResponseSchema.shape.data>>
  saveFirstVisitDraft(input: {
    context: ActorContext
    draft: { assessment: string; expectedDraftVersion: number; historyOfPresentIllness: string }
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof firstVisitDraftResponseSchema.shape.data>>
  saveClinicalDocumentDraft(input: {
    context: ActorContext
    document: ClinicalDocumentContent
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    agentGenerated?: boolean
    agentFacts?: z.infer<typeof clinicalDocumentAgentFactSchema>[]
  }): CommandResponse<z.infer<typeof clinicalDocumentDraftResponseSchema.shape.data>>
  confirmClinicalVisitKind(input: {
    context: ActorContext
    encounterId: string
    request: z.infer<typeof confirmClinicalVisitKindRequestSchema>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof confirmClinicalVisitKindResponseSchema.shape.data>>
  previewStructuredClinicalDocumentSign(input: {
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof clinicalDocumentSignPreviewResponseSchema.shape.data>>
  signStructuredClinicalDocument(input: {
    commitToken: string
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
    previewId: string
  }): CommandResponse<z.infer<typeof clinicalDocumentSignResponseSchema.shape.data>>
  cancelStructuredClinicalDocumentSign(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
    previewId: string
  }): CommandResponse<z.infer<typeof cancelClinicalDocumentSignResponseSchema.shape.data>>
  saveRevisitDraft(input: {
    context: ActorContext
    draft: {
      diagnosis: { code: string; display: string }
      document: { assessment: string; plan: string }
      expectedVersions: { documentDraft: number; prescription: number; revisitDraft: number }
      medications: Array<{
        catalogItemId: string
        doseText: string
        frequencyCode: string
        quantity: number
        routeCode: z.infer<typeof medicationRouteSchema>
      }>
    }
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof revisitDraftResponseSchema.shape.data>>
  previewClinicalSign(input: {
    context: ActorContext
    encounterId: string
    expectedDraftVersions: { documentDraft: number; prescription: number; revisitDraft: number }
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof clinicalSignPreviewResponseSchema.shape.data>>
  signAndComplete(input: {
    commitToken: string
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
    previewId: string
  }): CommandResponse<z.infer<typeof clinicalSignResponseSchema.shape.data>>
  reviseClinicalDocument(input: {
    compositionId: string
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reason: string
    revision: { assessment: string; plan: string } | { document: ClinicalDocumentContent }
  }): CommandResponse<z.infer<typeof clinicalDocumentRevisionResponseSchema.shape.data>>

  // Doctor Recommendations Batch Confirmation & Receipts
  confirmDoctorRecommendations(
    context: ActorContext,
    caseId: string,
    kind: DoctorRecommendationKind,
    request: ConfirmDoctorPreparationRequest,
    idempotencyKey: string,
  ): Promise<CommandResponse<z.infer<typeof confirmDoctorPreparationResponseSchema.shape.data>>>
  doctorRecommendationsConfirmationReceipt(
    context: ActorContext,
    caseId: string,
    kind: DoctorRecommendationKind,
    idempotencyKey: string,
  ): z.infer<typeof confirmDoctorPreparationResponseSchema>

  // Cross-cutting outpatient helpers exposed for runtime/legacy adapters & inpatient referral checks
  completeScenarioIfReady(
    context: ActorContext,
    now?: string,
  ): { status: 'active' | 'completed'; effects: CommandEffect[] }
  findResponsibleEncounterPatientId(
    context: RepositoryContext,
    encounterId: string,
    practitionerRoleId: string,
  ): string | undefined
  listResponsibleEncounterIds(
    context: RepositoryContext,
    practitionerRoleId: string,
  ): Set<string>
  findEncounterDepartmentId(
    context: RepositoryContext,
    encounterId: string,
  ): string | undefined
  readonly previsit?: OutpatientPrevisitChannelPort | undefined
  findPrevisitRegistration?(
    target: PatientChannelTarget,
  ): Omit<PatientChannelResolvedSubject, 'canIssue'> | undefined
}

export interface PrevisitPackQuestionSpec {
  readonly code: string
  readonly labelZh: string
  readonly valueType: 'boolean' | 'number' | 'enum' | 'text'
  readonly options?: readonly string[]
  readonly unit?: string
}

export interface PrevisitDiseasePackContextItem {
  readonly packId: string
  readonly titleZh: string
  readonly specialty: string
  readonly packType: 'full' | 'recognition'
  readonly matchSource: 'prior-history' | 'chief-complaint' | 'department'
  readonly matchReasonZh: string
  readonly preloadConceptCodes: readonly string[]
  readonly questionnaireItems: readonly PrevisitPackQuestionSpec[]
  readonly redFlagHints: readonly string[]
}

export interface PrevisitClinicalContextSnapshot {
  readonly hasPriorVisits: boolean
  readonly priorVisitCount: number
  readonly priorSignalTags: readonly string[]
  readonly triageChiefComplaint?: string
  readonly activePacks: readonly PrevisitDiseasePackContextItem[]
}

export interface PrevisitClinicalContextPort {
  resolveContext(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly patientId: string
    readonly caseId: string
    readonly departmentId: string
    readonly complaintText: string
  }): PrevisitClinicalContextSnapshot
}

export interface PrevisitToolTurn {
  readonly systemPrompt: string
  readonly userPayload: object
  readonly signal: AbortSignal
  readonly usageContext: ModelUsageContext
  readonly cacheRetention?: 'none' | 'short' | undefined
  readonly tools: readonly { name: string; description: string; parameters: object }[]
  readonly execute: (name: string, args: unknown) => { result: object; terminal?: boolean; error?: boolean }
  readonly onPreview?: ((text: string) => void) | undefined
  readonly onCall?: ((call: import('@clinmesh/contracts/agent-sessions').ModelCallDetail) => void) | undefined
}

export type PrevisitToolRunner = (turn: PrevisitToolTurn) => Promise<string>

export interface PrevisitAiPort {
  // Bind one provider for the entire loop. Legacy injected JSON adapters omit this port.
  bindToolRunner?(workspaceId: string, sessionId: string): PrevisitToolRunner | undefined
  completeJson(input: {
    readonly onCall?: (call: import('@clinmesh/contracts/agent-sessions').ModelCallDetail) => void
    readonly sessionId?: string
    readonly jsonSchema: Record<string, unknown>
    readonly schemaName: 'previsit_intake_assist'
    readonly onPartialJson?: (snapshot: unknown) => void
    readonly systemPrompt: string
    readonly userPayload: unknown
    readonly signal?: AbortSignal
    readonly validationFeedback?: () => string
    readonly validate: (value: unknown) => boolean
    readonly usageContext: ModelUsageContext
  }): Promise<{ readonly content: string; readonly model: string } | undefined>
}

export interface PrevisitVisionPort {
  allows(attachment: Pick<PrevisitAttachmentBinary, 'ref' | 'mimeType'>): boolean
  recognize(input: {
    readonly sessionId?: string
    readonly attachment: PrevisitAttachmentBinary
    readonly usageContext: ModelUsageContext
    readonly assertCurrent: () => void
    readonly signal: AbortSignal
    readonly parse: (raw: string) => PrevisitRecognized | undefined
  }): Promise<PrevisitRecognitionResult>
}

export interface PrevisitAttachmentBinary {
  readonly visionAllowed?: boolean
  readonly ref: PrevisitAttachmentRef
  readonly mimeType: PrevisitAttachmentMimeType
  readonly bytes: Uint8Array
}

export interface PrevisitAttachmentUploadInput {
  readonly kind: PrevisitAttachmentKind
  readonly label?: string | undefined
  readonly bytes: Uint8Array
}

export interface PrevisitAttachmentStorePort {
  save(input: {
    readonly sessionId: string
    readonly attachmentId: string
    readonly mimeType: PrevisitAttachmentMimeType
    readonly bytes: Uint8Array
  }): void
  read(input: {
    readonly sessionId: string
    readonly attachmentId: string
    readonly mimeType: PrevisitAttachmentMimeType
  }): Uint8Array | undefined
  remove(input: {
    readonly sessionId: string
    readonly attachmentId: string
    readonly mimeType: PrevisitAttachmentMimeType
  }): void
}

export interface PrevisitAssistStream {
  readonly signal: AbortSignal
  readonly onPreview: (text: string) => void
}

export interface OutpatientPrevisitChannelPort {
  readonly chat: {
    list(actor: ActorContext, query: string): unknown
    read(actor: ActorContext, id: string, callId?: string): unknown
  }
  visionAllowedAttachmentIds(view: PrevisitIntakeView): string[]
  read(session: PatientChannelSession): PrevisitIntakeView
  write(session: PatientChannelSession, input: PrevisitIntakeSubmitInput): PrevisitIntakeView
  assist(session: PatientChannelSession, input: PrevisitAssistInput, stream?: PrevisitAssistStream, onFinal?: (result: PrevisitAssistResponse) => void): Promise<PrevisitAssistResponse>
  recognizeAttachment(
    session: PatientChannelSession,
    input: PrevisitRecognitionInput,
    reauthenticate: () => PatientChannelSession,
    signal: AbortSignal,
  ): Promise<PrevisitRecognitionResult>
  uploadAttachment(session: PatientChannelSession, input: PrevisitAttachmentUploadInput): PrevisitIntakeView
  readAttachment(session: PatientChannelSession, attachmentId: string): PrevisitAttachmentBinary
  deleteAttachment(session: PatientChannelSession, attachmentId: string): PrevisitIntakeView
  cleanupTrialSession?(sessionId: string): void
}

export const OUTPATIENT_PORT = createPortToken<OutpatientPort>('outpatient.service', {
  owner: 'outpatient',
  description: 'Outpatient registration, triage, doctor workbench, consultation turns, structured clinical documents, diagnoses, 7-point encounter completion gate, and doctor recommendations',
})
