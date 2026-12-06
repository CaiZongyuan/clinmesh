import { createHash } from 'node:crypto'
import {
  laboratoryServiceSnapshotSchema,
  type InvestigationGenerationCapability,
  type LaboratoryServiceSnapshot,
} from '@clinmesh/contracts/his'
import { referenceConceptSnapshotSchema } from '@clinmesh/contracts/reference-data'
import {
  investigationCodeableValueSchema,
  investigationResultContentSchema,
  investigationResultSnapshotSchema,
  type InvestigationResultContent,
  type InvestigationResultSnapshot,
} from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import {
  ChatCompletionsError,
  StructuredOutputValidationError,
  type JsonChatCompletionsProvider,
} from '../../../infrastructure/ai/openai-chat-completions.ts'
import {
  FhirRepository,
  WorkspaceRepository,
  type ClinMeshDatabase,
} from '../../../kernel/index.ts'
import {
  AdultReferenceApplicabilityError,
  adultReferenceGenerationPolicyVersion,
  adultReferenceRange,
  adultRuleProvenance,
  DiagnosticsRepository,
  exactAdultReferenceScalarResult,
  generateAdultReferenceResult,
  hasLaboratoryCriticalBounds,
  isLaboratoryValueCritical,
  selectAdultReferenceRule,
} from '../../diagnostics/index.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import { InvestigationGenerationError } from '../domain/errors.ts'
import {
  resolveObservationMapping,
  syntheticInvestigationReferenceRange,
} from '../domain/reference-coding-package.ts'
import {
  buildTruthStagePriority,
  readTruthStage,
  selectStageBucket,
  type CaseTruthStage,
} from '../domain/truth-stage.ts'
import { readUnconfiguredExamPolicy } from '../domain/virtual-patient-compiler.ts'
import type { InvestigationResultRepository } from '../infra/preparation-repository.ts'
import type { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'
import type { SyntheticPatientProfileRepository } from '../infra/synthetic-patient-profile-repository.ts'
import type { CaseSimulationAiPort } from '../ports.ts'
import { CaseSourceResolutionService } from './case-source-resolution.ts'

export { InvestigationGenerationError }

const promptVersion = 'investigation-result-v1'
const systemPrompt = [
  '你是中国门诊结构化检验结果生成器。',
  '只返回符合 JSON Schema 的 JSON，不要返回 Markdown。',
  '只生成请求中的一个项目，只返回数值、normal/high/low 判读和简短结论。',
  '不得修改项目编码、单位或参考范围，不得添加其他项目。',
].join('\n')
const promptHash = canonicalJsonHash({ promptVersion, systemPrompt })
const servicePromptVersion = 'investigation-result-v2'
const serviceSystemPrompt = [
  '你是中国门诊结构化检验结果生成器。',
  '只返回符合 JSON Schema 的 JSON，不要返回 Markdown。',
  '只生成 requestedResults 中缺失的项目，不得增加、删除或替换编码。',
  '逐项原样返回输入给定的单位和参考范围，并返回值、normal/high/low 判读和总结。',
  '结合正式诊断、已有正式检验、可见病史和私有病例证据生成相互一致的结果。',
].join('\n')
const servicePromptHash = canonicalJsonHash({
  promptVersion: servicePromptVersion,
  systemPrompt: serviceSystemPrompt,
})
const maximumAgentEvidenceItems = 20
const agentEvidenceResourceTypes = new Set(['Condition', 'Observation', 'Procedure'])

const agentOutputSchema = z.object({
  conclusion: z.string().trim().min(1).max(1_000),
  interpretation: z.enum(['normal', 'high', 'low']),
  value: z.number().finite(),
}).strict()

const serviceAgentOutputSchema = z.object({
  conclusion: z.string().trim().min(1).max(1_000),
  results: z.array(z.object({
    code: z.string().min(1).max(256),
    interpretation: z.enum(['normal', 'high', 'low']),
    referenceRange: z.object({
      high: z.number().finite().optional(),
      low: z.number().finite().optional(),
      text: z.string().min(1).max(500),
    }).strict(),
    unit: z.object({
      code: z.string().min(1).max(128),
      display: z.string().min(1).max(128),
      system: z.literal('http://unitsofmeasure.org'),
    }).strict().optional(),
    value: z.union([
      z.boolean(),
      z.number().finite(),
      z.string().min(1).max(1_000),
      investigationCodeableValueSchema,
    ]),
  }).strict()).min(1).max(128),
}).strict()

const materializedRequestSchema = z.object({
  admission_id: z.string().min(1).nullable(),
  clinical_case_id: z.string().min(1),
  authored_at: z.iso.datetime({ offset: true }),
  catalog_item_id: z.string().min(1),
  encounter_id: z.string().min(1),
  is_revisit: z.number().int().min(0).max(1),
  outpatient_case_id: z.string().min(1).nullable(),
  patient_id: z.string().min(1),
  profile_id: z.string().min(1),
  profile_revision: z.number().int().positive(),
  reference_json: z.string().min(1),
  result_snapshot_id: z.string().min(1).nullable(),
  service_snapshot_json: z.string().min(1).nullable(),
  synthetic_case_id: z.string().min(1),
  synthetic_case_revision: z.number().int().positive(),
}).strict()

const investigationResourceSchema = z.object({
  id: z.string().min(1),
  resourceType: z.string().min(1),
}).loose()

type Resource = z.infer<typeof investigationResourceSchema>
type RequestedConcept = z.infer<typeof referenceConceptSnapshotSchema>
type RequestRow = z.infer<typeof materializedRequestSchema>
type ServiceResultDefinition = LaboratoryServiceSnapshot['reportDefinition']['results'][number]
type RequestedLaboratory = NonNullable<RequestedConcept['laboratory']>
type AgentLaboratoryMetadata = RequestedLaboratory & {
  referenceRange: NonNullable<RequestedLaboratory['referenceRange']>
  resultType: 'quantity'
  unit: NonNullable<RequestedLaboratory['unit']>
}
type AgentGenerationPlan =
  | { capability: Extract<InvestigationGenerationCapability, { supported: false }> }
  | {
      capability: Extract<InvestigationGenerationCapability, { supported: true }>
      metadata: AgentLaboratoryMetadata
      referenceRange: AgentLaboratoryMetadata['referenceRange']
    }

export function investigationFailure(error: unknown): { code: string; message: string } {
  if (error instanceof ChatCompletionsError || error instanceof InvestigationGenerationError) {
    return { code: error.code, message: error.message }
  }
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return {
      code: 'INVESTIGATION_OUTPUT_INVALID',
      message: 'The Investigation Agent returned an invalid result',
    }
  }
  return {
    code: 'INVESTIGATION_GENERATION_FAILED',
    message: 'Investigation result generation failed',
  }
}

const invalidOutputMarker = 'investigation_output'

/**
 * The safe domain marker survives request budget exhaustion through the recovery's persisted
 * classification; only this service's own whitelisted marker is replayed as a clinical failure.
 */
function replayedInvalidOutput(error: unknown): InvestigationGenerationError | undefined {
  const seen = new Set<unknown>()
  while (error instanceof Error && !seen.has(error)) {
    if (
      error instanceof ChatCompletionsError
      && error.code === 'AI_RESPONSE_INVALID'
      && (
        error.validationIssues?.some(issue => issue.code === invalidOutputMarker) === true
        || (error.cause instanceof StructuredOutputValidationError && error.cause.code === invalidOutputMarker)
      )
    ) {
      return new InvestigationGenerationError(
        'INVESTIGATION_OUTPUT_INVALID',
        'The Investigation Agent returned an invalid result',
      )
    }
    seen.add(error)
    error = error.cause
  }
  return undefined
}

