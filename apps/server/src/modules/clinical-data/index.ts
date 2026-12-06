export {
  CLINICAL_DATA_MODULE_METADATA,
  createClinicalDataModule,
  type CreateClinicalDataModuleOptions,
} from './module.ts'
export {
  CLINICAL_DATA_PORT,
  type ClinicalActionTraceRecord,
  type ClinicalAgentApprovalRecord,
  type ClinicalAgentProposalRecord,
  type ClinicalAgentToolCallRecord,
  type ClinicalAuditEventRecord,
  type ClinicalConsultationTurnRecord,
  type ClinicalDataActorContext,
  type ClinicalDataPort,
  type ClinicalDataReadPort,
  type ClinicalFhirResourceRecord,
  type ClinicalMediaStudyRefRecord,
  type ClinicalModelUsageRecord,
  type ClinicalPatientScopeRecord,
  type ClinicalPiSessionEntryRecord,
  type ClinicalPiSessionReadResult,
  type ClinicalScopeOwnershipResult,
  type ClinicalScopeRef,
} from './ports.ts'
export {
  ClinicalDataError,
  ClinicalDataService,
  type ClinicalDataErrorCode,
  type ClinicalDataServiceOptions,
} from './application/clinical-data-service.ts'
export {
  PatientRecordProjector,
  type PatientRecordProjectorDeps,
  type ProjectedPatientRecordPackage,
} from './application/patient-record-projector.ts'
export {
  TrajectoryProjector,
  type ProjectedTrajectoryPackage,
  type TrajectoryProjectorDeps,
} from './application/trajectory-projector.ts'
export {
  calculateStagedDraftDiffMetrics,
  canonicalHash,
  canonicalJsonStringify,
  canonicalizeValue,
  computeStagedDraftFieldDiffs,
  createEmptyDirectIdentifierCorpus,
  createEmptyRedactionStats,
  deidentifyClinicalRecord,
  deidentifyClinicalValue,
  deidentifyFhirPatientResource,
  deidentifyText,
  extractDirectIdentifiersFromFhirPatient,
  mergeDirectIdentifierCorpora,
  mergeRedactionStats,
  pseudonymizeDirectIdentifier,
  sanitizeAssetIdSegment,
  scrubClinicalPayload,
  scrubClinicalRecord,
  scrubClinicalString,
  truncateBirthDateToYear,
  type DirectIdentifierCorpus,
  type RedactionStats,
  type ScrubResult,
  type StagedDraftDiffSummary,
} from './domain/redaction.ts'
export { createClinicalDataRouter } from './http/routes.ts'
export {
  ClinicalDataRepository,
  type ClinicalExportKind,
  type ClinicalExportSnapshotRow,
} from './infra/clinical-data-repository.ts'
export {
  writeTimelineParquetBytes,
  writeTrajectoryEventsParquetBytes,
} from './infra/parquet-writer.ts'
