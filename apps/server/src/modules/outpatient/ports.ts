import type { IntakeSuggestion } from './domain/previsit.ts'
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
import type { FhirResource } from '@clinmesh/contracts/fhir'
import type { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import type {
  cancelClinicalDocumentSignResponseSchema,
  caseImagingServiceCatalogSchema,
  caseLaboratoryCatalogSearchSchema,
  casePathologyServiceCatalogSchema,
  ClinicalCatalog,
  ClinicalDocumentContent,
  ClinicalDocumentOriginSnapshot,
  clinicalDocumentAgentFactSchema,
  clinicalDocumentDraftContentSchema,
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
  DirectIntakeInitialStatus,
  DirectIntakeInput,
  directIntakeResponseSchema,
  DirectIntakeSource,
  DoctorCaseDetail,
  doctorCaseDetailSchema,
  doctorCompletedCaseDetailSchema,
  doctorCompletedCaseListSchema,
  DoctorQueueView,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  firstVisitDraftResponseSchema,
  orderHospitalServiceResponseSchema,
  PatientSummary,
  registrationCatalogSchema,
  registrationResponseSchema,
  revisitDraftResponseSchema,
  serviceCatalogSearchSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import type { IntakeInput, IntakeView } from '@clinmesh/contracts/patient-channel'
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
  type ActorContext,
  type CommandEffect,
  type CommandResponse,
  type CommandTransaction,
  type InTransactionHookTransactionView,
  type RepositoryContext,
} from '../../kernel/index.ts'
import type { PatientChannelSession } from '../identity/ports.ts'
import type { DoctorRecommendationMedicationCatalogItem } from '../pharmacy/ports.ts'
import { WorkflowError, type WorkflowErrorCode } from './domain/workflow-error.ts'
import { resolveChangesetDiagnosisSetPrimaryState, type ConsultationTurnDto } from './domain/outpatient-rules.ts'

export { resolveChangesetDiagnosisSetPrimaryState, WorkflowError, type WorkflowErrorCode }
export type { ConsultationTurnDto }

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
  listActiveOutpatientItemsByKindAndIds(
    context: RepositoryContext,
    kind: 'department' | 'laboratory' | 'medication' | 'visit-type',
    ids: readonly string[],
  ): Map<string, OutpatientCatalogItemRow>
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
  registerOutpatientRequestContext(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    input: { readonly caseId: string; readonly patientId: string; readonly encounterId: string },
  ): void
  runImmediateTransaction<T>(work: () => T): T
  runWithSavepoint<T>(name: string, work: () => T): T
  isInpatientCase(context: RepositoryContext, caseId: string): boolean
  hasPendingModelReplyWait(context: RepositoryContext, attemptId: string): boolean
  hasActiveInpatientWork(context: RepositoryContext): boolean
  markScenarioRunCompleted(context: ActorContext, now: string): boolean
  hasActiveInpatientAdmission(context: RepositoryContext, patientId: string): boolean
  readCasePersonaBinding(
    context: RepositoryContext,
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
    context: RepositoryContext,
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
  listArchivedDoctorQueueCaseIds?(context: ActorContext): readonly string[]
  findSyntheticCaseInstance(workspaceId: string, caseId: string): SyntheticCaseInstanceRecord | undefined
  hasSyntheticCaseMaterialization(workspaceId: string, caseId: string): boolean
  markSyntheticCaseStarted(input: {
    workspaceId: string
    caseId: string
    expectedCaseRevision: number
    briefRevision: number
    now: string
  }): boolean
  materializeSyntheticPatient(
    input: Parameters<OutpatientPort['applyMaterializeSyntheticPatient']>[0],
  ): FhirResource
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
  cancelAttempt?(attemptId: string): void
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

// ── Legacy Draft Ownership Guard Extension Point ───────────────────────────

export type OutpatientLegacyDraftGroupKind = 'clinical-note' | 'diagnosis-set'

export interface OutpatientLegacyDraftOwnershipGuard {
  assertLegacyDraftWritable(input: {
    readonly context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>
    readonly caseId: string
    readonly groupKind: OutpatientLegacyDraftGroupKind
    readonly operationId: string
  }): void
}

export interface OutpatientSubjectSummary {
  readonly caseId: string
  readonly encounterId: string
  readonly encounterStatus?: string | undefined
  readonly patientId: string
  readonly status: string
}

export interface OutpatientUncommittedLegacyDrafts {
  readonly clinicalDocument?: z.infer<typeof clinicalDocumentDraftContentSchema> | undefined
  readonly diagnosis?: DiagnosisDraftEntry[] | undefined
}

export interface OutpatientEncounterCompletionExtension {
  /** 返回存在未关闭待签批变更时的额外完诊条件项；未建变更时返回空数组。 */
  evaluateCompletionConditions(
    context: ActorContext,
    caseId: string,
  ): readonly z.infer<typeof encounterCompletionPreviewSchema>['items'][number][]
  /** 判断某张已退回处方在变更集中的处理态（resolved / unresolved / untracked）。 */
  getPrescriptionReturnChangesetStatus?(
    context: ActorContext,
    caseId: string,
    prescriptionId: string,
  ): 'resolved' | 'unresolved' | 'untracked'
  /** 判断某张已退回处方是否已在当前变更集中被显式处理（重签或放弃）。 */
  isPrescriptionReturnResolvedByChangeset?(
    context: ActorContext,
    caseId: string,
    prescriptionId: string,
  ): boolean
  /** 完诊通过时在同一事务内自动丢弃未采纳智能体草稿（写审计）并关闭变更（encounter-completed）。 */
  onEncounterCompleted(
    context: ActorContext,
    input: {
      readonly caseId: string
      readonly encounterId: string
      readonly completedAt: string
    },
  ): void
}

export interface OutpatientChangesetSignBaseline {
  readonly caseId: string
  readonly encounterId: string
  readonly patientId: string
  readonly encounterVersion: string
  readonly hasSignedClinicalNote: boolean
  readonly latestSignedContent?: ClinicalDocumentContent
  readonly latestSignedCompositionId?: string | undefined
  readonly latestSignedCompositionVersion?: string | undefined
  readonly hasConfirmedPrimaryDiagnosis: boolean
  readonly hasDefinitivePrimaryDiagnosis?: boolean | undefined
  readonly requiresSameVisitReview?: boolean | undefined
}

export interface OutpatientChangesetExecutionResult {
  readonly catalogOperationId: string
  readonly commandOperation: string
  readonly data: Record<string, unknown>
  readonly effects: readonly CommandEffect[]
  readonly warnings: readonly string[]
  readonly updatedVersions: Readonly<Record<string, string>>
}

export interface OutpatientChangesetExecutorPort {
  readOutpatientSignBaseline(
    context: ActorContext,
    caseId: string,
  ): OutpatientChangesetSignBaseline
  executeClinicalNoteGroup(input: {
    readonly originSnapshot: ClinicalDocumentOriginSnapshot
    readonly context: ActorContext
    readonly caseId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly draftingAgentActorIds?: readonly string[] | undefined
    readonly onBeforeStep?: ((step: 'draft' | 'preview' | 'sign' | 'revise') => void) | undefined
  }): OutpatientChangesetExecutionResult
  executeDiagnosisSetGroup(input: {
    readonly context: ActorContext
    readonly caseId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): OutpatientChangesetExecutionResult
}

// ── Public OutpatientPort ───────────────────────────────────────────────────

export interface PrevisitIntakePort {
  read(session: PatientChannelSession): IntakeView
  suggest(session: PatientChannelSession, input: IntakeInput): Promise<IntakeSuggestion | undefined>
  write(raw: ActorContext, recorder: ActorContext, session: PatientChannelSession, input: IntakeInput, suggestion?: IntakeSuggestion): IntakeView
}

export interface OutpatientClinicalEventPayload {
  readonly kind: 'encounter-start' | 'consultation-answer' | 'diagnosis-revised'
  readonly context: ActorContext
  readonly caseId: string
  readonly encounterId: string
}

export interface OutpatientCasePendingSummary {
  readonly signedDocumentCount: number
  readonly hasPendingDocumentDraft: boolean
  readonly hasPendingDiagnosisDraft: boolean
  readonly hasPendingMedicationDraft: boolean
}

export interface OutpatientPort {
  simulatePrevisit(actor: ActorContext, input: { registrationId: string; runId: string }): void | (() => Promise<void>)
  onClinicalEvent?(listener: (event: OutpatientClinicalEventPayload) => void): () => void
  attachConsultationDialogue(dialogue: OutpatientConsultationDialoguePort): void
  setLegacyDraftOwnershipGuard?(guard: OutpatientLegacyDraftOwnershipGuard | undefined): void
  setEncounterCompletionExtension?(extension: OutpatientEncounterCompletionExtension | undefined): void
  readCasePendingSummary?(context: ActorContext, caseId: string): OutpatientCasePendingSummary
  resolveOutpatientSubjectSummary?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): OutpatientSubjectSummary | undefined
  resolveResponsibleDoctorRoleId?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): string | undefined
  readSameVisitNoteBaseline?(context: ActorContext, caseId: string): { auxiliaryExamination: string; assessment: string; disposition: string; pendingDraft: boolean } | undefined
  readUncommittedLegacyDrafts?(
    context: ActorContext,
    caseId: string,
  ): OutpatientUncommittedLegacyDrafts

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
  directIntake(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    intake: DirectIntakeInput
  }): CommandResponse<z.infer<typeof directIntakeResponseSchema.shape.data>>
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
      faceToFace?: boolean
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
  previsitSummary(context: ActorContext, caseId: string): import('@clinmesh/contracts/previsit-summary').PrevisitSummary
  readAdviceContext(context: ActorContext, caseId: string): Pick<DoctorCaseDetail,
    'patient' | 'triage' | 'laboratoryRequests' | 'examinationRequests' | 'imagingRequests' | 'pathologyRequests'
  > & { signed: ClinicalDocumentContent | undefined; chiefComplaint: string }
  doctorCaseDetail(context: ActorContext, caseId: string): z.infer<typeof doctorCaseDetailSchema>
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
  priorConsultationAttempt(context: ActorContext, operation: 'ask' | 'retry', key: string): ConsultationReplyAttempt | undefined
  humanRoleplay(context: ActorContext, caseId: string): boolean
  assistantConsultationTarget(context: ActorContext, encounterId: string): {
    caseId: string; expectedConsultationVersion: number; expectedVersions: Record<string, string>
  } | undefined
  authorizeConsultation(context: ActorContext, encounterId: string, doctorSequence?: number, attemptId?: string): string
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
    attemptId: string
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
  acceptConsultationReplyAttempt(input: {
    context: ActorContext
    operation: 'ask' | 'retry'
    idempotencyKey: string
    encounterId: string
    doctorTurnId: string
    previouslyAccepted: boolean
  }): {
    attempt: {
      attempt_id: string
      doctor_turn_id: string
      encounter_id: string
      status: 'executing' | 'succeeded' | 'failed' | 'unknown' | 'blocked'
      started_at: string
      deadline_at: string
      error_code: z.infer<typeof consultationReplyErrorCodeSchema> | null
    }
    start: boolean
  }
  finishConsultationReplyAttempt(
    context: ActorContext,
    attemptId: string,
    status: 'succeeded' | 'failed' | 'unknown' | 'blocked',
    errorCode: z.infer<typeof consultationReplyErrorCodeSchema> | null,
  ): void
  reconcileConsultationReplyAttempts?(): void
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
    bypassChangesetOwnershipGuard?: boolean | undefined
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
  }): Promise<CommandResponse<z.infer<typeof encounterCompletionResponseSchema.shape.data>>>
  saveFirstVisitDraft(input: {
    context: ActorContext
    draft: { assessment: string; expectedDraftVersion: number; historyOfPresentIllness: string }
    encounterId: string
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof firstVisitDraftResponseSchema.shape.data>>
  saveClinicalDocumentDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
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

  // Cross-cutting outpatient helpers exposed for runtime/legacy adapters & inpatient referral checks
  completeScenarioIfReady(
    context: ActorContext,
    now?: string,
  ): { status: 'active' | 'completed'; effects: CommandEffect[] }
  appendReportCardTurn(
    transaction: InTransactionHookTransactionView | undefined,
    context: ActorContext,
    caseId: string,
    input: { reportName: string; reportReference: string },
  ): void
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
}

export const OUTPATIENT_RETURN_VISIT_PORT = createPortToken<{
  start(actor: ActorContext, patientId: string, originEncounterId: string): {
    data: z.infer<typeof directIntakeResponseSchema.shape.data>; effects: CommandEffect[]
  }
}>('outpatient.return-visit', { owner: 'outpatient', description: '在闭环命令事务中从已完诊病例直入免收回诊' })

export const OUTPATIENT_PORT = createPortToken<OutpatientPort>('outpatient.service', {
  owner: 'outpatient',
  description: 'Outpatient registration, triage, doctor workbench, consultation turns, structured clinical documents, diagnoses, 7-point encounter completion gate, and doctor recommendations',
})

// ── Consumer-Defined Peer & Reverse Ports ───────────────────────────────────

/**
 * Consumer-defined sandbox persona leak/response guard port provided by
 * `case-simulation` in `sandbox` mode only (consumed by `agent-runtime` without
 * any static import of `case-simulation`).
 */
export interface PatientPersonaResponderPort {
  leaksHiddenDiagnosis(
    context: Pick<ActorContext, 'workspaceId'>,
    syntheticCaseId: string,
    reply: string,
  ): boolean
}

export interface OutpatientSimulationPort {
  ownsHumanRegistration?(actor: ActorContext, registrationId: string): boolean
  listArchivedDoctorQueueCaseIds?(actor: ActorContext): readonly string[]
  readCasePersonaBinding(
    context: RepositoryContext,
    sourceCaseId: string,
  ): {
    readonly content: PatientPersonaRevisionContent
    readonly revision: number
    readonly syntheticCaseId: string
  } | undefined
  resolveMaterializedCaseSource(
    context: RepositoryContext,
    input: {
      readonly outpatientCaseId: string
      readonly encounterId: string
      readonly patientId: string
      readonly sourceCaseId?: string | undefined
    },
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
  listSyntheticCaseMaterializationReplays(context: ActorContext): Array<{
    readonly brief_content_json: string
    readonly brief_revision: number
    readonly case_id: string
    readonly case_revision: number
    readonly demographics_json: string
    readonly identity_json: string
    readonly outpatient_case_id: string
    readonly profile_id: string
    readonly profile_revision: number
    readonly registration_id: string
  }>
  findSyntheticCaseInstance(workspaceId: string, caseId: string): SyntheticCaseInstanceRecord | undefined
  hasSyntheticCaseMaterialization(workspaceId: string, caseId: string): boolean
  markSyntheticCaseStarted(input: {
    workspaceId: string
    caseId: string
    expectedCaseRevision: number
    briefRevision: number
    now: string
  }): boolean
  materializeSyntheticPatient(
    input: Parameters<OutpatientPort['applyMaterializeSyntheticPatient']>[0],
  ): FhirResource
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

export interface OutpatientInpatientPeerPort {
  isInpatientCase(context: RepositoryContext, caseId: string): boolean
  hasActiveInpatientWork(context: RepositoryContext): boolean
  hasActiveInpatientAdmission(context: RepositoryContext, patientId: string): boolean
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
  } | undefined
}

export interface OutpatientScopeLookupPort {
  patientDisplayName(actor: ActorContext, patientId: string): string
  isActiveResponsibleCase(actor: ActorContext, caseId: string): boolean
  findCaseIdByComposition(context: RepositoryContext, compositionId: string): string | undefined
  findCaseScopeByCaseId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): { readonly caseId: string; readonly encounterId: string; readonly patientId: string } | undefined
  findCaseScopeByEncounterId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    encounterId: string,
  ): { readonly caseId: string; readonly encounterId: string; readonly patientId: string } | undefined
  findCaseScopeByServiceRequestId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    serviceRequestId: string,
  ): { readonly caseId: string; readonly encounterId: string; readonly patientId: string } | undefined
  hasCaseForPatient(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): boolean
  listResponsibleCaseIds(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    practitionerRoleId: string,
  ): readonly string[]
}