function conceptCodings(resource: Resource) {
  const code = typeof resource.code === 'object' && resource.code !== null
    ? resource.code as Record<string, unknown>
    : {}
  return (Array.isArray(code.coding) ? code.coding : []).flatMap((value) => {
    if (typeof value !== 'object' || value === null) return []
    const coding = value as Record<string, unknown>
    return typeof coding.code === 'string' && typeof coding.system === 'string'
      ? [{
          code: coding.code,
          display: typeof coding.display === 'string' ? coding.display : undefined,
          system: coding.system,
          version: coding.version,
        }]
      : []
  })
}

function clinicalTimestamp(resource: Resource): number {
  for (const key of ['effectiveDateTime', 'issued']) {
    const value = resource[key]
    if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return Date.parse(value)
  }
  return 0
}

function quantity(value: unknown) {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  if (typeof candidate.value !== 'number' || !Number.isFinite(candidate.value)) return undefined
  return {
    code: typeof candidate.code === 'string'
      ? candidate.code
      : typeof candidate.unit === 'string' ? candidate.unit : undefined,
    display: typeof candidate.unit === 'string'
      ? candidate.unit
      : typeof candidate.code === 'string' ? candidate.code : undefined,
    system: typeof candidate.system === 'string' ? candidate.system : undefined,
    value: candidate.value,
  }
}

const loincSystem = 'http://loinc.org'
const wst886System = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026'

function analyteCodings(loincCodes: readonly string[], wstCodes: readonly string[]) {
  return [
    ...loincCodes.map(code => ({ code, system: loincSystem, version: '2.83' })),
    ...wstCodes.map(code => ({ code, system: wst886System, version: '2026' })),
  ]
}

const analyteUnitConversions: ReadonlyArray<{
  codings: ReadonlyArray<{ code: string; system: string; version: string }>
  conversions: ReadonlyArray<{ convert: (value: number) => number; from: string; to: string }>
}> = [
  {
    codings: analyteCodings(['2160-0', '14682-9'], ['1700404A']),
    conversions: [
      { convert: value => value * 88.4, from: 'mg/dL', to: 'umol/L' },
      { convert: value => Number((value / 88.4).toFixed(2)), from: 'umol/L', to: 'mg/dL' },
    ],
  },
  {
    codings: analyteCodings(['2093-3', '14647-2', '2085-9', '14646-4', '2089-1', '13457-7', '18262-6'], ['2000104A', '2000304A', '2000404A']),
    conversions: [{ convert: value => value / 38.67, from: 'mg/dL', to: 'mmol/L' }],
  },
  {
    codings: analyteCodings(['2571-8', '14927-8'], ['2000204A']),
    conversions: [{ convert: value => value / 88.57, from: 'mg/dL', to: 'mmol/L' }],
  },
  {
    codings: analyteCodings(['4544-3', '20570-8'], ['0100501A']),
    conversions: [
      { convert: value => value / 100, from: '%', to: 'L/L' },
      { convert: value => value * 100, from: 'L/L', to: '%' },
    ],
  },
  {
    codings: analyteCodings(
      ['89579-7', '49563-0', '10839-9', '6598-7', '6597-9', '67151-1', '2639-3', '30934-4', '33762-6'],
      ['2100404B', '2100404A', '2100504A', '2100304A', '2100604A', '2100704A'],
    ),
    conversions: [
      { convert: value => value, from: 'pg/mL', to: 'ng/L' },
      { convert: value => value, from: 'ng/L', to: 'pg/mL' },
      { convert: value => value / 1000, from: 'ng/L', to: 'ng/mL' },
      { convert: value => value / 1000, from: 'pg/mL', to: 'ng/mL' },
      { convert: value => value * 1000, from: 'ng/mL', to: 'ng/L' },
      { convert: value => value * 1000, from: 'ug/L', to: 'ng/L' },
      { convert: value => value * 1000, from: 'ng/mL', to: 'pg/mL' },
      { convert: value => value * 1000, from: 'ug/L', to: 'pg/mL' },
      { convert: value => value / 1000, from: 'ng/L', to: 'ug/L' },
      { convert: value => value / 1000, from: 'pg/mL', to: 'ug/L' },
      { convert: value => value, from: 'ng/mL', to: 'ug/L' },
      { convert: value => value, from: 'ug/L', to: 'ng/mL' },
    ],
  },
  {
    codings: analyteCodings(['48065-7', '48066-5'], ['0501703A']),
    conversions: [
      { convert: value => value, from: 'ug/mL', to: 'mg/L' },
      { convert: value => value, from: 'ug/mL{FEU}', to: 'mg/L' },
      { convert: value => value, from: 'mg/L{FEU}', to: 'mg/L' },
      { convert: value => value / 1000, from: 'ng/mL', to: 'mg/L' },
      { convert: value => value / 1000, from: 'ng/mL{FEU}', to: 'mg/L' },
      { convert: value => value / 1000, from: 'ug/L', to: 'mg/L' },
      { convert: value => value / 1000, from: 'ug/L{FEU}', to: 'mg/L' },
      { convert: value => value, from: 'ng/mL', to: 'ug/L' },
      { convert: value => value, from: 'ng/mL{FEU}', to: 'ug/L' },
      { convert: value => value, from: 'ug/L{FEU}', to: 'ug/L' },
      { convert: value => value * 1000, from: 'mg/L', to: 'ug/L' },
      { convert: value => value * 1000, from: 'mg/L{FEU}', to: 'ug/L' },
      { convert: value => value * 1000, from: 'ug/mL', to: 'ug/L' },
      { convert: value => value * 1000, from: 'ug/mL{FEU}', to: 'ug/L' },
    ],
  },
  {
    codings: analyteCodings(['3094-0', '22664-7'], ['1700204A']),
    conversions: [{ convert: value => value / 2.801, from: 'mg/dL', to: 'mmol/L' }],
  },
  {
    codings: analyteCodings(['3084-1', '14933-6'], ['1700304A']),
    conversions: [{ convert: value => value * 59.48, from: 'mg/dL', to: 'umol/L' }],
  },
  {
    codings: analyteCodings(['17861-6', '2000-8'], ['1400705A']),
    conversions: [{ convert: value => value / 4.008, from: 'mg/dL', to: 'mmol/L' }],
  },
  {
    codings: analyteCodings(['2823-3', '2951-2', '2075-0'], ['1400605A', '1400205A', '1400505A']),
    conversions: [{ convert: value => value, from: 'meq/L', to: 'mmol/L' }],
  },
]

function convertAnalyteQuantityValue(
  definition: ServiceResultDefinition,
  observation: Resource,
  sourceUnitCode: string,
  targetUnitCode: string,
  sourceValue: number,
): number | undefined {
  const definitionCodings = [definition.referenceConcept, ...definition.alternateCodings]
  const observationCodings = conceptCodings(observation)
  for (const rule of analyteUnitConversions) {
    const matchesDefinition = definitionCodings.some(coding => rule.codings.some(expected => (
      coding.code === expected.code
      && coding.system === expected.system
      && coding.version === expected.version
    )))
    const matchesObservation = observationCodings.some(coding => rule.codings.some(expected => (
      coding.code === expected.code
      && coding.system === expected.system
      && (coding.version === undefined || coding.version === expected.version)
    )))
    if (!matchesDefinition || !matchesObservation) continue
    const conversion = rule.conversions.find(
      candidate => candidate.from === sourceUnitCode && candidate.to === targetUnitCode,
    )
    if (conversion !== undefined) return conversion.convert(sourceValue)
  }
  return undefined
}

