import {
  patientPersonaContentSchema,
  type PatientPersonaContent,
} from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import { canonicalJsonHash } from './canonical-json.ts'
import { personaLeaksDiagnosis, type PersonaResource } from './persona-leak-guard.ts'

export const goldenCaseOriginSchema = z.enum([
  'authored-synthetic',
  'open-dataset',
  'deidentified-real',
])
export type GoldenCaseOrigin = z.infer<typeof goldenCaseOriginSchema>

export const caseSourceFormatSchema = z.enum([
  'fhir-r4-bundle',
  'fhir-r5-bundle',
])
export type CaseSourceFormat = z.infer<typeof caseSourceFormatSchema>

export const caseSourceProvenanceSchema = z.object({
  origin: goldenCaseOriginSchema,
  sourceId: z.string().trim().min(1).max(256),
  datasetId: z.string().trim().min(1).max(256).optional(),
  releaseVersion: z.string().trim().min(1).max(128).optional(),
  deidentificationAttestationRef: z.string().trim().min(1).max(512).optional(),
}).strict()
export type CaseSourceProvenance = z.infer<typeof caseSourceProvenanceSchema>

export const goldenCaseSourceInputSchema = z.object({
  bundle: z.unknown(),
  format: caseSourceFormatSchema.default('fhir-r4-bundle'),
  indexEncounterReference: z.string().trim().min(1).max(512).optional(),
  origin: goldenCaseOriginSchema,
  persona: patientPersonaContentSchema.optional(),
  provenance: caseSourceProvenanceSchema,
}).strict()
export type GoldenCaseSourceInput = z.input<typeof goldenCaseSourceInputSchema>

const referenceSchema = z.object({ reference: z.string().min(1).max(512) }).passthrough()
const resourceSchema = z.object({
  id: z.string().min(1),
  resourceType: z.string().min(1),
}).passthrough()
const collectionBundleSchema = z.object({
  entry: z.array(z.object({
    fullUrl: z.string().min(1).max(512).optional(),
    resource: resourceSchema,
  }).passthrough()).min(1).max(20_000),
  resourceType: z.literal('Bundle'),
  type: z.literal('collection'),
}).passthrough()
const flexibleBundleSchema = z.object({
  entry: z.array(z.object({
    fullUrl: z.string().min(1).max(512).optional(),
    resource: resourceSchema,
  }).passthrough()).min(1).max(20_000),
  resourceType: z.literal('Bundle'),
  type: z.enum(['collection', 'document', 'searchset']),
}).passthrough()

const clinicalResourceTypes = new Set([
  'Condition',
  'DiagnosticReport',
  'MedicationRequest',
  'Observation',
  'Procedure',
])
const sharedResourceTypes = new Set([
  'Location',
  'Organization',
  'Patient',
  'Practitioner',
  'PractitionerRole',
])
const excludedResourceTypes = new Set(['Claim', 'ExplanationOfBenefit'])

type Bundle = z.infer<typeof flexibleBundleSchema>
type Resource = z.infer<typeof resourceSchema>

export interface GoldenCaseVisibleHistoryItem {
  readonly clinicalDate: string
  readonly resourceType: string
  readonly sourceReference: string
  readonly title: string
}

export type SyntheaVisibleHistoryItem = GoldenCaseVisibleHistoryItem

export interface CompiledSyntheaIndexCase {
  caseType: 'follow-up' | 'new-problem' | 'preventive'
  hiddenResourceReferences: string[]
  indexEncounterReference: string
  visibleHistory: SyntheaVisibleHistoryItem[]
  visibleResourceReferences: string[]
}

export interface CompiledGoldenCaseResource {
  readonly resource: Readonly<Record<string, unknown>>
  readonly resourceType: string
  readonly sourceReference: string
}

export interface CompiledGoldenCaseExternalHistory {
  readonly readOnly: true
  readonly timeline: readonly GoldenCaseVisibleHistoryItem[]
  readonly visibleResourceReferences: readonly string[]
  readonly visibleResources: readonly CompiledGoldenCaseResource[]
}

export interface CompiledGoldenCaseTruth {
  readonly accessScope: 'administrator-only'
  readonly hiddenResourceReferences: readonly string[]
  readonly hiddenResources: readonly CompiledGoldenCaseResource[]
  readonly indexEncounterReference: string
}

