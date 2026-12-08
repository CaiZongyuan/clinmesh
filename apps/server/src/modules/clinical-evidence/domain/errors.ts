import type { ExamCaseResult, ExamLayerFailureCountMap } from '@clinmesh/contracts/disease-pack-exam'

export class ClinicalFactLedgerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 503,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'ClinicalFactLedgerError'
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
    readonly status: 400 | 403 | 404 | 409 | 503 = 409,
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
