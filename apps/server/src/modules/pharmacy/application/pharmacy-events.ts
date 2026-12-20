import type { ClinicalQualityCheck } from '@clinmesh/contracts/clinical-quality'
import type { ApiConflict } from '@clinmesh/contracts/his'
import {
  PharmacyError,
  type PharmacyContextPort,
  type PharmacyErrorStatus,
  type PharmacyWorkflowErrorCode,
} from '../ports.ts'

export function createPharmacyWorkflowError(
  contextPort: PharmacyContextPort,
  code: PharmacyWorkflowErrorCode,
  message: string,
  conflict?: ApiConflict,
  reason?: string,
  clinicalQuality?: ClinicalQualityCheck,
  details?: Record<string, unknown>,
): Error {
  if (contextPort.createWorkflowError !== undefined) {
    return contextPort.createWorkflowError(code, message, conflict, reason, clinicalQuality, details)
  }
  return new PharmacyError(
    code,
    message,
    code === 'ROLE_NOT_ALLOWED' ? 403 : 409,
    conflict,
    reason,
    clinicalQuality,
    details,
  )
}

export function createPharmacyInpatientError(
  contextPort: PharmacyContextPort,
  code: string,
  message: string,
  status: PharmacyErrorStatus = 409,
  reason?: string,
  clinicalQuality?: ClinicalQualityCheck,
): Error {
  if (contextPort.createInpatientError !== undefined) {
    return contextPort.createInpatientError(code, message, status, reason, clinicalQuality)
  }
  return new PharmacyError(code, message, status, undefined, reason, clinicalQuality)
}