function serviceQuantityValue(definition: ServiceResultDefinition, observation: Resource) {
  const sourceQuantity = observation.valueQuantity
  if (
    typeof sourceQuantity !== 'object'
    || sourceQuantity === null
    || !('code' in sourceQuantity)
    || typeof sourceQuantity.code !== 'string'
  ) {
    return undefined
  }
  const result = quantity(sourceQuantity)
  const unit = definition.unit
  if (result === undefined || result.code === undefined || unit === undefined || result.system !== unit.system) {
    return undefined
  }
  let value: number | undefined
  if (
    result.code === unit.code
    || (result.code === '10*3/uL' && unit.code === '10*9/L')
    || (result.code === '10*6/uL' && unit.code === '10*12/L')
  ) {
    value = result.value
  } else if (result.code === 'g/dL' && unit.code === 'g/L') {
    value = result.value * 10
  } else {
    const mapping = [definition.referenceConcept, ...definition.alternateCodings]
      .map(coding => resolveObservationMapping({ code: coding.code, system: coding.system, version: coding.version }))
      .find(candidate => candidate?.catalogItemId === 'lab-random-glucose')
    const matchingGlucose = mapping !== undefined && conceptCodings(observation).some(coding => (
      coding.code === mapping.coding.code && coding.system === mapping.coding.system
      && (coding.version === undefined || coding.version === mapping.coding.version)
    ))
    const multiplier = mapping?.unit.code === unit.code && matchingGlucose
      ? mapping.sourceUnits.find(source => source.unitCode === result.code)?.multiplier
      : undefined
    value = multiplier === undefined
      ? convertAnalyteQuantityValue(definition, observation, result.code, unit.code, result.value)
      : result.value * multiplier
  }
  return value !== undefined && Number.isFinite(value) ? value : undefined
}

function scalarValue(
  resource: Resource,
): boolean | string | z.infer<typeof investigationCodeableValueSchema> | undefined {
  if (typeof resource.valueBoolean === 'boolean') return resource.valueBoolean
  if (typeof resource.valueString === 'string') return resource.valueString
  if (typeof resource.valueCodeableConcept !== 'object' || resource.valueCodeableConcept === null) {
    return undefined
  }
  const concept = resource.valueCodeableConcept as Record<string, unknown>
  const coding = Array.isArray(concept.coding)
    ? concept.coding.find(item => typeof item === 'object' && item !== null)
    : undefined
  if (typeof coding === 'object' && coding !== null) {
    const code = (coding as Record<string, unknown>).code
    const display = (coding as Record<string, unknown>).display
    const system = (coding as Record<string, unknown>).system
    if (typeof code === 'string' && typeof display === 'string' && typeof system === 'string') {
      return investigationCodeableValueSchema.safeParse({ code, display, system }).data
    }
  }
  return typeof concept.text === 'string' ? concept.text : undefined
}

function sourceReferenceRange(resource: Resource) {
  const values = Array.isArray(resource.referenceRange) ? resource.referenceRange : []
  const first = values.find(value => typeof value === 'object' && value !== null) as
    | Record<string, unknown>
    | undefined
  if (first === undefined) return undefined
  const low = quantity(first.low)
  const high = quantity(first.high)
  return {
    ...(high === undefined ? {} : { high: high.value }),
    ...(low === undefined ? {} : { low: low.value }),
    text: typeof first.text === 'string' ? first.text : '来源 Observation 参考范围',
  }
}

function interpretationFor(
  value: number,
  range: { high?: number | undefined; low?: number | undefined },
): 'high' | 'low' | 'normal' {
  if (range.high !== undefined && value > range.high) return 'high'
  if (range.low !== undefined && value < range.low) return 'low'
  return 'normal'
}

function sourceInterpretation(
  resource: Resource,
  value: number,
  range: { high?: number | undefined; low?: number | undefined },
) {
  const interpretations = Array.isArray(resource.interpretation) ? resource.interpretation : []
  for (const interpretation of interpretations) {
    if (typeof interpretation !== 'object' || interpretation === null) continue
    const coding = (interpretation as Record<string, unknown>).coding
    if (!Array.isArray(coding)) continue
    for (const item of coding) {
      if (typeof item !== 'object' || item === null) continue
      const code = (item as Record<string, unknown>).code
      if (code === 'H') return 'high' as const
      if (code === 'L') return 'low' as const
      if (code === 'N') return 'normal' as const
    }
  }
  return interpretationFor(value, range)
}

function evidence(resources: Resource[]) {
  return resources
    .filter(resource => agentEvidenceResourceTypes.has(resource.resourceType))
    .toSorted((left, right) => (
      clinicalTimestamp(right) - clinicalTimestamp(left) || left.id.localeCompare(right.id)
    ))
    .slice(0, maximumAgentEvidenceItems)
    .map((resource) => {
      const valueQuantity = quantity(resource.valueQuantity)
      const scalar = typeof resource.valueString === 'string'
        || typeof resource.valueBoolean === 'boolean'
        ? resource.valueString ?? resource.valueBoolean
        : undefined
      const timestamp = clinicalTimestamp(resource)
      return {
        codings: conceptCodings(resource).slice(0, 5).map(({ code, display, system }) => ({ code, display, system })),
        resourceType: resource.resourceType,
        ...(timestamp === 0
          ? {}
          : { clinicalTime: new Date(timestamp).toISOString() }),
        ...(valueQuantity === undefined
          ? scalar === undefined ? {} : { value: scalar }
          : {
              value: {
                code: valueQuantity.code,
                display: valueQuantity.display,
                system: valueQuantity.system,
                value: valueQuantity.value,
              },
            }),
      }
    })
}

function codingKey(coding: { code: string; system: string }): string {
  return `${coding.system}|${coding.code}`
}

function hasPriorCoding(
  priorCodings: ReadonlySet<string>,
  codings: ReadonlyArray<{ code: string; system: string }>,
): boolean {
  return codings.some(coding => priorCodings.has(codingKey(coding)))
}

function selectExactObservation(
  hiddenResources: Resource[],
  codings: ReadonlyArray<{ code: string; system: string }>,
  stagePriority: readonly (CaseTruthStage | undefined)[],
): { observation: Resource; stage: CaseTruthStage | undefined } | undefined {
  const matches = hiddenResources
    .filter(resource => resource.resourceType === 'Observation')
    .filter(resource => conceptCodings(resource).some(coding => codings.some(candidate => (
      coding.system === candidate.system && coding.code === candidate.code
    ))))
  const bucket = selectStageBucket(matches, readTruthStage, stagePriority)
  if (bucket === undefined) return undefined
  const observation = bucket.items.toSorted((left, right) => (
    clinicalTimestamp(right) - clinicalTimestamp(left) || left.id.localeCompare(right.id)
  ))[0]
  return observation === undefined ? undefined : { observation, stage: bucket.stage }
}

function exactObservation(
  hiddenResources: Resource[],
  requestedConcept: RequestedConcept,
  stagePriority: readonly (CaseTruthStage | undefined)[] = ['initial', undefined],
): { observation: Resource; stage: CaseTruthStage | undefined } | undefined {
  return selectExactObservation(hiddenResources, [requestedConcept], stagePriority)
}

function exactObservationForDefinition(
  hiddenResources: Resource[],
  definition: ServiceResultDefinition,
  stagePriority: readonly (CaseTruthStage | undefined)[] = ['initial', undefined],
): { observation: Resource; stage: CaseTruthStage | undefined } | undefined {
  return selectExactObservation(hiddenResources, [definition.referenceConcept, ...definition.alternateCodings], stagePriority)
}