export const PATIENT_PERSONA_RESPONDER_PORT = createPortToken<PatientPersonaResponderPort>(
  'outpatient.patient-persona-responder',
  {
    owner: 'outpatient',
    description: 'Consumer-defined sandbox patient persona hidden-diagnosis guard implemented by case-simulation in sandbox world only',
  },
)

export const OUTPATIENT_SIMULATION_PORT = createPortToken<OutpatientSimulationPort>(
  'outpatient.simulation',
  {
    owner: 'outpatient',
    description: 'Consumer-defined sandbox synthetic case & persona binding port implemented by case-simulation in sandbox world only',
  },
)

export const OUTPATIENT_INPATIENT_PEER_PORT = createPortToken<OutpatientInpatientPeerPort>(
  'outpatient.inpatient-peer',
  {
    owner: 'outpatient',
    description: 'Consumer-defined inpatient history & active admission read port implemented by inpatient',
  },
)

export const OUTPATIENT_CONSULTATION_DIALOGUE_PORT = createPortToken<OutpatientConsultationDialoguePort>(
  'outpatient.consultation-dialogue',
  {
    owner: 'outpatient',
    description: 'Consumer-defined patient consultation dialogue port implemented by agent-runtime when enabled',
  },
)

// ── Frozen Previsit Clinical Context Port (re-exported from clinical-evidence to keep module DAG acyclic) ─