export interface CompiledGoldenCase {
  readonly caseType: 'follow-up' | 'new-problem' | 'preventive'
  readonly caseTruth: CompiledGoldenCaseTruth
  readonly contentHash: string
  readonly externalHistory: CompiledGoldenCaseExternalHistory
  readonly format: CaseSourceFormat
  readonly indexCase: CompiledSyntheaIndexCase
  readonly origin: GoldenCaseOrigin
  readonly provenance: CaseSourceProvenance
}

export interface CompiledGoldenCasePack {
  readonly cases: readonly CompiledGoldenCase[]
  readonly contentHash: string
  readonly packId: string
  readonly version: string
}

export type GoldenCaseCompileErrorCode =
  | 'CASE_TRUTH_ISOLATION_VIOLATION'
  | 'DEIDENTIFICATION_ATTESTATION_REQUIRED'
  | 'FHIR_REFERENCE_INVALID'
  | 'INDEX_ENCOUNTER_NOT_FOUND'
  | 'ORIGIN_PROVENANCE_MISMATCH'
  | 'PERSONA_LEAKS_HIDDEN_DIAGNOSIS'

export class GoldenCaseCompileError extends Error {
  readonly code: GoldenCaseCompileErrorCode

  constructor(code: GoldenCaseCompileErrorCode, message: string) {
    super(message)
    this.name = 'GoldenCaseCompileError'
    this.code = code
  }
}

export class SyntheaIndexCaseError extends Error {
  readonly code = 'INDEX_ENCOUNTER_NOT_FOUND'

  constructor() {
    super('The Synthea Bundle has no qualifying clinical Encounter')
    this.name = 'SyntheaIndexCaseError'
  }
}

export class SyntheaIndexCaseReferenceError extends Error {
  readonly code = 'FHIR_R4_REFERENCE_INVALID'

  constructor() {
    super('The Synthea Bundle contains an unresolved local reference')
    this.name = 'SyntheaIndexCaseReferenceError'
  }
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child)
  }
  return value
}

function entryReference(entry: Bundle['entry'][number]): string {
  return entry.fullUrl ?? `${entry.resource.resourceType}/${entry.resource.id}`
}

function encounterAliases(entry: Bundle['entry'][number]): Set<string> {
  return new Set([entryReference(entry), `Encounter/${entry.resource.id}`])
}

function nestedString(value: unknown, ...path: string[]): string | undefined {
  let current = value
  for (const key of path) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return typeof current === 'string' && current.length > 0 ? current : undefined
}

function resourceEncounterReference(resource: Resource): string | undefined {
  return referenceSchema.safeParse(resource.encounter).data?.reference
}

/**
 * Extracts clinical timestamp across both FHIR R4 and FHIR R5 representations:
 * - R4 Encounter: `period.start` / `period.end`
 * - R5 Encounter: `actualPeriod.start` / `actualPeriod.end`
 * - R4/R5 Condition, Observation, Procedure, MedicationRequest, DiagnosticReport fields
 */
function clinicalDate(resource: Resource): string | undefined {
  const candidates = resource.resourceType === 'Encounter'
    ? [
        nestedString(resource, 'actualPeriod', 'start'),
        nestedString(resource, 'actualPeriod', 'end'),
        nestedString(resource, 'period', 'start'),
        nestedString(resource, 'period', 'end'),
      ]
    : [
        nestedString(resource, 'recordedDate'),
        nestedString(resource, 'created'),
        nestedString(resource, 'effectiveDateTime'),
        nestedString(resource, 'effectivePeriod', 'start'),
        nestedString(resource, 'authoredOn'),
        nestedString(resource, 'performedDateTime'),
        nestedString(resource, 'performedPeriod', 'start'),
        nestedString(resource, 'occurrenceDateTime'),
        nestedString(resource, 'occurrencePeriod', 'start'),
        nestedString(resource, 'onsetDateTime'),
        nestedString(resource, 'onsetPeriod', 'start'),
        nestedString(resource, 'issued'),
        nestedString(resource, 'started'),
        nestedString(resource, 'statusDate'),
        nestedString(resource, 'actualPeriod', 'start'),
        nestedString(resource, 'period', 'start'),
        nestedString(resource, 'manufactureDate'),
      ]
  return candidates.find(value => value !== undefined)
}

/** Supports both FHIR R4 (`reasonCode` / `reasonReference`) and R5 (`reason[].value`). */
function reasonPresent(encounter: Resource): boolean {
  if (Array.isArray(encounter.reasonCode) && encounter.reasonCode.length > 0) return true
  if (Array.isArray(encounter.reasonReference) && encounter.reasonReference.length > 0) return true
  if (Array.isArray(encounter.reason) && encounter.reason.length > 0) return true
  return false
}