function isAdultAtTime(birthDate: string, authoredAt: string): boolean {
  const age = (Date.parse(authoredAt) - Date.parse(birthDate)) / (365.2425 * 86_400_000)
  return Number.isFinite(age) && age >= 18 && age <= 120
}

function deterministicBaselineValueInRange(
  seedHex: string,
  range: { readonly low?: number | undefined; readonly high?: number | undefined },
): number | undefined {
  const hashFraction = (Number.parseInt(seedHex.slice(0, 8), 16) >>> 0) / 0xffffffff
  if (range.low !== undefined && range.high !== undefined && range.high >= range.low) {
    const span = range.high - range.low
    const raw = range.low + span * (0.3 + hashFraction * 0.4)
    return Number(raw.toFixed(span < 5 ? 2 : 1))
  }
  if (range.high !== undefined && range.high > 0) {
    const raw = range.high * (0.25 + hashFraction * 0.45)
    return Number(raw.toFixed(range.high < 5 ? 2 : 1))
  }
  if (range.low !== undefined) {
    const raw = range.low * (1.1 + hashFraction * 0.15)
    return Number(raw.toFixed(1))
  }
  return undefined
}

function agentLaboratoryMetadata(
  concept: RequestedConcept,
): AgentLaboratoryMetadata | undefined {
  const metadata = concept.laboratory
  const referenceRange = metadata?.referenceRange ?? (
    metadata?.unit === undefined
      ? undefined
      : syntheticInvestigationReferenceRange({
          code: concept.code,
          system: concept.system,
          unitCode: metadata.unit.code,
          unitDisplay: metadata.unit.display,
          version: concept.version,
        })
  )
  if (
    metadata?.resultType !== 'quantity'
    || metadata.unit === undefined
    || referenceRange === undefined
    || (referenceRange.low === undefined && referenceRange.high === undefined)
  ) return undefined
  return { ...metadata, referenceRange, resultType: 'quantity', unit: metadata.unit }
}

export interface InvestigationServiceOptions {
  readonly ai?: CaseSimulationAiPort | undefined
  readonly cases: SyntheticCaseRepository
  readonly caseSources?: CaseSourceResolutionService | undefined
  readonly database: ClinMeshDatabase
  readonly diagnostics?: DiagnosticsRepository | undefined
  readonly fhir?: FhirRepository | undefined
  readonly model?: string | undefined
  readonly profiles: SyntheticPatientProfileRepository
  readonly provider?: JsonChatCompletionsProvider | undefined
  readonly results: InvestigationResultRepository
  readonly workspaces?: WorkspaceRepository | undefined
}

export class InvestigationService {
  readonly #ai: CaseSimulationAiPort | undefined
  readonly #cases: SyntheticCaseRepository
  readonly #caseSources: CaseSourceResolutionService
  readonly #diagnostics: DiagnosticsRepository
  readonly #fhir: FhirRepository
  readonly #model: string | undefined
  readonly #profiles: SyntheticPatientProfileRepository
  readonly #provider: JsonChatCompletionsProvider | undefined
  readonly #results: InvestigationResultRepository
  readonly #workspaces: WorkspaceRepository

