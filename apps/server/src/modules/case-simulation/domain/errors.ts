export { AuthoredCasePackCompileError } from './authored-case-pack-compiler.ts'
export {
  GoldenCaseCompileError,
  SyntheaIndexCaseError,
  SyntheaIndexCaseReferenceError,
} from './golden-case-compiler.ts'
export { PciCaseSourceError } from './pci-case-source.ts'
export { PatientPersonaLeakError } from './persona-leak-guard.ts'

export type ScenarioErrorCode =
  | 'ROLE_NOT_ALLOWED'
  | 'SCENARIO_GENERATION_RUNNING'
  | 'SCENARIO_RUN_CONFLICT'
  | 'SCENARIO_STATE_MISSING'

export class ScenarioError extends Error {
  readonly code: ScenarioErrorCode
  readonly status: 403 | 404 | 409

  constructor(code: ScenarioErrorCode, message: string) {
    super(message)
    this.name = 'ScenarioError'
    this.code = code
    this.status = code === 'ROLE_NOT_ALLOWED' ? 403 : code === 'SCENARIO_STATE_MISSING' ? 404 : 409
  }
}

export type ScenarioDataErrorCode =
  | 'CASE_NOT_FOUND'
  | 'GENERATION_JOB_NOT_FOUND'
  | 'PROFILE_IDENTITY_CONFLICT'
  | 'PROFILE_NOT_FOUND'
  | 'PROFILE_VERSION_CONFLICT'
  | 'PROVIDER_NOT_AVAILABLE'
  | 'ROLE_NOT_ALLOWED'

export class ScenarioDataError extends Error {
  readonly code: ScenarioDataErrorCode
  readonly status: 403 | 404 | 409 | 503

  constructor(code: ScenarioDataErrorCode, message: string) {
    super(message)
    this.name = 'ScenarioDataError'
    this.code = code
    if (code === 'ROLE_NOT_ALLOWED') this.status = 403
    else if (
      code === 'CASE_NOT_FOUND'
      || code === 'GENERATION_JOB_NOT_FOUND'
      || code === 'PROFILE_NOT_FOUND'
    ) {
      this.status = 404
    } else if (code === 'PROVIDER_NOT_AVAILABLE') this.status = 503
    else this.status = 409
  }
}

export class AuthoredCasePackError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 403 | 409,
  ) {
    super(message)
    this.name = 'AuthoredCasePackError'
  }
}

export type PatientPersonaErrorCode =
  | 'CASE_NOT_FOUND'
  | 'CASE_VERSION_CONFLICT'
  | 'PERSONA_DIAGNOSIS_LEAK_WARNING'
  | 'PERSONA_JOB_NOT_FOUND'
  | 'PERSONA_REVISION_NOT_FOUND'
  | 'PROVIDER_NOT_AVAILABLE'
  | 'ROLE_NOT_ALLOWED'

export class PatientPersonaError extends Error {
  readonly code: PatientPersonaErrorCode
  readonly status: 403 | 404 | 409 | 503

  constructor(code: PatientPersonaErrorCode, message: string) {
    super(message)
    this.name = 'PatientPersonaError'
    this.code = code
    if (code === 'ROLE_NOT_ALLOWED') this.status = 403
    else if (code === 'CASE_VERSION_CONFLICT' || code === 'PERSONA_DIAGNOSIS_LEAK_WARNING') this.status = 409
    else if (code === 'PROVIDER_NOT_AVAILABLE') this.status = 503
    else this.status = 404
  }
}

export type SyntheticCaseVisitErrorCode =
  | 'BRIEF_NOT_READY'
  | 'CASE_NOT_FOUND'
  | 'PROFILE_NOT_FOUND'
  | 'ROLE_NOT_ALLOWED'

export class SyntheticCaseVisitError extends Error {
  readonly code: SyntheticCaseVisitErrorCode
  readonly status: 403 | 404 | 409

  constructor(code: SyntheticCaseVisitErrorCode, message: string) {
    super(message)
    this.name = 'SyntheticCaseVisitError'
    this.code = code
    if (code === 'ROLE_NOT_ALLOWED') this.status = 403
    else if (code === 'CASE_NOT_FOUND' || code === 'PROFILE_NOT_FOUND') this.status = 404
    else this.status = 409
  }
}

export type ImagingPreparationErrorCode =
  | 'CASE_NOT_FOUND'
  | 'IMAGING_CATALOG_INVALID'
  | 'IMAGING_CATALOG_UNAVAILABLE'
  | 'ROLE_NOT_ALLOWED'

export class ImagingPreparationError extends Error {
  readonly code: ImagingPreparationErrorCode
  readonly status: 403 | 404 | 409

  constructor(code: ImagingPreparationErrorCode, message: string) {
    super(message)
    this.name = 'ImagingPreparationError'
    this.code = code
    this.status = code === 'ROLE_NOT_ALLOWED' ? 403 : code === 'CASE_NOT_FOUND' ? 404 : 409
  }
}

export type PathologyPreparationErrorCode =
  | 'CASE_NOT_FOUND'
  | 'PATHOLOGY_CATALOG_INVALID'
  | 'PATHOLOGY_CATALOG_UNAVAILABLE'
  | 'ROLE_NOT_ALLOWED'

export class PathologyPreparationError extends Error {
  readonly code: PathologyPreparationErrorCode
  readonly status: 403 | 404 | 409

  constructor(code: PathologyPreparationErrorCode, message: string) {
    super(message)
    this.name = 'PathologyPreparationError'
    this.code = code
    this.status = code === 'ROLE_NOT_ALLOWED' ? 403 : code === 'CASE_NOT_FOUND' ? 404 : 409
  }
}

