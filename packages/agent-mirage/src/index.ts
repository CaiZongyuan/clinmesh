export {
  CLINMESH_MIRAGE_HIDE_PATTERNS,
  CLINMESH_MIRAGE_MOUNTS,
  ClinMeshReadOnlyVFS,
  FORBIDDEN_PROJECTION_FIELD_NAMES,
  createClinMeshMiragePolicy,
  createClinMeshMirageWorkspace,
  createClinMeshSessionProfile,
  isForbiddenClinMeshMiragePath,
  scrubHiddenFields,
  type ClinMeshCaseProjection,
  type ClinMeshCasesVfsProvider,
  type ClinMeshCatalogVfsProvider,
  type ClinMeshClinicalReadViewProvider,
  type ClinMeshGuidelineTopicProjection,
  type ClinMeshGuidelinesVfsProvider,
  type ClinMeshLakehouseTableProjection,
  type ClinMeshLakehouseVfsProvider,
  type ClinMeshMirageMountPath,
  type ClinMeshReadOnlyTreeSource,
  type ClinMeshReadOnlyVfsOptions,
  type ClinMeshReferenceEntryProjection,
  type ClinMeshReferenceVfsProvider,
  type CreateClinMeshMirageWorkspaceOptions,
} from './vfs.ts'

export {
  createClinMeshVirtualCli,
  deriveMirageIdempotencyKey,
  validateSafePathParam,
  type CreateClinMeshVirtualCliOptions,
  type HighRiskWriteApprovalRequest,
  type HighRiskWriteApprovalResult,
  type MirageAuthContext,
  type MirageOperationAttemptEvent,
  type MirageOperationClient,
} from './cli.ts'

export {
  createClinMeshMiragePiBridge,
  type ClinMeshMiragePiBridge,
  type CreateClinMeshMiragePiBridgeOptions,
} from './extension.ts'