  constructor(input: InvestigationServiceOptions) {
    this.#ai = input.ai
    this.#cases = input.cases
    this.#diagnostics = input.diagnostics ?? new DiagnosticsRepository(input.database)
    this.#fhir = input.fhir ?? new FhirRepository(input.database)
    this.#workspaces = input.workspaces ?? new WorkspaceRepository(input.database)
    this.#caseSources = input.caseSources ?? new CaseSourceResolutionService(input.database, {
      diagnostics: this.#diagnostics,
      syntheticCases: input.cases,
    })
    this.#model = input.model
    this.#profiles = input.profiles
    this.#provider = input.provider ?? input.ai?.chatCompletions
    this.#results = input.results
  }

  generationCapabilityForCase(
    workspaceId: string,
    epoch: string,
    outpatientCaseId: string,
    concept: RequestedConcept,
  ): InvestigationGenerationCapability {
    const source = this.#caseSources.resolveForCase(workspaceId, epoch, outpatientCaseId)
    if (source === undefined || source.syntheticCaseId === null) {
      return { reason: 'no-case-source', supported: false }
    }
    const truth = this.#cases.getTruthForSimulator(workspaceId, source.syntheticCaseId)
    if (truth === undefined) return { reason: 'no-case-source', supported: false }
    const stagePriority = buildTruthStagePriority({
      isInpatient: source.admissionId !== null,
      isRepeat: false,
      isRevisit: source.isRevisit,
    })
    const exact = exactObservation(
      truth.hiddenResources.map(item => investigationResourceSchema.parse(item.resource)),
      concept,
      stagePriority,
    )
    const syntheticCase = this.#cases.get(workspaceId, source.syntheticCaseId)
    const profile = syntheticCase === undefined
      ? undefined
      : this.#profiles.getRevision(workspaceId, syntheticCase.profileId, syntheticCase.profileRevision)
    if (exact !== undefined) {
      try {
        this.#contentFromExactObservation(concept, exact.observation)
        return {
          source: profile?.source.providerId === 'clinmesh-authored' ? 'case-truth-exact' : 'synthea-exact',
          supported: true,
        }
      } catch (error) {
        if (error instanceof InvestigationGenerationError) {
          return { reason: 'exact-incompatible', supported: false }
        }
        throw error
      }
    }
    if (profile?.source.providerId === 'clinmesh-authored') {
      if (
        readUnconfiguredExamPolicy(profile.source.raw) === 'adult-reference-baseline'
        && agentLaboratoryMetadata(concept) !== undefined
      ) {
        return { source: 'case-truth-exact', supported: true }
      }
      return { reason: 'no-case-source', supported: false }
    }
    return this.#agentGenerationPlan(concept).capability
  }

  #assertRequestCurrent(workspaceId: string, epoch: string, requestId: string): void {
    const active = this.#workspaces.isEpochActive(workspaceId, epoch)
      && this.#diagnostics.isLaboratoryRequestInProgress({ workspaceId, epoch }, requestId)
    if (!active) {
      throw new InvestigationGenerationError(
        'INVESTIGATION_UNSUPPORTED',
        'The original laboratory request is no longer active',
      )
    }
  }

  async resolveForRequest(
    workspaceId: string,
    epoch: string,
    requestId: string,
    signal?: AbortSignal,
    generationAttempt?: number,
  ): Promise<InvestigationResultSnapshot | undefined> {
    const modelTaskId = `investigation:${epoch}:${requestId}`
      + (generationAttempt === undefined ? '' : `:retry:${generationAttempt}`)
    const requestRow = this.#diagnostics.findLaboratoryRequestForResolution(
      { workspaceId, epoch },
      requestId,
    )
    if (requestRow === undefined) return undefined
    const source = this.#caseSources.resolveForCase(workspaceId, epoch, requestRow.case_id)
    if (source === undefined) return undefined
    if (requestRow.result_snapshot_id !== null) {
      return this.#results.getById(workspaceId, requestRow.result_snapshot_id)
    }
    if (source.syntheticCaseId === null) {
      if (requestRow.service_snapshot_json !== null) {
        throw new InvestigationGenerationError(
          'INVESTIGATION_UNSUPPORTED',
          'The case has no synthetic case materialization to generate this laboratory service from',
        )
      }
      return undefined
    }
    const materializedRow = materializedRequestSchema.parse({
      admission_id: source.admissionId,
      authored_at: requestRow.authored_at,
      catalog_item_id: requestRow.catalog_item_id,
      clinical_case_id: source.clinicalCaseId,
      encounter_id: source.encounterId,
      is_revisit: source.isRevisit ? 1 : 0,
      outpatient_case_id: source.outpatientCaseId,
      patient_id: source.patientId,
      profile_id: source.profileId,
      profile_revision: source.profileRevision,
      reference_json: requestRow.reference_json,
      result_snapshot_id: requestRow.result_snapshot_id,
      service_snapshot_json: requestRow.service_snapshot_json,
      synthetic_case_id: source.syntheticCaseId,
      synthetic_case_revision: source.syntheticCaseRevision,
    })
    if (materializedRow.service_snapshot_json !== null) {
      this.#assertRequestCurrent(workspaceId, epoch, requestId)
      return this.#resolvePublishedService(
        workspaceId,
        epoch,
        materializedRow,
        laboratoryServiceSnapshotSchema.parse(JSON.parse(materializedRow.service_snapshot_json)),
        modelTaskId,
        requestId,
        signal,
      )
    }
    this.#assertRequestCurrent(workspaceId, epoch, requestId)
    const requestedConcept = referenceConceptSnapshotSchema.parse(JSON.parse(materializedRow.reference_json))
    const syntheticCase = this.#cases.get(workspaceId, materializedRow.synthetic_case_id)
    const truth = this.#cases.getTruthForSimulator(workspaceId, materializedRow.synthetic_case_id)
    const profile = this.#profiles.getRevision(
      workspaceId,
      materializedRow.profile_id,
      materializedRow.profile_revision,
    )
    if (syntheticCase === undefined || truth === undefined || profile === undefined) {
      throw new InvestigationGenerationError('INVESTIGATION_OUTPUT_INVALID', 'The Synthetic Case context is incomplete')
    }
    const hiddenResources = truth.hiddenResources.map(item => (
      investigationResourceSchema.parse(item.resource)
    ))
    const priorCodings = this.#priorEncounterObservationCodings(workspaceId, epoch, materializedRow.encounter_id)
    const isRepeat = hasPriorCoding(priorCodings, [requestedConcept])
    const stagePriority = buildTruthStagePriority({
      isInpatient: materializedRow.admission_id !== null,
      isRepeat,
      isRevisit: materializedRow.is_revisit === 1,
    })
    const exactMatch = exactObservation(hiddenResources, requestedConcept, stagePriority)
    const baseInput = {
      caseRevision: materializedRow.synthetic_case_revision,
      demographics: {
        birthDate: profile.demographics.birthDate,
        gender: profile.demographics.gender,
      },
      ...(materializedRow.is_revisit === 1 ? { isRevisit: true } : {}),
      ...(isRepeat ? { isRepeat: true } : {}),
      requestedConcept,
      sourceHash: syntheticCase.sourceHash,
      ...(exactMatch?.stage === undefined ? {} : { truthStage: exactMatch.stage }),
    }
    const exactInputHash = canonicalJsonHash(baseInput)
    const existingByEvidence = this.#results.getByEvidence(
      workspaceId,
      materializedRow.synthetic_case_id,
      materializedRow.catalog_item_id,
      exactInputHash,
    )
    if (existingByEvidence !== undefined) return existingByEvidence
    if (exactMatch !== undefined) {
      const content = this.#contentFromExactObservation(requestedConcept, exactMatch.observation)
      return this.#freeze({
        caseId: materializedRow.synthetic_case_id,
        catalogItemId: materializedRow.catalog_item_id,
        content,
        inputHash: exactInputHash,
        model: null,
        promptHash: null,
        promptVersion: null,
        requestedConcept,
        source: profile.source.providerId === 'clinmesh-authored' ? 'case-truth-exact' : 'synthea-exact',
        workspaceId,
      })
    }
    const unconfiguredExamPolicy = readUnconfiguredExamPolicy(profile.source.raw)
    if (profile.source.providerId === 'clinmesh-authored') {
      if (unconfiguredExamPolicy !== 'adult-reference-baseline') {
        throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '本病例未预置该检查')
      }
      if (!isAdultAtTime(profile.demographics.birthDate, materializedRow.authored_at)) {
        throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '检验成人参考基线不适用于该患者')
      }
      const baselineMetadata = agentLaboratoryMetadata(requestedConcept)
      if (baselineMetadata === undefined) {
        throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '该检验缺少成人参考区间，无法生成确定性基线')
      }
      const baselineInputHash = canonicalJsonHash({
        ...baseInput,
        unconfiguredExamPolicy,
      })
      const existingBaseline = this.#results.getByEvidence(
        workspaceId,
        materializedRow.synthetic_case_id,
        materializedRow.catalog_item_id,
        baselineInputHash,
      )
      if (existingBaseline !== undefined) return existingBaseline
      const baselineValue = deterministicBaselineValueInRange(baselineInputHash, baselineMetadata.referenceRange)
      if (baselineValue === undefined) {
        throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '该检验缺少有效成人参考区间')
      }
      const content = investigationResultContentSchema.parse({
        conclusion: '检验结果处于成人参考区间内（确定性合成成人基线）。',
        results: [{
          code: requestedConcept.code,
          display: requestedConcept.display,
          interpretation: interpretationFor(baselineValue, baselineMetadata.referenceRange),
          referenceRange: baselineMetadata.referenceRange,
          source: 'adult-reference-baseline',
          unit: baselineMetadata.unit,
          value: baselineValue,
        }],
      })
      return this.#freeze({
        caseId: materializedRow.synthetic_case_id,
        catalogItemId: materializedRow.catalog_item_id,
        content,
        inputHash: baselineInputHash,
        model: null,
        promptHash: null,
        promptVersion: null,
        requestedConcept,
        source: 'adult-reference-baseline',
        workspaceId,
      })
    }
    const agentPlan = this.#agentGenerationPlan(requestedConcept)
    if (!('metadata' in agentPlan) || this.#provider === undefined || this.#model === undefined) {
      throw new InvestigationGenerationError(
        'INVESTIGATION_UNSUPPORTED',
        'The requested investigation cannot be generated by the structured Investigation Agent',
      )
    }
    const { metadata, referenceRange } = agentPlan
    const payload = {
      ...baseInput,
      privateCaseEvidence: evidence(hiddenResources),
      referenceRange,
      resultType: metadata.resultType,
      unit: metadata.unit,
      visibleHistory: this.#cases.listRecentVisibleHistory({
        caseId: materializedRow.synthetic_case_id,
        limit: maximumAgentEvidenceItems,
        workspaceId,
      }),
    }
    const inputHash = canonicalJsonHash(payload)
    const existingAgentSnapshot = this.#results.getByEvidence(
      workspaceId,
      materializedRow.synthetic_case_id,
      materializedRow.catalog_item_id,
      inputHash,
    )
    if (existingAgentSnapshot !== undefined) return existingAgentSnapshot
    const validateInterpretation = (output: z.infer<typeof agentOutputSchema>) => {
      if (output.interpretation !== interpretationFor(output.value, referenceRange)) {
        throw new InvestigationGenerationError(
          'INVESTIGATION_OUTPUT_INVALID',
          'The Investigation Agent interpretation conflicts with the reference range',
        )
      }
    }
    const completion = await this.#provider.completeJson({
      onBeforeRequest: () => this.#assertRequestCurrent(workspaceId, epoch, requestId),
      usageContext: {
        workspaceId,
        epoch,
        taskId: modelTaskId,
        caseId: materializedRow.clinical_case_id,
        encounterId: materializedRow.encounter_id,
        stage: 'investigation',
        trigger: generationAttempt === undefined ? 'automatic' : 'recovery',
        sources: [{ kind: 'report', id: requestId, relationship: 'trigger' }],
      },
      jsonSchema: z.toJSONSchema(agentOutputSchema) as Record<string, unknown>,
      model: await this.#ai?.bindModel?.(workspaceId, modelTaskId, this.#model, signal) ?? this.#model,
      schemaName: 'investigation_result',
      ...(signal === undefined ? {} : { signal }),
      systemPrompt,
      userPayload: payload,
      validate: (value) => {
        const parsed = agentOutputSchema.safeParse(value)
        if (!parsed.success) return false
        try {
          validateInterpretation(parsed.data)
        } catch {
          throw new StructuredOutputValidationError(invalidOutputMarker, '')
        }
        return true
      },
    }).catch((error: unknown) => {
      throw replayedInvalidOutput(error) ?? error
    })
    const output = agentOutputSchema.parse(JSON.parse(completion.content))
    validateInterpretation(output)
    const content = investigationResultContentSchema.parse({
      conclusion: output.conclusion,
      results: [{
        code: requestedConcept.code,
        display: requestedConcept.display,
        interpretation: output.interpretation,
        referenceRange,
        unit: metadata.unit,
        value: output.value,
      }],
    })
    return this.#freeze({
      caseId: materializedRow.synthetic_case_id,
      catalogItemId: materializedRow.catalog_item_id,
      content,
      inputHash,
      model: completion.model,
      promptHash,
      promptVersion,
      requestedConcept,
      source: 'investigation-agent',
      workspaceId,
    })
  }

  async #resolvePublishedService(
    workspaceId: string,
    epoch: string,
    row: RequestRow,
    service: LaboratoryServiceSnapshot,
    modelTaskId: string,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<InvestigationResultSnapshot> {
    const syntheticCase = this.#cases.get(workspaceId, row.synthetic_case_id)
    const truth = this.#cases.getTruthForSimulator(workspaceId, row.synthetic_case_id)
    const profile = this.#profiles.getRevision(workspaceId, row.profile_id, row.profile_revision)
    if (syntheticCase === undefined || truth === undefined || profile === undefined) {
      throw new InvestigationGenerationError(
        'INVESTIGATION_OUTPUT_INVALID',
        'The Synthetic Case context is incomplete',
      )
    }
    const hiddenResources = truth.hiddenResources.map(item => (
      investigationResourceSchema.parse(item.resource)
    ))
    const adultRules = new Map<string, ReturnType<typeof selectAdultReferenceRule>>()
    let adultRuleError: AdultReferenceApplicabilityError | undefined
    if (service.sourceDataset?.datasetId === 'laboratory-cn') {
      try {
        for (const definition of service.reportDefinition.results) {
          adultRules.set(definition.referenceConcept.id, selectAdultReferenceRule(
            definition,
            profile.demographics,
            row.authored_at,
          ))
        }
      } catch (error) {
        if (!(error instanceof AdultReferenceApplicabilityError)) throw error
        adultRuleError = error
      }
    }
    const priorCodings = this.#priorEncounterObservationCodings(workspaceId, epoch, row.encounter_id)
    const exactResults = new Map<string, InvestigationResultContent['results'][number]>()
    const selectedTruthStages: Array<[string, CaseTruthStage]> = []
    for (const definition of service.reportDefinition.results) {
      const definitionCodings = [definition.referenceConcept, ...definition.alternateCodings]
      const stagePriority = buildTruthStagePriority({
        isInpatient: row.admission_id !== null,
        isRepeat: hasPriorCoding(priorCodings, definitionCodings),
        isRevisit: row.is_revisit === 1,
      })
      const exactMatch = exactObservationForDefinition(hiddenResources, definition, stagePriority)
      if (exactMatch === undefined) continue
      const exactResult = this.#contentFromServiceObservation(
        definition,
        exactMatch.observation,
        adultRules.get(definition.referenceConcept.id),
      )
      exactResults.set(
        definition.referenceConcept.code,
        service.sourceDataset === undefined
          ? exactResult
          : { ...exactResult, source: 'case-truth-exact' },
      )
      if (exactMatch.stage !== undefined) {
        selectedTruthStages.push([definition.referenceConcept.code, exactMatch.stage])
      }
    }
    const formalEvidence = this.#formalEvidence(
      workspaceId,
      epoch,
      row.patient_id,
      row.encounter_id,
    )
    const unconfiguredExamPolicy = readUnconfiguredExamPolicy(profile.source.raw)
    const missing = service.reportDefinition.results.filter(
      definition => !exactResults.has(definition.referenceConcept.code),
    )
    if (profile.source.providerId === 'clinmesh-authored' && missing.length > 0) {
      if (unconfiguredExamPolicy !== 'adult-reference-baseline') {
        throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '本病例未预置该检查')
      }
      if (!isAdultAtTime(profile.demographics.birthDate, row.authored_at)) {
        throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '检验成人参考基线不适用于该患者')
      }
    }
    if (adultRuleError !== undefined) {
      throw new InvestigationGenerationError('INVESTIGATION_OUTPUT_INVALID', adultRuleError.message)
    }
    const basePayload = {
      caseRevision: row.synthetic_case_revision,
      demographics: {
        birthDate: profile.demographics.birthDate,
        gender: profile.demographics.gender,
      },
      authoredAt: row.authored_at,
      exactResults: [...exactResults.values()],
      formalEvidence,
      requestedService: service,
      selectedAdultRules: [...adultRules.entries()],
      ...(selectedTruthStages.length === 0 ? {} : { selectedTruthStages }),
      ...(unconfiguredExamPolicy === 'adult-reference-baseline'
        ? { unconfiguredExamPolicy }
        : {}),
      sourceHash: syntheticCase.sourceHash,
    }
    const agentMissing = missing.filter(
      definition => !adultRules.has(definition.referenceConcept.id),
    )
    if (
      profile.source.providerId === 'clinmesh-authored'
      && unconfiguredExamPolicy === 'adult-reference-baseline'
      && agentMissing.length > 0
    ) {
      const inputHash = canonicalJsonHash(basePayload)
      const existing = this.#results.getByEvidence(
        workspaceId,
        row.synthetic_case_id,
        row.catalog_item_id,
        inputHash,
      )
      if (existing !== undefined) return existing
      const synthesizedResults = new Map<string, InvestigationResultContent['results'][number]>()
      for (const definition of missing) {
        const rule = adultRules.get(definition.referenceConcept.id)
        if (rule !== undefined) {
          synthesizedResults.set(
            definition.referenceConcept.code,
            generateAdultReferenceResult({
              definition,
              inputHash,
              rule,
              serviceVersion: service.version,
            }),
          )
          continue
        }
        const range = definition.referenceRange
          ?? (definition.unit === undefined
            ? undefined
            : syntheticInvestigationReferenceRange({
                code: definition.referenceConcept.code,
                system: definition.referenceConcept.system,
                unitCode: definition.unit.code,
                unitDisplay: definition.unit.display,
                version: definition.referenceConcept.version,
              }))
        const seedHex = canonicalJsonHash({ inputHash, code: definition.referenceConcept.code })
        const value = range === undefined ? undefined : deterministicBaselineValueInRange(seedHex, range)
        if (range === undefined || value === undefined) {
          throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '本病例未预置该检查且缺少成人参考区间')
        }
        synthesizedResults.set(definition.referenceConcept.code, {
          code: definition.referenceConcept.code,
          display: definition.referenceConcept.display,
          interpretation: interpretationFor(value, range),
          referenceRange: range,
          source: 'adult-reference-baseline',
          ...(definition.unit === undefined ? {} : { unit: definition.unit }),
          value,
        })
      }
      const exactCount = exactResults.size
      return this.#freeze({
        caseId: row.synthetic_case_id,
        catalogItemId: row.catalog_item_id,
        content: investigationResultContentSchema.parse({
          conclusion: service.reportDefinition.conclusionTemplate,
          results: service.reportDefinition.results.map(definition => (
            exactResults.get(definition.referenceConcept.code)
            ?? synthesizedResults.get(definition.referenceConcept.code)!
          )),
        }),
        inputHash,
        model: null,
        promptHash: null,
        promptVersion: null,
        requestedConcept: service.referenceConcept,
        source: exactCount === 0 ? 'adult-reference-baseline' : 'mixed',
        workspaceId,
      })
    }
    if (agentMissing.length === 0) {
      const inputHash = canonicalJsonHash(basePayload)
      const existing = this.#results.getByEvidence(
        workspaceId,
        row.synthetic_case_id,
        row.catalog_item_id,
        inputHash,
      )
      if (existing !== undefined) return existing
      const baselineResults = new Map(missing.map((definition) => {
        const rule = adultRules.get(definition.referenceConcept.id)!
        return [definition.referenceConcept.code, generateAdultReferenceResult({
          definition,
          inputHash,
          rule,
          serviceVersion: service.version,
        })] as const
      }))
      const baselineCount = baselineResults.size
      const exactCount = exactResults.size
      return this.#freeze({
        caseId: row.synthetic_case_id,
        catalogItemId: row.catalog_item_id,
        content: investigationResultContentSchema.parse({
          conclusion: service.reportDefinition.conclusionTemplate,
          results: service.reportDefinition.results.map(definition => (
            exactResults.get(definition.referenceConcept.code)
            ?? baselineResults.get(definition.referenceConcept.code)!
          )),
        }),
        inputHash,
        model: null,
        promptHash: null,
        promptVersion: null,
        ...(service.sourceDataset === undefined
          ? {}
          : {
              provenance: {
                datasetReleaseId: service.sourceDataset.releaseId,
                generationPolicyVersion: adultReferenceGenerationPolicyVersion,
                referenceReleaseId: service.referenceReleaseId,
                rules: service.reportDefinition.results.map(definition => adultRuleProvenance(
                  definition.referenceConcept.id,
                  adultRules.get(definition.referenceConcept.id)!,
                )),
              },
            }),
        requestedConcept: service.referenceConcept,
        source: baselineCount === 0
          ? profile.source.providerId === 'clinmesh-authored' ? 'case-truth-exact' : 'synthea-exact'
          : exactCount === 0 ? 'adult-reference-baseline' : 'mixed',
        workspaceId,
      })
    }
    if (this.#provider === undefined || this.#model === undefined) {
      throw new InvestigationGenerationError(
        'INVESTIGATION_UNSUPPORTED',
        'The structured Investigation Agent is not configured',
      )
    }
    const payload = {
      ...basePayload,
      privateCaseEvidence: evidence(hiddenResources),
      requestedResults: agentMissing,
      visibleHistory: this.#cases.listRecentVisibleHistory({
        caseId: row.synthetic_case_id,
        limit: maximumAgentEvidenceItems,
        workspaceId,
      }),
    }
    const inputHash = canonicalJsonHash(payload)
    const existing = this.#results.getByEvidence(
      workspaceId,
      row.synthetic_case_id,
      row.catalog_item_id,
      inputHash,
    )
    if (existing !== undefined) return existing
    const completion = await this.#provider.completeJson({
      onBeforeRequest: () => this.#assertRequestCurrent(workspaceId, epoch, requestId),
      usageContext: {
        workspaceId,
        epoch,
        taskId: modelTaskId,
        caseId: row.clinical_case_id,
        encounterId: row.encounter_id,
        stage: 'investigation-service',
        trigger: 'automatic',
        sources: [{ kind: 'report', id: requestId, relationship: 'trigger' }],
      },
      jsonSchema: z.toJSONSchema(serviceAgentOutputSchema) as Record<string, unknown>,
      model: await this.#ai?.bindModel?.(workspaceId, modelTaskId, this.#model, signal) ?? this.#model,
      schemaName: 'investigation_service_result',
      ...(signal === undefined ? {} : { signal }),
      systemPrompt: serviceSystemPrompt,
      userPayload: payload,
      validate: (value) => {
        const parsed = serviceAgentOutputSchema.safeParse(value)
        if (!parsed.success) return false
        try {
          this.#validatedServiceAgentResults(parsed.data, agentMissing)
        } catch (error) {
          if (!(error instanceof InvestigationGenerationError)) throw error
          throw new StructuredOutputValidationError(invalidOutputMarker, '')
        }
        return true
      },
    }).catch((error: unknown) => {
      throw replayedInvalidOutput(error) ?? error
    })
    const output = serviceAgentOutputSchema.parse(JSON.parse(completion.content))
    const generatedResults = this.#validatedServiceAgentResults(output, agentMissing)
    const baselineResults = new Map(missing.flatMap((definition) => {
      const rule = adultRules.get(definition.referenceConcept.id)
      return rule === undefined
        ? []
        : [[definition.referenceConcept.code, generateAdultReferenceResult({
            definition,
            inputHash,
            rule,
            serviceVersion: service.version,
          })] as const]
    }))
    const content = investigationResultContentSchema.parse({
      conclusion: output.conclusion,
      results: service.reportDefinition.results.map(definition => (
        exactResults.get(definition.referenceConcept.code)
        ?? baselineResults.get(definition.referenceConcept.code)
        ?? generatedResults.get(definition.referenceConcept.code)
      )),
    })
    return this.#freeze({
      caseId: row.synthetic_case_id,
      catalogItemId: row.catalog_item_id,
      content,
      inputHash,
      model: completion.model,
      promptHash: servicePromptHash,
      promptVersion: servicePromptVersion,
      requestedConcept: service.referenceConcept,
      source: exactResults.size > 0 || baselineResults.size > 0 ? 'mixed' : 'investigation-agent',
      workspaceId,
    })
  }

  #contentFromServiceObservation(
    definition: ServiceResultDefinition,
    observation: Resource,
    adultRule?: ReturnType<typeof selectAdultReferenceRule>,
  ): InvestigationResultContent['results'][number] {
    if (definition.valueType === 'quantity') {
      const value = serviceQuantityValue(definition, observation)
      if (value === undefined || definition.unit === undefined) {
        throw new InvestigationGenerationError(
          'INVESTIGATION_TRUTH_INCOMPATIBLE',
          'The exact Case Truth Observation conflicts with the Laboratory Service unit',
        )
      }
      const referenceRange = adultRule === undefined
        ? definition.referenceRange
        : adultReferenceRange(adultRule, definition.unit)
      return {
        code: definition.referenceConcept.code,
        ...(hasLaboratoryCriticalBounds(definition)
          ? { critical: isLaboratoryValueCritical(value, definition) }
          : {}),
        display: definition.referenceConcept.display,
        interpretation: interpretationFor(value, referenceRange),
        referenceRange,
        unit: definition.unit,
        value,
      }
    }
    const value = scalarValue(observation)
    if (adultRule !== undefined && definition.healthyStrategy === 'fixed-normal') {
      try {
        return exactAdultReferenceScalarResult({ definition, rule: adultRule, value })
      } catch (error) {
        if (!(error instanceof AdultReferenceApplicabilityError)) throw error
        throw new InvestigationGenerationError('INVESTIGATION_TRUTH_INCOMPATIBLE', error.message)
      }
    }
    if (
      value === undefined
      || definition.allowedValues?.some(item => canonicalJsonHash(item) === canonicalJsonHash(value)) !== true
    ) {
      throw new InvestigationGenerationError(
        'INVESTIGATION_TRUTH_INCOMPATIBLE',
        'The exact Case Truth Observation conflicts with the Laboratory Service value definition',
      )
    }
    return {
      code: definition.referenceConcept.code,
      display: definition.referenceConcept.display,
      interpretation: 'normal',
      referenceRange: definition.referenceRange,
      value,
    }
  }

  #validatedServiceAgentResult(
    definition: ServiceResultDefinition,
    generated: z.infer<typeof serviceAgentOutputSchema>['results'][number],
  ): InvestigationResultContent['results'][number] {
    if (
      canonicalJsonHash(generated.referenceRange) !== canonicalJsonHash(definition.referenceRange)
      || canonicalJsonHash(generated.unit ?? null) !== canonicalJsonHash(definition.unit ?? null)
    ) {
      throw new InvestigationGenerationError(
        'INVESTIGATION_OUTPUT_INVALID',
        'The Investigation Agent changed the Laboratory Service unit or reference range',
      )
    }
    if (definition.valueType === 'quantity') {
      if (
        typeof generated.value !== 'number'
        || generated.interpretation !== interpretationFor(generated.value, definition.referenceRange)
      ) {
        throw new InvestigationGenerationError(
          'INVESTIGATION_OUTPUT_INVALID',
          'The Investigation Agent value conflicts with the quantitative report definition',
        )
      }
    } else {
      const valueMatchesType = definition.valueType === 'boolean'
        ? typeof generated.value === 'boolean'
        : definition.valueType === 'string'
          ? typeof generated.value === 'string'
          : typeof generated.value === 'object'
      const allowed = definition.allowedValues?.some(
        value => canonicalJsonHash(value) === canonicalJsonHash(generated.value),
      ) === true
      if (!valueMatchesType || !allowed) {
        throw new InvestigationGenerationError(
          'INVESTIGATION_OUTPUT_INVALID',
          'The Investigation Agent value conflicts with the qualitative report definition',
        )
      }
    }
    return investigationResultContentSchema.shape.results.element.parse({
      code: definition.referenceConcept.code,
      ...(definition.valueType === 'quantity'
        && typeof generated.value === 'number'
        && hasLaboratoryCriticalBounds(definition)
        ? { critical: isLaboratoryValueCritical(generated.value, definition) }
        : {}),
      display: definition.referenceConcept.display,
      interpretation: generated.interpretation,
      referenceRange: generated.referenceRange,
      ...(generated.unit === undefined ? {} : { unit: generated.unit }),
      value: generated.value,
    })
  }

  #validatedServiceAgentResults(
    output: z.infer<typeof serviceAgentOutputSchema>,
    agentMissing: ServiceResultDefinition[],
  ): Map<string, InvestigationResultContent['results'][number]> {
    const outputByCode = new Map(output.results.map(result => [result.code, result]))
    if (
      outputByCode.size !== output.results.length
      || output.results.length !== agentMissing.length
      || agentMissing.some(definition => !outputByCode.has(definition.referenceConcept.code))
    ) {
      throw new InvestigationGenerationError(
        'INVESTIGATION_OUTPUT_INVALID',
        'The Investigation Agent changed the requested report closure',
      )
    }
    return new Map(agentMissing.map((definition) => {
      const generated = outputByCode.get(definition.referenceConcept.code)!
      return [definition.referenceConcept.code, this.#validatedServiceAgentResult(
        definition,
        generated,
      )] as const
    }))
  }

  #priorEncounterObservationCodings(
    workspaceId: string,
    epoch: string,
    encounterId: string,
  ): Set<string> {
    const jsons = this.#fhir.listEncounterFinalObservationJsons({ workspaceId, epoch }, encounterId)
    const codings = new Set<string>()
    for (const json of jsons) {
      const resource = investigationResourceSchema.parse(JSON.parse(json))
      for (const coding of conceptCodings(resource)) {
        codings.add(codingKey(coding))
      }
    }
    return codings
  }

  #formalEvidence(
    workspaceId: string,
    epoch: string,
    patientId: string,
    encounterId: string,
  ) {
    const jsons = this.#fhir.listFormalEvidenceJsons(
      { workspaceId, epoch },
      patientId,
      encounterId,
      maximumAgentEvidenceItems,
    )
    return evidence(jsons.map(json => investigationResourceSchema.parse(JSON.parse(json))))
  }

  #contentFromExactObservation(
    requestedConcept: z.infer<typeof referenceConceptSnapshotSchema>,
    observation: Resource,
  ): InvestigationResultContent {
    const result = quantity(observation.valueQuantity)
    if (result === undefined) {
      throw new InvestigationGenerationError(
        'INVESTIGATION_TRUTH_INCOMPATIBLE',
        'The exact Synthea Observation has an unsupported value type',
      )
    }
    const expectedUnit = requestedConcept.laboratory?.unit
    if (
      expectedUnit !== undefined
      && (result.code !== expectedUnit.code || result.system !== expectedUnit.system)
    ) {
      throw new InvestigationGenerationError(
        'INVESTIGATION_TRUTH_INCOMPATIBLE',
        'The exact Synthea Observation unit conflicts with the requested item',
      )
    }
    const unit = expectedUnit ?? (
      result.code === undefined || result.display === undefined
        ? undefined
        : {
            code: result.code,
            display: result.display,
            system: 'http://unitsofmeasure.org' as const,
          }
    )
    const referenceRange = sourceReferenceRange(observation)
      ?? requestedConcept.laboratory?.referenceRange
      ?? { text: '来源 Observation 未提供参考范围' }
    return investigationResultContentSchema.parse({
      conclusion: `${requestedConcept.display} ${result.value}${unit === undefined ? '' : ` ${unit.display}`}`,
      results: [{
        code: requestedConcept.code,
        display: requestedConcept.display,
        interpretation: sourceInterpretation(observation, result.value, referenceRange),
        referenceRange,
        ...(unit === undefined ? {} : { unit }),
        value: result.value,
      }],
    })
  }

  #agentGenerationPlan(concept: RequestedConcept): AgentGenerationPlan {
    const metadata = agentLaboratoryMetadata(concept)
    if (metadata === undefined) {
      return { capability: { reason: 'metadata-incomplete', supported: false } }
    }
    if (this.#provider === undefined || this.#model === undefined) {
      return { capability: { reason: 'agent-unavailable', supported: false } }
    }
    return {
      capability: { source: 'investigation-agent', supported: true },
      metadata,
      referenceRange: metadata.referenceRange,
    }
  }

  #freeze(input: Omit<InvestigationResultSnapshot, 'createdAt' | 'outputHash' | 'snapshotId'>) {
    const outputHash = canonicalJsonHash(input.content)
    const snapshotId = `investigation-result-${createHash('sha256')
      .update(`${input.workspaceId}:${input.caseId}:${input.catalogItemId}:${input.inputHash}`)
      .digest('hex')
      .slice(0, 32)}`
    return this.#results.createOrGet(investigationResultSnapshotSchema.parse({
      ...input,
      createdAt: new Date().toISOString(),
      outputHash,
      snapshotId,
    }))
  }
}
