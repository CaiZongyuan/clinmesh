import type { ClinicalQualityCheck } from '@clinmesh/contracts/clinical-quality'
import type { ApiConflict, OutpatientOrderPrerequisiteCode } from '@clinmesh/contracts/his'

export type WorkflowErrorCode =
  | OutpatientOrderPrerequisiteCode
  | 'EXAMINATION_REQUEST_DUPLICATE'
  | 'EXAMINATION_REQUEST_NOT_CANCELLABLE'
  | 'EXAMINATION_REQUEST_VERSION_CONFLICT'
  | 'INPATIENT_RECORD_ARCHIVED'
  | 'CATALOG_CONFLICT'
  | 'DIAGNOSIS_PRIMARY_REQUIRED'
  | 'DUPLICATE_PATIENT'
  | 'ENCOUNTER_COMPLETION_BLOCKED'
  | 'IMAGING_REQUEST_DUPLICATE'
  | 'IMAGING_REQUEST_NOT_CANCELLABLE'
  | 'IMAGING_REQUEST_VERSION_CONFLICT'
  | 'IMAGING_STUDY_UNAVAILABLE'
  | 'LABORATORY_ADULT_REFERENCE_NOT_APPLICABLE'
  | 'LABORATORY_GENERATION_UNSUPPORTED'
  | 'LABORATORY_REQUEST_DUPLICATE'
  | 'LABORATORY_REQUEST_NOT_CANCELLABLE'
  | 'LABORATORY_REQUEST_VERSION_CONFLICT'
  | 'PATHOLOGY_REQUEST_DUPLICATE'
  | 'PATHOLOGY_REQUEST_NOT_CANCELLABLE'
  | 'PATHOLOGY_REQUEST_VERSION_CONFLICT'
  | 'PATHOLOGY_SOURCE_PROCEDURE_UNAVAILABLE'
  | 'ROLE_NOT_ALLOWED'
  | 'WORKFLOW_CONFLICT'

export class WorkflowError extends Error {
  readonly clinicalQuality: ClinicalQualityCheck | undefined
  readonly code: WorkflowErrorCode
  readonly conflict: ApiConflict | undefined
  /** 机器可读的拒绝成因；同一 code 下区分可操作文案（如处方开具拦截的具体原因）。 */
  readonly reason: string | undefined
  /** 随拒绝一并返回的结构化定位信息（如适应证不符的药品目录项）。 */
  readonly details: Record<string, unknown> | undefined
  readonly status: 403 | 409

  constructor(
    code: WorkflowErrorCode,
    message: string,
    conflict?: ApiConflict,
    reason?: string,
    clinicalQuality?: ClinicalQualityCheck,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'WorkflowError'
    this.code = code
    this.conflict = conflict
    this.reason = reason
    this.clinicalQuality = clinicalQuality
    this.details = details
    this.status = code === 'ROLE_NOT_ALLOWED' ? 403 : 409
  }
}
