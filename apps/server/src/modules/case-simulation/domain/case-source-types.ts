import type {
  ScenarioGenerationRequest,
  ScenarioProviderCapabilities,
  SyntheaCnLocalizationProvenance,
  SyntheaTranslationWarning,
} from '@clinmesh/contracts/scenario'
import { canonicalJsonHash } from './canonical-json.ts'

export interface CaseSourceKeepCriteria {
  activeAny: string[]
  activeNone: string[]
  observations?: Array<{
    code: string
    valueAny: string[]
  }> | undefined
}

export interface SourcePatientArtifact {
  format: 'fhir-r4-bundle' | 'fhir-r5-bundle'
  hash: string
  localization?: SyntheaCnLocalizationProvenance
  translationWarning?: SyntheaTranslationWarning
  patientId: string
  raw: unknown
}

export interface SourcePatientCorpus {
  kind: 'synthea-r4'
  sources: SourcePatientArtifact[]
}

export const sourceArtifactHash = canonicalJsonHash

/**
 * Legacy test-fixture generation provider contract.
 * Production runtime has retired Synthea dynamic generation in favour of
 * `GoldenCaseCompiler` + Authored Case Packs; callers may still inject a
 * deterministic stub provider in tests.
 */
export interface ScenarioGenerationProvider {
  capabilities(): Promise<ScenarioProviderCapabilities>
  generate(
    request: ScenarioGenerationRequest,
    signal?: AbortSignal,
    keep?: CaseSourceKeepCriteria,
  ): Promise<SourcePatientCorpus>
}

export class ScenarioGenerationProviderError extends Error {
  readonly code: string

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ScenarioGenerationProviderError'
    this.code = code
  }
}
