import type { ClinicalQualityCheck } from '@clinmesh/contracts/clinical-quality'

export type InpatientErrorStatus = 400 | 403 | 404 | 409 | 503

export class InpatientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: InpatientErrorStatus = 409,
    readonly reason?: string,
    readonly clinicalQuality?: ClinicalQualityCheck,
  ) {
    super(message)
    this.name = 'InpatientError'
  }
}