function firstConceptDisplay(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const concept = value as Record<string, unknown>
  if (typeof concept.text === 'string' && concept.text.length > 0) return concept.text
  if (!Array.isArray(concept.coding)) return undefined
  for (const candidate of concept.coding) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue
    const display = (candidate as Record<string, unknown>).display
    if (typeof display === 'string' && display.length > 0) return display
  }
  return undefined
}

function historyTitle(resource: Resource): string {
  const code = firstConceptDisplay(resource.code)
  if (code !== undefined) return code
  if (resource.resourceType === 'MedicationRequest') {
    const r4Med = firstConceptDisplay(resource.medicationCodeableConcept)
    if (r4Med !== undefined) return r4Med
    if (typeof resource.medication === 'object' && resource.medication !== null) {
      const r5Med = firstConceptDisplay((resource.medication as Record<string, unknown>).concept)
      if (r5Med !== undefined) return r5Med
    }
  }
  if (resource.resourceType === 'Encounter') {
    if (Array.isArray(resource.reasonCode)) {
      for (const reason of resource.reasonCode) {
        const display = firstConceptDisplay(reason)
        if (display !== undefined) return display
      }
    }
    if (Array.isArray(resource.reason)) {
      for (const reason of resource.reason) {
        if (typeof reason !== 'object' || reason === null) continue
        const values = (reason as Record<string, unknown>).value
        if (!Array.isArray(values)) continue
        for (const item of values) {
          if (typeof item !== 'object' || item === null) continue
          const display = firstConceptDisplay((item as Record<string, unknown>).concept)
          if (display !== undefined) return display
        }
      }
    }
    return '就诊'
  }
  return resource.resourceType
}

function conditionCodes(entries: Bundle['entry']): Set<string> {
  const codes = new Set<string>()
  for (const entry of entries) {
    if (entry.resource.resourceType !== 'Condition') continue
    const concept = entry.resource.code
    if (typeof concept !== 'object' || concept === null || Array.isArray(concept)) continue
    const coding = (concept as Record<string, unknown>).coding
    if (!Array.isArray(coding)) continue
    for (const value of coding) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const code = (value as Record<string, unknown>).code
      if (typeof code === 'string' && code.length > 0) codes.add(code)
    }
  }
  return codes
}

function collectReferences(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(collectReferences)
  if (typeof value !== 'object' || value === null) return []
  return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => (
    key === 'reference' && typeof entry === 'string'
      ? [entry]
      : collectReferences(entry)
  ))
}

function referencedClosure(
  bundle: Bundle,
  initial: Bundle['entry'],
): Bundle['entry'] {
  const entriesByAlias = new Map<string, Bundle['entry'][number]>()
  for (const entry of bundle.entry) {
    entriesByAlias.set(entryReference(entry), entry)
    entriesByAlias.set(`${entry.resource.resourceType}/${entry.resource.id}`, entry)
  }
  const selected = new Map(initial.map(entry => [entryReference(entry), entry]))
  const pending = [...initial]
  while (pending.length > 0) {
    const current = pending.shift()!
    for (const reference of collectReferences(current.resource)) {
      const target = entriesByAlias.get(reference)
      if (
        target === undefined
        || sharedResourceTypes.has(target.resource.resourceType)
        || excludedResourceTypes.has(target.resource.resourceType)
        || selected.has(entryReference(target))
      ) continue
      selected.set(entryReference(target), target)
      pending.push(target)
    }
  }
  return [...selected.values()]
}

