export type ClinicalDataErrorCode =
  | 'UNAUTHORIZED'
  | 'CLINICAL_DATA_FORBIDDEN'
  | 'DEIDENTIFICATION_ATTESTATION_REQUIRED'
  | 'INVALID_REQUEST'
  | 'SCOPE_NOT_FOUND'
  | 'EXPORT_NOT_FOUND'
  | 'LINKED_RECORD_NOT_FOUND'
  | 'SNAPSHOT_CONFLICT'
  | 'SNAPSHOT_CORRUPTED'
  | 'CLINICAL_DATA_ERROR'

export class ClinicalDataError extends Error {
  readonly code: ClinicalDataErrorCode
  readonly status: 400 | 401 | 403 | 404 | 409 | 500
  readonly details?: unknown

  constructor(
    code: ClinicalDataErrorCode,
    message: string,
    status: 400 | 401 | 403 | 404 | 409 | 500 = 400,
    details?: unknown,
  ) {
    super(message)
    this.name = 'ClinicalDataError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}