export {
  PREVISIT_CLINICAL_CONTEXT_PORT,
  type PrevisitClinicalContextPort,
  type PrevisitClinicalContextSnapshot,
  type PrevisitMatchedPackContext,
  type PrevisitPackQuestionHint,
} from '../clinical-evidence/ports.ts'

export interface OutpatientMedicationConclusionEvaluation {
  readonly recorded: boolean
  readonly hasActivePrescription?: boolean | undefined
  readonly hasNoMedicationConclusion?: boolean | undefined
  readonly hasPendingDraft: boolean
  readonly enforced: boolean
  readonly source?: string | undefined
}

/**
 * 用药结论端口（由门诊模块定义）：
 * - 内置提供方覆盖“本院处方或无需用药”（药房关闭时无待发草稿且不强制阻断完诊）；
 * - 预留扩展点（`OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT`），用于注入“已签批的外部临床指令”。
 */
export interface OutpatientMedicationConclusionPort {
  evaluate(context: ActorContext, caseId: string): OutpatientMedicationConclusionEvaluation
}

export interface OutpatientMedicationConclusionExtensionPort {
  evaluate(context: ActorContext, caseId: string): {
    readonly recorded: boolean
    readonly hasActivePrescription?: boolean | undefined
    readonly hasNoMedicationConclusion?: boolean | undefined
    readonly hasPendingDraft?: boolean | undefined
    readonly enforceWhenPharmacyDisabled?: boolean | undefined
    readonly source?: string | undefined
  }
}