function partitionCaseBundle(
  bundle: Bundle,
  options: {
    readonly indexEncounterReference?: string | undefined
    readonly legacyErrors?: boolean | undefined
  } = {},
): {
  readonly indexCase: CompiledSyntheaIndexCase
  readonly hiddenEntries: Bundle['entry']
  readonly visibleEntries: Bundle['entry']
} {
  const knownReferences = new Set(bundle.entry.flatMap(entry => [
    entryReference(entry),
    `${entry.resource.resourceType}/${entry.resource.id}`,
  ]))
  if (bundle.entry.some(entry => collectReferences(entry.resource).some(reference => (
    !reference.startsWith('#') && !knownReferences.has(reference)
  )))) {
    if (options.legacyErrors === true) {
      throw new SyntheaIndexCaseReferenceError()
    }
    throw new GoldenCaseCompileError(
      'FHIR_REFERENCE_INVALID',
      'The Case Source Bundle contains an unresolved local reference',
    )
  }

  const candidates = bundle.entry.flatMap((entry) => {
    if (entry.resource.resourceType !== 'Encounter') return []
    const aliases = encounterAliases(entry)
    const directlyRelated = bundle.entry.filter(candidate => (
      !excludedResourceTypes.has(candidate.resource.resourceType)
      && aliases.has(resourceEncounterReference(candidate.resource) ?? '')
    ))
    const qualifying = directlyRelated.filter(candidate => (
      clinicalResourceTypes.has(candidate.resource.resourceType)
    ))
    if (!reasonPresent(entry.resource) && qualifying.length === 0) return []
    const date = clinicalDate(entry.resource)
    if (date === undefined || !Number.isFinite(Date.parse(date))) return []
    return [{ aliases, date, directlyRelated, entry }]
  }).toSorted((left, right) => (
    Date.parse(right.date) - Date.parse(left.date)
    || entryReference(left.entry).localeCompare(entryReference(right.entry))
  ))

  const index = options.indexEncounterReference === undefined
    ? candidates[0]
    : candidates.find(candidate => candidate.aliases.has(options.indexEncounterReference!))
  if (index === undefined) {
    if (options.legacyErrors === true) {
      throw new SyntheaIndexCaseError()
    }
    throw new GoldenCaseCompileError(
      'INDEX_ENCOUNTER_NOT_FOUND',
      'The Case Source Bundle has no qualifying clinical Encounter',
    )
  }

  const hiddenEntries = referencedClosure(bundle, [index.entry, ...index.directlyRelated])
  const hiddenReferences = new Set(hiddenEntries.map(entryReference))
  const indexTimestamp = Date.parse(index.date)
  const visibleEntries = bundle.entry.filter((entry) => {
    if (hiddenReferences.has(entryReference(entry))) return false
    if (sharedResourceTypes.has(entry.resource.resourceType)) return true
    const date = clinicalDate(entry.resource)
    return date !== undefined
      && Number.isFinite(Date.parse(date))
      && Date.parse(date) < indexTimestamp
  })
  const visibleHistory: GoldenCaseVisibleHistoryItem[] = visibleEntries.flatMap((entry) => {
    if (sharedResourceTypes.has(entry.resource.resourceType)) return []
    const date = clinicalDate(entry.resource)
    if (date === undefined) return []
    return [{
      clinicalDate: date,
      resourceType: entry.resource.resourceType,
      sourceReference: entryReference(entry),
      title: historyTitle(entry.resource),
    }]
  }).toSorted((left, right) => (
    Date.parse(left.clinicalDate) - Date.parse(right.clinicalDate)
    || left.sourceReference.localeCompare(right.sourceReference)
  ))

  const currentConditions = conditionCodes(hiddenEntries)
  const previousConditions = conditionCodes(visibleEntries)
  const caseType: CompiledSyntheaIndexCase['caseType'] = currentConditions.size === 0
    ? 'preventive'
    : [...currentConditions].some(code => previousConditions.has(code))
      ? 'follow-up'
      : 'new-problem'

  const hiddenResourceReferences = [...hiddenReferences].sort()
  const visibleResourceReferences = visibleEntries.map(entryReference).sort()
  for (const reference of visibleResourceReferences) {
    if (hiddenReferences.has(reference)) {
      throw new GoldenCaseCompileError(
        'CASE_TRUTH_ISOLATION_VIOLATION',
        `Resource ${reference} cannot appear in both Case Truth and External History`,
      )
    }
  }

  return {
    hiddenEntries,
    indexCase: {
      caseType,
      hiddenResourceReferences,
      indexEncounterReference: entryReference(index.entry),
      visibleHistory,
      visibleResourceReferences,
    },
    visibleEntries,
  }
}

/**
 * Provenance-neutral `Case Source -> Golden Case / Case Pack` compiler.
 *
 * Supports `authored-synthetic`, `open-dataset`, and `deidentified-real` origins
 * across FHIR R4 and FHIR R5 bundles while enforcing:
 * 1. Mandatory de-identification attestation for `deidentified-real` inputs.
 * 2. Hard partition between admin-only `Case Truth` and immutable read-only `External History`.
 * 3. Optional Patient Persona diagnosis leak check against hidden index conditions.
 */
