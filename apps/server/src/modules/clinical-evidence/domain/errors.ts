import type { ExamCaseResult, ExamLayerFailureCountMap } from '@clinmesh/contracts/disease-pack-exam'
import type { ExternalReportIngestionChannel } from '@clinmesh/contracts/external-reports'

export class ClinicalFactLedgerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422 | 503,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'ClinicalFactLedgerError'
  }
}

export class ExternalReportIngestionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'ExternalReportIngestionError'
  }
}

export interface ExternalReportIdempotencyConflictDetails {
  readonly ingestionChannel: ExternalReportIngestionChannel
  readonly sourceSystem: string
  readonly fillerReportNo: string
  readonly sourceRevision: string
  readonly existingReceiptId: string
  readonly existingReportStatus: string
  readonly incomingReportStatus: string
  readonly existingContentSha256: string
  readonly incomingContentSha256: string
  readonly deadLetterFailureKind: 'idempotency-conflict'
  readonly shouldDeadLetter: boolean
}

export class ExternalReportIdempotencyConflictError extends Error {
  readonly code = 'EXTERNAL_REPORT_IDEMPOTENCY_CONFLICT' as const
  readonly status = 409 as const
  readonly deadLetterFailureKind = 'idempotency-conflict' as const

  constructor(
    message: string,
    readonly details: ExternalReportIdempotencyConflictDetails,
  ) {
    super(message)
    this.name = 'ExternalReportIdempotencyConflictError'
  }
}

export interface ExternalReportPatientUnmatchedDetails {
  readonly ingestionChannel: ExternalReportIngestionChannel
  readonly sourceSystem: string
  readonly fillerReportNo: string
  readonly externalPatientId?: string | undefined
  readonly patientId?: string | undefined
  readonly deadLetterFailureKind: 'patient-unmatched'
  readonly shouldDeadLetter: boolean
}

export class ExternalReportPatientUnmatchedError extends Error {
  readonly code = 'EXTERNAL_REPORT_PATIENT_UNMATCHED' as const
  readonly status = 422 as const
  readonly deadLetterFailureKind = 'patient-unmatched' as const

  constructor(
    message: string,
    readonly details: ExternalReportPatientUnmatchedDetails,
  ) {
    super(message)
    this.name = 'ExternalReportPatientUnmatchedError'
  }
}

export class ClinicalFindingLinkError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'ClinicalFindingLinkError'
  }
}

export class LocalSourceIngestionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'LocalSourceIngestionError'
  }
}

export class DiseasePackRuntimeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422 | 503 = 409,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'DiseasePackRuntimeError'
  }
}

export class DiseasePackExamGateError extends Error {
  readonly status = 409 as const
  readonly code = 'DSAP_EXAM_GATE_FAILED' as const

  constructor(
    message: string,
    readonly details: {
      readonly blocksActivation: true
      readonly packId: string
      readonly failedCases: readonly ExamCaseResult[]
      readonly layerFailures: ExamLayerFailureCountMap
      readonly reasonsZh: readonly string[]
      readonly regressionChecks: ReadonlyArray<{
        readonly packId: string
        readonly passed: boolean
        readonly passRate: number
      }>
    },
  ) {
    super(message)
    this.name = 'DiseasePackExamGateError'
  }
}

export class KnowledgePipelineError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'KnowledgePipelineError'
  }
}

export class KnowledgeSemanticError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'KnowledgeSemanticError'
  }
}
