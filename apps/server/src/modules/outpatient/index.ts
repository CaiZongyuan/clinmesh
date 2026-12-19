export {
  ConsultationReplyAttempts,
  consultationReplyProjectionFromRepo,
  type ConsultationReplyAttempt,
} from './application/consultation-reply-attempts.ts'
export {
  createInternalExternalClinicalWriteProvider,
  createInternalPatientChannelProvider,
  createInternalPatientEncounterFeedProvider,
  type InternalExternalClinicalWriteProviderOptions,
  type InternalPatientChannelProviderOptions,
  type InternalPatientEncounterFeedProviderOptions,
} from './application/narrow-ports.ts'
export { OutpatientCaseSourceService } from './application/outpatient-case-source-service.ts'
export {
  OutpatientClinicalDocumentService,
  type OutpatientClinicalDocumentServiceOptions,
} from './application/outpatient-clinical-document-service.ts'
export {
  OutpatientConsultationService,
  type OutpatientConsultationServiceOptions,
} from './application/outpatient-consultation-service.ts'
export { OutpatientDiagnosisService } from './application/outpatient-diagnosis-service.ts'
export {
  OutpatientRegistrationService,
  type OutpatientRegistrationServiceOptions,
} from './application/outpatient-registration-service.ts'
export {
  OutpatientService,
  type OutpatientServiceOptions,
} from './application/outpatient-service.ts'
export { OutpatientTriageService } from './application/outpatient-triage-service.ts'
export {
  OutpatientWorkflowContext,
  type OutpatientWorkflowContextOptions,
} from './application/outpatient-workflow-context.ts'
export * from './domain/outpatient-rules.ts'
export { WorkflowError, type WorkflowErrorCode } from './domain/workflow-error.ts'
export {
  createOutpatientRouter,
  type OutpatientRouterDeps,
} from './http/routes.ts'
export { OutpatientCaseRepository } from './infra/outpatient-case-repository.ts'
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
  OUTPATIENT_CONSULTATION_DIALOGUE_PORT,
  OUTPATIENT_INPATIENT_PEER_PORT,
  OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT,
  OUTPATIENT_MEDICATION_CONCLUSION_PORT,
  OUTPATIENT_PORT,
  OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT,
  OUTPATIENT_REPORT_CLOSURE_PORT,
  OUTPATIENT_SCOPE_LOOKUP_PORT,
  OUTPATIENT_SIMULATION_PORT,
  PATIENT_PERSONA_RESPONDER_PORT,
  PREVISIT_CLINICAL_CONTEXT_PORT,
  type ConsultationTurnDto,
  type DirectIntakeInitialStatus,
  type DirectIntakeInput,
  type DirectIntakeSource,
  type OutpatientCaseSourceBinding,
  type OutpatientCatalogItemRow,
  type OutpatientCatalogPort,
  type OutpatientConsultationDialoguePort,
  type OutpatientDiagnosisCatalogRow,
  type OutpatientExternalContextPort,
  type OutpatientHospitalServiceRow,
  type OutpatientInpatientPeerPort,
  type OutpatientInvestigationCatalogOfferings,
  type OutpatientLegacyDraftGroupKind,
  type OutpatientLegacyDraftOwnershipGuard,
  type OutpatientMedicationConclusionEvaluation,
  type OutpatientMedicationConclusionExtensionPort,
  type OutpatientMedicationConclusionPort,
  type OutpatientPort,
  type OutpatientReportClosureEvaluation,
  type OutpatientReportClosureExtensionPort,
  type OutpatientReportClosureKind,
  type OutpatientReportClosurePort,
  type OutpatientScopeLookupPort,
  type OutpatientSimulationPort,
  type PrevisitClinicalContextPort,
  type PrevisitClinicalContextSnapshot,
  type PrevisitMatchedPackContext,
  type PrevisitPackQuestionHint,
  type OutpatientSubjectSummary,
  type OutpatientUncommittedLegacyDrafts,
  type PatientPersonaResponderPort,
  type SyntheticCaseInstanceRecord,
  type SyntheticCaseReplayRecord,
} from './ports.ts'