export type InvestigationGenerationErrorCode =
  | 'INVESTIGATION_OUTPUT_INVALID'
  | 'INVESTIGATION_TRUTH_INCOMPATIBLE'
  | 'INVESTIGATION_UNSUPPORTED'

export class InvestigationGenerationError extends Error {
  readonly code: InvestigationGenerationErrorCode

  constructor(code: InvestigationGenerationErrorCode, message: string) {
    super(message)
    this.name = 'InvestigationGenerationError'
    this.code = code
  }
}

export type ImagingResultUnavailableReason =
  | 'ASSET_CHANGED'
  | 'ASSET_NOT_INSTALLED'
  | 'CASE_NOT_PREPARED'
  | 'REPORT_REVISION_NOT_PUBLISHED'
  | 'REQUEST_NOT_FOUND'

/** 一次检查无法从已核对素材取得结果；`reason` 只供管理员与日志使用，不进入临床读模型。 */
export class ImagingResultUnavailableError extends Error {
  readonly reason: ImagingResultUnavailableReason

  constructor(reason: ImagingResultUnavailableReason) {
    super(`The imaging result is unavailable: ${reason}`)
    this.name = 'ImagingResultUnavailableError'
    this.reason = reason
  }
}

export type PathologyResultUnavailableReason =
  | 'ASSET_CHANGED'
  | 'ASSET_NOT_INSTALLED'
  | 'CASE_NOT_PREPARED'
  | 'REPORT_REVISION_NOT_PUBLISHED'
  | 'REQUEST_NOT_FOUND'

/** 一次会诊无法从已核对的切片素材取得结果；`reason` 只供管理员与日志使用，不进入临床读模型。 */
export class PathologyResultUnavailableError extends Error {
  readonly reason: PathologyResultUnavailableReason

  constructor(reason: PathologyResultUnavailableReason) {
    super(`The pathology result is unavailable: ${reason}`)
    this.name = 'PathologyResultUnavailableError'
    this.reason = reason
  }
}

export type VirtualPatientErrorCode =
  | 'DEIDENTIFICATION_ATTESTATION_REQUIRED'
  | 'INVESTIGATION_UNSUPPORTED'
  | 'PERSONA_DIAGNOSIS_LEAK'
  | 'ROLE_NOT_ALLOWED'
  | 'VIRTUAL_PATIENT_ALREADY_EXISTS'
  | 'VIRTUAL_PATIENT_COMPILE_FAILED'
  | 'VIRTUAL_PATIENT_EXPORT_UNAVAILABLE'
  | 'VIRTUAL_PATIENT_NOT_FOUND'
  | 'VIRTUAL_PATIENT_PACK_EXISTS'
  | 'VIRTUAL_PATIENT_RESEARCH_COHORT_FORBIDDEN'
  | 'VIRTUAL_PATIENT_VERSION_CONFLICT'

export class VirtualPatientError extends Error {
  readonly code: VirtualPatientErrorCode
  readonly status: 400 | 403 | 404 | 409 | 503

  constructor(
    code: VirtualPatientErrorCode,
    message: string,
    status?: 400 | 403 | 404 | 409 | 503,
  ) {
    super(message)
    this.name = 'VirtualPatientError'
    this.code = code
    if (status !== undefined) {
      this.status = status
    } else if (code === 'ROLE_NOT_ALLOWED' || code === 'VIRTUAL_PATIENT_RESEARCH_COHORT_FORBIDDEN') {
      this.status = 403
    } else if (code === 'VIRTUAL_PATIENT_NOT_FOUND') {
      this.status = 404
    } else if (code === 'DEIDENTIFICATION_ATTESTATION_REQUIRED') {
      this.status = 400
    } else if (code === 'VIRTUAL_PATIENT_EXPORT_UNAVAILABLE') {
      this.status = 503
    } else {
      this.status = 409
    }
  }
}

export type ClinicalBenchmarkErrorCode =
  | 'BENCHMARK_RUN_NOT_FOUND'
  | 'INVALID_PATCH_TARGET_KIND'
  | 'INVALID_REGRESSION_EVIDENCE'
  | 'INVALID_TRAJECTORY_REF'
  | 'REGRESSION_EXAM_REQUIRED'
  | 'ROLE_NOT_ALLOWED'
  | 'SKILL_PATCH_ALREADY_DECIDED'
  | 'SKILL_PATCH_IMMUTABLE_BOUNDARY'
  | 'SKILL_PATCH_NOT_FOUND'
  | 'VIRTUAL_PATIENT_NOT_FOUND'

export class ClinicalBenchmarkError extends Error {
  readonly code: ClinicalBenchmarkErrorCode
  readonly status: 400 | 403 | 404 | 409
  readonly details: Record<string, unknown> | undefined

  constructor(
    code: ClinicalBenchmarkErrorCode,
    message: string,
    status?: 400 | 403 | 404 | 409,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ClinicalBenchmarkError'
    this.code = code
    this.details = details
    if (status !== undefined) {
      this.status = status
    } else if (code === 'ROLE_NOT_ALLOWED' || code === 'SKILL_PATCH_IMMUTABLE_BOUNDARY') {
      this.status = 403
    } else if (
      code === 'BENCHMARK_RUN_NOT_FOUND'
      || code === 'SKILL_PATCH_NOT_FOUND'
      || code === 'VIRTUAL_PATIENT_NOT_FOUND'
    ) {
      this.status = 404
    } else if (
      code === 'INVALID_PATCH_TARGET_KIND'
      || code === 'INVALID_REGRESSION_EVIDENCE'
      || code === 'INVALID_TRAJECTORY_REF'
    ) {
      this.status = 400
    } else {
      this.status = 409
    }
  }
}
