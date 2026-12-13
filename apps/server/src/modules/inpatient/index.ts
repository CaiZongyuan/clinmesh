export {
  INPATIENT_ADMISSION_CREATED_EVENT,
  INPATIENT_DISCHARGE_SETTLED_EVENT,
  INPATIENT_DOMAIN_EVENTS,
  INPATIENT_PORT,
  INPATIENT_RECORD_ARCHIVED_EVENT,
  INPATIENT_SURGERY_COMPLETED_EVENT,
  INPATIENT_TRANSFER_COMPLETED_EVENT,
  InpatientError,
  inpatientAdmissionCreatedPayloadSchema,
  inpatientDischargeSettledPayloadSchema,
  inpatientRecordArchivedPayloadSchema,
  inpatientSurgeryCompletedPayloadSchema,
  inpatientTransferCompletedPayloadSchema,
  type InpatientAdmissionBinding,
  type InpatientAdmissionCreatedPayload,
  type InpatientAdmissionRow,
  type InpatientDischargeSettledPayload,
  type InpatientDrgBridgePort,
  type InpatientErrorStatus,
  type InpatientExternalContextPort,
  type InpatientJsonChatCompletionsProvider,
  type InpatientModelExecutionOptions,
  type InpatientPciSelectionEvidenceData,
  type InpatientPciSelectionEvidenceItem,
  type InpatientPort,
  type InpatientRecordArchivedPayload,
  type InpatientSurgeryCompletedPayload,
  type InpatientTransferCompletedPayload,
} from './ports.ts'
export { canonicalJsonHash } from './domain/canonical-json.ts'
export {
  parseInpatientBirthWeightObservations,
  type InpatientBirthWeightResult,
} from './domain/inpatient-birth-weight.ts'
export {
  legacyPciQuantityBasis,
  pciPlanQuantityBasis,
} from './domain/inpatient-pci-plan-basis.ts'
export {
  INPATIENT_CLINICAL_ROLES,
  INPATIENT_HISTORY_PREFIX,
  INPATIENT_READERS,
  INPATIENT_RECORD_READERS,
  assertAdmissionBedActionAllowed,
  assertInpatientReadRole,
  assertInpatientWardScope,
  assertInpatientWriteRole,
  assertIntraoperativeExplanationHasNoAmounts,
  assertRecordNotArchived,
  assertRecordRevisionExpected,
  assertRecordSnapshotCoreComplete,
  assertSwapBedsAllowed,
  dischargeActionTransition,
  enumerateShanghaiBusinessMidnights,
  formatInpatientConceptLabel,
  inpatientAdmissionRowSchema,
  parseArchivedDrgCode,
  parseInpatientConcept,
  resolveActiveDepartureEvent,
  shanghaiBusinessDate,
  type InpatientConceptLike,
} from './domain/inpatient-rules.ts'
export {
  materialReductions,
  planSurgeryCompletion,
  type MaterialChargeBasis,
} from './domain/inpatient-surgery-completion.ts'
export {
  InpatientAdmissionRepository,
  type InpatientDiagnosisConfirmationRow,
  type InpatientDiagnosisEntryRow,
  type InpatientDischargeEventRow,
  type InpatientReferralRow,
  type InpatientTransferRow,
} from './infra/inpatient-admission-repository.ts'
export { InpatientMonitoringRepository } from './infra/inpatient-monitoring-repository.ts'
export { InpatientRecordRepository } from './infra/inpatient-record-repository.ts'
export {
  InpatientSurgeryRepository,
  surgeryExecutionRowSchema,
  surgeryMaterialCorrectionRowSchema,
  surgeryMaterialRecordRowSchema,
  surgeryRequestRowSchema,
  type SurgeryExecutionRow,
  type SurgeryMaterialCorrectionRow,
  type SurgeryMaterialRecordRow,
  type SurgeryRequestRow,
} from './infra/inpatient-surgery-repository.ts'
export { InpatientAdmissionService } from './application/inpatient-admission-service.ts'
export { InpatientDischargeService } from './application/inpatient-discharge.ts'
export {
  backfillMedicationPackageInsertsFromCatalog,
  seedInpatientEnvironmentFromPorts,
  type SeedInpatientEnvironmentOptions,
} from './application/inpatient-environment.ts'
export {
  InpatientEventPublisher,
  type PendingInpatientEvent,
} from './application/inpatient-events.ts'
export { InpatientIntraoperativeReviewService } from './application/inpatient-intraoperative-review.ts'
export { InpatientMonitoringService } from './application/inpatient-monitoring.ts'
export { InpatientPciDataService } from './application/inpatient-pci-data.ts'
export { InpatientPciSelectionService } from './application/inpatient-pci-selection.ts'
export { InpatientRecordsService } from './application/inpatient-records.ts'
export {
  InpatientModuleService,
  type InpatientModuleServiceDeps,
} from './application/inpatient-service.ts'
export { InpatientSurgeryRequestReasonService } from './application/inpatient-surgery-request-reason.ts'
export { InpatientSurgeryService } from './application/inpatient-surgery.ts'
export { InpatientTransfersService } from './application/inpatient-transfers.ts'
export {
  InpatientUnitContext,
  readInpatientBirthWeight,
  type InpatientUnitContextDeps,
} from './application/inpatient-unit-context.ts'
export {
  createInpatientRouter,
  type InpatientRouterDeps,
} from './http/routes.ts'
export {
  createInpatientModule,
  inpatientModule,
  type CreateInpatientModuleOptions,
} from './module.ts'
