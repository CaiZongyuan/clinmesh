export {
  ConsultationReplyAttempts,
  consultationReplyProjectionFromRepo,
  type ConsultationReplyAttempt,
} from './application/consultation-reply-attempts.ts'
export {
  DoctorRecommendationsService,
  type DoctorRecommendationsServiceOptions,
} from './application/doctor-recommendations-service.ts'
export { OutpatientCaseSourceService } from './application/outpatient-case-source-service.ts'
export {
  OutpatientClinicalDocumentService,
  type OutpatientClinicalDocumentServiceOptions,
} from './application/outpatient-clinical-document-service.ts'
export {
  OutpatientConsultationService,
  type OutpatientConsultationServiceOptions,
} from './application/outpatient-consultation-service.ts'
export { OutpatientConsultationClueService } from './application/outpatient-consultation-clue-service.ts'
export type { ConsultationClueState } from './infra/outpatient-consultation-clue-repository.ts'
export { OutpatientDiagnosisService } from './application/outpatient-diagnosis-service.ts'
export {
  OutpatientEventPublisher,
  type PendingOutpatientEvent,
} from './application/outpatient-events.ts'
export {
  OutpatientRegistrationService,
  type OutpatientRegistrationServiceOptions,
} from './application/outpatient-registration-service.ts'
export {
  OutpatientService,
  type OutpatientServiceOptions,
} from './application/outpatient-service.ts'
export { OutpatientTriageService } from './application/outpatient-triage-service.ts'
export { PrevisitService, type PrevisitServiceOptions } from './application/previsit-service.ts'
export {
  OutpatientWorkflowContext,
  type OutpatientWorkflowContextOptions,
} from './application/outpatient-workflow-context.ts'
export * from './domain/outpatient-rules.ts'
export { PrevisitAttachmentError, PrevisitConflictError } from './domain/previsit.ts'
export { WorkflowError, type WorkflowErrorCode } from './domain/workflow-error.ts'
export { createPrevisitRouter } from './http/previsit-routes.ts'
export {
  createOutpatientRouter,
  type OutpatientRouterDeps,
} from './http/routes.ts'
export { OutpatientCaseRepository } from './infra/outpatient-case-repository.ts'
export { redactPrevisitText } from './infra/previsit-chat.ts'
export { PrevisitRepository } from './infra/previsit-repository.ts'
export { DiskPrevisitAttachmentStore } from './infra/previsit-attachment-store.ts'
export {
  OutpatientConsultationRepository,
  type ConsultationReplyAttemptRow,
} from './infra/outpatient-consultation-repository.ts'
export { OutpatientDiagnosisRepository } from './infra/outpatient-diagnosis-repository.ts'
export { OutpatientDocumentRepository } from './infra/outpatient-document-repository.ts'
export {
  createOutpatientModule,
  outpatientModule,
  type CreateOutpatientModuleOptions,
} from './module.ts'
export {
  OUTPATIENT_CONSULTATION_STARTED_EVENT,
  OUTPATIENT_DIAGNOSIS_CONFIRMED_EVENT,
  OUTPATIENT_DOCUMENT_SIGNED_EVENT,
  OUTPATIENT_DOMAIN_EVENTS,
  OUTPATIENT_ENCOUNTER_COMPLETED_EVENT,
  OUTPATIENT_PORT,
  OUTPATIENT_REGISTRATION_CREATED_EVENT,
  OUTPATIENT_TRIAGE_RECORDED_EVENT,
  outpatientConsultationStartedPayloadSchema,
  outpatientDiagnosisConfirmedPayloadSchema,
  outpatientDocumentSignedPayloadSchema,
  outpatientEncounterCompletedPayloadSchema,
  outpatientRegistrationCreatedPayloadSchema,
  outpatientTriageRecordedPayloadSchema,
  type ConsultationTurnDto,
  type OutpatientCaseSourceBinding,
  type OutpatientCatalogItemRow,
  type OutpatientCatalogPort,
  type OutpatientConsultationDialoguePort,
  type OutpatientConsultationStartedPayload,
  type OutpatientDiagnosisCatalogRow,
  type OutpatientDiagnosisConfirmedPayload,
  type OutpatientDocumentSignedPayload,
  type OutpatientEncounterCompletedPayload,
  type OutpatientExternalContextPort,
  type OutpatientHospitalServiceRow,
  type OutpatientInvestigationCatalogOfferings,
  type OutpatientPort,
  type OutpatientRegistrationCreatedPayload,
  type OutpatientTriageRecordedPayload,
  type SyntheticCaseInstanceRecord,
  type SyntheticCaseReplayRecord,
} from './ports.ts'