export type OutpatientReportClosureKind = 'laboratory' | 'imaging' | 'pathology' | 'examination'

export interface OutpatientReportClosureEvaluation {
  readonly handoffCount?: number | undefined
  readonly allClosed: boolean
  readonly firstUnclosedKind?: OutpatientReportClosureKind | undefined
  readonly pendingDraftTarget?: OutpatientReportClosureKind | undefined
  readonly source?: string | undefined
}

/**
 * 报告闭环扩展点端口（由门诊模块定义）：
 * - 内置提供方覆盖“报告已出且已阅”（检查检验模块关闭时默认放行）；
 * - 预留扩展点（`OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT`），用于注入“在途且已建检查结果闭环任务”。
 */
export interface OutpatientReportClosurePort {
  evaluate(context: ActorContext, caseId: string, signing?: boolean): OutpatientReportClosureEvaluation
}

export interface OutpatientReportClosureExtensionPort {
  wasHandedOff?(context: ActorContext, encounterId: string): boolean
  hasOpenWork?(context: ActorContext): boolean
  handoff?(context: ActorContext, input: {
    caseId: string
    encounterId: string
    patientId: string
    organizationId: string
    completedAt: string
  }): CommandEffect[]
  evaluate(context: ActorContext, caseId: string): {
    readonly handoffCount?: number | undefined
    readonly inFlightClosureSatisfied?: boolean | undefined
    readonly hasUnclosedClosureTask?: boolean | undefined
    readonly firstUnclosedKind?: OutpatientReportClosureKind | undefined
    readonly source?: string | undefined
  }
}