export class GoldenCaseCompiler {
  compile(rawInput: GoldenCaseSourceInput): CompiledGoldenCase {
    const input = goldenCaseSourceInputSchema.parse(rawInput)
    if (input.origin !== input.provenance.origin) {
      throw new GoldenCaseCompileError(
        'ORIGIN_PROVENANCE_MISMATCH',
        `Case Source origin "${input.origin}" does not match provenance origin "${input.provenance.origin}"`,
      )
    }
    if (
      input.origin === 'deidentified-real'
      && input.provenance.deidentificationAttestationRef === undefined
    ) {
      throw new GoldenCaseCompileError(
        'DEIDENTIFICATION_ATTESTATION_REQUIRED',
        'De-identified real clinical Case Source requires a non-empty deidentificationAttestationRef',
      )
    }

    const bundle = flexibleBundleSchema.parse(input.bundle)
    const { hiddenEntries, indexCase, visibleEntries } = partitionCaseBundle(bundle, {
      indexEncounterReference: input.indexEncounterReference,
      legacyErrors: false,
    })

    if (input.persona !== undefined) {
      const hiddenResources = hiddenEntries.map(entry => entry.resource as PersonaResource)
      const visibleResources = visibleEntries.map(entry => entry.resource as PersonaResource)
      if (personaLeaksDiagnosis(input.persona as PatientPersonaContent, hiddenResources, visibleResources)) {
        throw new GoldenCaseCompileError(
          'PERSONA_LEAKS_HIDDEN_DIAGNOSIS',
          `Case Source "${input.provenance.sourceId}" persona leaks an undiagnosed hidden condition`,
        )
      }
    }

    const externalHistory: CompiledGoldenCaseExternalHistory = deepFreeze({
      readOnly: true as const,
      timeline: indexCase.visibleHistory.map(item => ({ ...item })),
      visibleResourceReferences: [...indexCase.visibleResourceReferences],
      visibleResources: visibleEntries.map(entry => ({
        resource: structuredClone(entry.resource) as Record<string, unknown>,
        resourceType: entry.resource.resourceType,
        sourceReference: entryReference(entry),
      })),
    })

    const caseTruth: CompiledGoldenCaseTruth = deepFreeze({
      accessScope: 'administrator-only' as const,
      hiddenResourceReferences: [...indexCase.hiddenResourceReferences],
      hiddenResources: hiddenEntries.map(entry => ({
        resource: structuredClone(entry.resource) as Record<string, unknown>,
        resourceType: entry.resource.resourceType,
        sourceReference: entryReference(entry),
      })),
      indexEncounterReference: indexCase.indexEncounterReference,
    })

    const contentHash = canonicalJsonHash({
      caseType: indexCase.caseType,
      format: input.format,
      hiddenResourceReferences: indexCase.hiddenResourceReferences,
      indexEncounterReference: indexCase.indexEncounterReference,
      origin: input.origin,
      provenance: input.provenance,
      visibleResourceReferences: indexCase.visibleResourceReferences,
      bundle,
    })

    return Object.freeze({
      caseTruth,
      caseType: indexCase.caseType,
      contentHash,
      externalHistory,
      format: input.format,
      indexCase,
      origin: input.origin,
      provenance: Object.freeze({ ...input.provenance }),
    })
  }

  compilePack(input: {
    readonly cases: readonly GoldenCaseSourceInput[]
    readonly packId: string
    readonly version: string
  }): CompiledGoldenCasePack {
    const compiledCases = input.cases.map(item => this.compile(item))
    const contentHash = canonicalJsonHash({
      cases: compiledCases.map(item => ({
        contentHash: item.contentHash,
        origin: item.origin,
        sourceId: item.provenance.sourceId,
      })),
      packId: input.packId,
      version: input.version,
    })
    return Object.freeze({
      cases: Object.freeze(compiledCases),
      contentHash,
      packId: input.packId,
      version: input.version,
    })
  }
}

export const defaultGoldenCaseCompiler = new GoldenCaseCompiler()

export function compileGoldenCase(input: GoldenCaseSourceInput): CompiledGoldenCase {
  return defaultGoldenCaseCompiler.compile(input)
}

export function compileGoldenCasePack(input: {
  readonly cases: readonly GoldenCaseSourceInput[]
  readonly packId: string
  readonly version: string
}): CompiledGoldenCasePack {
  return defaultGoldenCaseCompiler.compilePack(input)
}

/**
 * Compatibility entrypoint preserving exact R4 collection-bundle partitioning
 * and legacy error types for existing case-source tests and authored packs.
 */
export function compileSyntheaIndexCase(input: unknown): CompiledSyntheaIndexCase {
  const bundle = collectionBundleSchema.parse(input)
  return partitionCaseBundle(bundle, { legacyErrors: true }).indexCase
}
