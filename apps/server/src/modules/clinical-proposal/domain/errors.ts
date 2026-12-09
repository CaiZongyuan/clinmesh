import { CLINICAL_PROPOSAL_ERROR_CODES } from '@clinmesh/contracts/clinical-proposal'

export type ClinicalProposalErrorCode =
  | (typeof CLINICAL_PROPOSAL_ERROR_CODES)[keyof typeof CLINICAL_PROPOSAL_ERROR_CODES]
  | 'OPERATION_IDENTITY_NOT_ALLOWED'
  | 'ROLE_NOT_ALLOWED'

export type ClinicalProposalErrorStatus = 400 | 403 | 404 | 409 | 422

export class ClinicalProposalError extends Error {
  readonly code: ClinicalProposalErrorCode
  readonly status: ClinicalProposalErrorStatus
  readonly details: Record<string, unknown> | undefined

  constructor(
    code: ClinicalProposalErrorCode,
    message: string,
    status: ClinicalProposalErrorStatus,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ClinicalProposalError'
    this.code = code
    this.status = status
    this.details = details
  }
}