export const OUTPATIENT_MEDICATION_CONCLUSION_PORT = createPortToken<OutpatientMedicationConclusionPort>(
  'outpatient.medication-conclusion',
  {
    owner: 'outpatient',
    description: '门诊完诊用药结论判断端口（内置本院处方/无需用药，预留外部签批指令扩展点）',
  },
)

export const OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT = createPortToken<OutpatientMedicationConclusionExtensionPort>(
  'outpatient.medication-conclusion.extension',
  {
    owner: 'outpatient',
    description: '门诊用药结论扩展提供方端口（外部已签批指令注入点）',
  },
)

export const OUTPATIENT_REPORT_CLOSURE_PORT = createPortToken<OutpatientReportClosurePort>(
  'outpatient.report-closure',
  {
    owner: 'outpatient',
    description: '门诊完诊报告闭环判断端口（内置报告已出且已阅，预留在途检查结果闭环任务扩展点）',
  },
)

export const OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT = createPortToken<OutpatientReportClosureExtensionPort>(
  'outpatient.report-closure.extension',
  {
    owner: 'outpatient',
    description: '门诊报告闭环扩展提供方端口（在途检查闭环任务注入点）',
  },
)

export const OUTPATIENT_SCOPE_LOOKUP_PORT = createPortToken<OutpatientScopeLookupPort>(
  'outpatient.scope-lookup',
  {
    owner: 'outpatient',
    description: 'Read-only outpatient case scope lookups for agent-runtime patient scope guard',
  },
)

export const OUTPATIENT_CHANGESET_EXECUTOR_PORT = createPortToken<OutpatientChangesetExecutorPort>(
  'outpatient.changeset-executor',
  {
    owner: 'outpatient',
    description: 'Internal changeset group executor for outpatient clinical-note and diagnosis-set groups',
  },
)
export type { DirectIntakeInitialStatus, DirectIntakeInput, DirectIntakeSource }
