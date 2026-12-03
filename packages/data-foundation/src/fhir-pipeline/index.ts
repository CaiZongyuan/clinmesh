import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
  assetLicenseSchema,
  assetOriginSchema,
  assetSourceSchema,
  casePackSchema,
  clinMeshAssetManifestSchema,
  clinMeshDataContractSchema,
  dataClassificationSchema,
  datasetPackageSchema,
  deidentificationAttestationSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
  sha256HexSchema,
  type AssetLicense,
  type AssetOrigin,
  type AssetSource,
  type CasePack,
  type ClinMeshAssetManifest,
  type ClinMeshDataContract,
  type DataClassification,
  type DatasetPackage,
  type DeidentificationAttestation,
} from '@clinmesh/contracts/data-foundation'
import {
  patientPersonaContentSchema,
  type PatientPersonaContent,
} from '@clinmesh/contracts/scenario'
import type { CatalogAssetRecord, DataCatalogStore } from '../catalog.ts'
import {
  packDirectoryToBundle,
  type PackBundleResult,
  type PackMediaInput,
} from '../distribution.ts'
import type {
  ClinicalLakehouseStore,
  LakehouseSnapshotRecord,
} from '../lakehouse/index.ts'
import {
  validateRecordsAgainstContract,
  type ContractValidationResult,
} from '../schemas.ts'
import {
  evaluateViewDefinition,
  sqlOnFhirViewDefinitionSchema,
  type FhirBundleLike,
  type SqlOnFhirViewDefinition,
  type ViewDefinitionEvaluationResult,
} from '../sql-on-fhir.ts'
import {
  computeSha256Hex,
  contentAddressedBlobKey,
  type BlobStorePort,
} from '../storage.ts'

export const FHIR_CLINICAL_INGEST_RECIPE_ID = 'fhir-clinical-ingest'
export const FHIR_CLINICAL_INGEST_RECIPE_VERSION = '1.0.0'

// ── Schemas ───────────────────────────────────────────────────────────────────

const fhirResourceSchema = z.object({
  resourceType: z.string().min(1),
  id: z.string().min(1),
}).passthrough()

export const fhirInputBundleSchema = z.object({
  resourceType: z.literal('Bundle'),
  type: z.enum(['collection', 'document', 'searchset', 'transaction', 'batch']).default('collection'),
  entry: z.array(
    z.object({
      fullUrl: z.string().min(1).max(512).optional(),
      resource: fhirResourceSchema,
    }).passthrough(),
  ).min(1).max(20_000),
}).passthrough()

export type FhirInputBundle = z.infer<typeof fhirInputBundleSchema>
export type FhirResourceRecord = z.infer<typeof fhirResourceSchema>

export const goldenCaseHistoryItemSchema = z.object({
  clinicalDate: z.string().min(1),
  resourceType: z.string().min(1),
  sourceReference: z.string().min(1),
  title: z.string().min(1),
}).strict()

export const goldenCaseResourceEntrySchema = z.object({
  sourceReference: z.string().min(1),
  resourceType: z.string().min(1),
  resource: z.record(z.string(), z.unknown()),
}).strict()

export const goldenCaseArtifactSchema = z.object({
  schemaVersion: z.literal('clinmesh.golden-case.v1'),
  caseId: safeSingleSegmentIdSchema,
  packId: safeSingleSegmentIdSchema,
  packVersion: safeSingleSegmentVersionSchema,
  origin: assetOriginSchema,
  classification: dataClassificationSchema,
  sourceNamespace: z.string().min(1).max(512),
  deidentification: deidentificationAttestationSchema.optional(),
  patient: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    gender: z.enum(['female', 'male', 'other', 'unknown']),
    birthDate: z.iso.date(),
  }).strict(),
  caseType: z.enum(['follow-up', 'new-problem', 'preventive']),
  externalHistory: z.object({
    readOnly: z.literal(true),
    timeline: z.array(goldenCaseHistoryItemSchema),
    visibleResourceReferences: z.array(z.string().min(1)),
    visibleResources: z.array(goldenCaseResourceEntrySchema),
  }).strict(),
  caseTruth: z.object({
    accessScope: z.literal('administrator-only'),
    indexEncounterReference: z.string().min(1),
    hiddenResourceReferences: z.array(z.string().min(1)),
    hiddenResources: z.array(goldenCaseResourceEntrySchema),
  }).strict(),
  persona: z.object({
    content: patientPersonaContentSchema,
    model: z.string().min(1).max(256),
    version: z.string().min(1).max(128),
  }).strict(),
  mediaBindings: z.array(z.object({
    mediaId: z.string().min(1).max(256),
    modality: z.string().min(1).max(128),
    sha256: sha256HexSchema,
  }).strict()).default([]),
  contentHash: sha256HexSchema,
  createdAt: z.iso.datetime({ offset: true }),
}).strict().superRefine((artifact, ctx) => {
  const isDeidentifiedClassification =
    artifact.classification === 'public-deidentified'
    || artifact.classification === 'controlled-deidentified'

  if (artifact.origin === 'deidentified-real' && !isDeidentifiedClassification) {
    ctx.addIssue({
      code: 'custom',
      path: ['classification'],
      message: `Golden Case artifact with origin "deidentified-real" must use a deidentified classification ("public-deidentified" or "controlled-deidentified"), got "${artifact.classification}"`,
    })
  }

  const requiresAttestation = isDeidentifiedClassification || artifact.origin === 'deidentified-real'
  if (requiresAttestation && artifact.deidentification === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['deidentification'],
      message: `Golden Case artifact with classification "${artifact.classification}" and origin "${artifact.origin}" requires a deidentification attestation with noDirectIdentifiers: true`,
    })
  }
})

export type GoldenCaseArtifact = z.infer<typeof goldenCaseArtifactSchema>

export type FhirPipelineErrorCode =
  | 'BRONZE_ASSET_NOT_FOUND'
  | 'BRONZE_BLOB_CORRUPTED'
  | 'SILVER_ASSET_NOT_FOUND'
  | 'SILVER_CONTRACT_VIOLATION'
  | 'PHI_FIELD_VIOLATION'
  | 'PATIENT_NOT_FOUND'
  | 'PATIENT_ENCOUNTER_MISMATCH'
  | 'AMBIGUOUS_PATIENT_COHORT'
  | 'INDEX_ENCOUNTER_NOT_FOUND'
  | 'CASE_TRUTH_ISOLATION_VIOLATION'
  | 'PERSONA_LEAKS_HIDDEN_DIAGNOSIS'
  | 'FHIR_REFERENCE_INVALID'
  | 'DEIDENTIFICATION_ATTESTATION_REQUIRED'
  | 'LAKEHOUSE_TABLE_MISSING'

export class FhirPipelineError extends Error {
  readonly code: FhirPipelineErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: FhirPipelineErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'FhirPipelineError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const currentDir = dirname(fileURLToPath(import.meta.url))

export function resolveDefaultViewDefinitionsDir(repoRoot?: string): string {
  const candidates = [
    ...(repoRoot !== undefined ? [join(resolve(repoRoot), 'data', 'view-definitions')] : []),
    resolve(currentDir, '../../../../data/view-definitions'),
    resolve(process.cwd(), 'data/view-definitions'),
    resolve(process.cwd(), '../../data/view-definitions'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]!
}

export async function loadCanonicalViewDefinitions(
  viewDefinitionsDir?: string,
): Promise<SqlOnFhirViewDefinition[]> {
  const dir = resolve(viewDefinitionsDir ?? resolveDefaultViewDefinitionsDir())
  const entries = await readdir(dir, { withFileTypes: true })
  const viewFiles = entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.view.json'))
    .map(entry => entry.name)
    .toSorted()

  const defs: SqlOnFhirViewDefinition[] = []
  for (const fileName of viewFiles) {
    const raw = await readFile(join(dir, fileName), 'utf8')
    defs.push(sqlOnFhirViewDefinitionSchema.parse(JSON.parse(raw)))
  }
  return defs
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const entries = Object.keys(obj)
    .toSorted()
    .filter(key => obj[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
  return `{${entries.join(',')}}`
}

function nestedString(value: unknown, ...path: string[]): string | undefined {
  let cursor = value
  for (const key of path) {
    if (!isRecord(cursor)) return undefined
    cursor = cursor[key]
  }
  return typeof cursor === 'string' && cursor.length > 0 ? cursor : undefined
}

function ensureIsoOffsetDateTime(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    return trimmed
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
    return `${trimmed}Z`
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T00:00:00Z`
  }
  return trimmed
}

// ── Deterministic R4 -> R5 Normalization ──────────────────────────────────────

export interface R4ToR5NormalizationStats {
  readonly resourceCount: number
  readonly encounterPeriodsMapped: number
  readonly encounterReasonsMapped: number
  readonly encounterClassesMapped: number
  readonly medicationConceptsMapped: number
}

export interface NormalizedSilverBundleResult {
  readonly bundle: FhirInputBundle
  readonly sourceNamespace: string
  readonly stats: R4ToR5NormalizationStats
}

function withIsolatedSourceMeta(
  resource: Record<string, unknown>,
  sourceNamespace: string,
): Record<string, unknown> {
  const existingMeta = isRecord(resource.meta) ? { ...resource.meta } : {}
  const existingTags = Array.isArray(existingMeta.tag)
    ? existingMeta.tag.filter(
        tag => !(isRecord(tag) && tag.system === 'urn:clinmesh:source-namespace'),
      )
    : []
  return {
    ...resource,
    meta: {
      ...existingMeta,
      source: sourceNamespace,
      tag: [
        ...existingTags,
        {
          system: 'urn:clinmesh:source-namespace',
          code: sourceNamespace,
        },
      ],
    },
  }
}

/**
 * Deterministically normalizes a FHIR R4 or R5 Bundle into FHIR R5 (`5.0.0`)
 * Silver Case Source structure with an isolated `sourceNamespace`
 * (`<origin>:<datasetId>`) so external Case Sources are strictly read-only and
 * never conflated with local HIS operational resources.
 */
export function normalizeFhirBundleR4ToR5(
  bundleInput: unknown,
  options: { readonly sourceNamespace: string },
): NormalizedSilverBundleResult {
  const parsed = fhirInputBundleSchema.parse(bundleInput)
  let encounterPeriodsMapped = 0
  let encounterReasonsMapped = 0
  let encounterClassesMapped = 0
  let medicationConceptsMapped = 0

  const normalizedEntries = parsed.entry.map((entry) => {
    const cloned = structuredClone(entry.resource) as Record<string, unknown>
    const resourceType = String(cloned.resourceType)
    const id = String(cloned.id)

    if (resourceType === 'Encounter') {
      // R4 `period` -> R5 `actualPeriod`
      if (cloned.actualPeriod === undefined && isRecord(cloned.period)) {
        const period = cloned.period
        const normalizedPeriod: Record<string, unknown> = {}
        const start = ensureIsoOffsetDateTime(typeof period.start === 'string' ? period.start : undefined)
        const end = ensureIsoOffsetDateTime(typeof period.end === 'string' ? period.end : undefined)
        if (start !== undefined) normalizedPeriod.start = start
        if (end !== undefined) normalizedPeriod.end = end
        cloned.actualPeriod = normalizedPeriod
        delete cloned.period
        encounterPeriodsMapped += 1
      } else if (isRecord(cloned.actualPeriod)) {
        const start = ensureIsoOffsetDateTime(
          typeof cloned.actualPeriod.start === 'string' ? cloned.actualPeriod.start : undefined,
        )
        const end = ensureIsoOffsetDateTime(
          typeof cloned.actualPeriod.end === 'string' ? cloned.actualPeriod.end : undefined,
        )
        cloned.actualPeriod = {
          ...(start !== undefined ? { start } : {}),
          ...(end !== undefined ? { end } : {}),
        }
      }

      // R4 `reasonCode` -> R5 `reason[].value[].concept`
      if (cloned.reason === undefined && Array.isArray(cloned.reasonCode) && cloned.reasonCode.length > 0) {
        cloned.reason = cloned.reasonCode.map(concept => ({
          value: [{ concept }],
        }))
        delete cloned.reasonCode
        encounterReasonsMapped += 1
      }

      // R4 `class` (Coding) -> R5 `class` (CodeableConcept[])
      if (isRecord(cloned.class)) {
        cloned.class = [{ coding: [cloned.class] }]
        encounterClassesMapped += 1
      }
    } else if (resourceType === 'MedicationRequest') {
      // R4 `medicationCodeableConcept` -> R5 `medication.concept`
      if (cloned.medication === undefined && isRecord(cloned.medicationCodeableConcept)) {
        cloned.medication = { concept: cloned.medicationCodeableConcept }
        delete cloned.medicationCodeableConcept
        medicationConceptsMapped += 1
      } else if (cloned.medication === undefined && isRecord(cloned.medicationReference)) {
        cloned.medication = { reference: cloned.medicationReference }
        delete cloned.medicationReference
        medicationConceptsMapped += 1
      }
      if (typeof cloned.authoredOn === 'string') {
        cloned.authoredOn = ensureIsoOffsetDateTime(cloned.authoredOn)
      }
    } else if (resourceType === 'Condition') {
      if (typeof cloned.recordedDate === 'string') {
        cloned.recordedDate = ensureIsoOffsetDateTime(cloned.recordedDate)
      }
      if (typeof cloned.onsetDateTime === 'string') {
        cloned.onsetDateTime = ensureIsoOffsetDateTime(cloned.onsetDateTime)
      }
    } else if (resourceType === 'Observation') {
      if (typeof cloned.effectiveDateTime === 'string') {
        cloned.effectiveDateTime = ensureIsoOffsetDateTime(cloned.effectiveDateTime)
      }
      if (typeof cloned.issued === 'string') {
        cloned.issued = ensureIsoOffsetDateTime(cloned.issued)
      }
    } else if (resourceType === 'Procedure') {
      if (typeof cloned.performedDateTime === 'string') {
        cloned.performedDateTime = ensureIsoOffsetDateTime(cloned.performedDateTime)
      }
      if (typeof cloned.occurrenceDateTime === 'string') {
        cloned.occurrenceDateTime = ensureIsoOffsetDateTime(cloned.occurrenceDateTime)
      }
      if (isRecord(cloned.performedPeriod)) {
        const start = ensureIsoOffsetDateTime(
          typeof cloned.performedPeriod.start === 'string' ? cloned.performedPeriod.start : undefined,
        )
        const end = ensureIsoOffsetDateTime(
          typeof cloned.performedPeriod.end === 'string' ? cloned.performedPeriod.end : undefined,
        )
        cloned.performedPeriod = {
          ...cloned.performedPeriod,
          ...(start !== undefined ? { start } : {}),
          ...(end !== undefined ? { end } : {}),
        }
      }
      if (isRecord(cloned.occurrencePeriod)) {
        const start = ensureIsoOffsetDateTime(
          typeof cloned.occurrencePeriod.start === 'string' ? cloned.occurrencePeriod.start : undefined,
        )
        const end = ensureIsoOffsetDateTime(
          typeof cloned.occurrencePeriod.end === 'string' ? cloned.occurrencePeriod.end : undefined,
        )
        cloned.occurrencePeriod = {
          ...cloned.occurrencePeriod,
          ...(start !== undefined ? { start } : {}),
          ...(end !== undefined ? { end } : {}),
        }
      }
    } else if (resourceType === 'DiagnosticReport') {
      if (typeof cloned.effectiveDateTime === 'string') {
        cloned.effectiveDateTime = ensureIsoOffsetDateTime(cloned.effectiveDateTime)
      }
      if (typeof cloned.issued === 'string') {
        cloned.issued = ensureIsoOffsetDateTime(cloned.issued)
      }
      if (isRecord(cloned.effectivePeriod)) {
        const start = ensureIsoOffsetDateTime(
          typeof cloned.effectivePeriod.start === 'string' ? cloned.effectivePeriod.start : undefined,
        )
        const end = ensureIsoOffsetDateTime(
          typeof cloned.effectivePeriod.end === 'string' ? cloned.effectivePeriod.end : undefined,
        )
        cloned.effectivePeriod = {
          ...cloned.effectivePeriod,
          ...(start !== undefined ? { start } : {}),
          ...(end !== undefined ? { end } : {}),
        }
      }
    }

    const withMeta = withIsolatedSourceMeta(cloned, options.sourceNamespace) as FhirResourceRecord
    const fullUrl = entry.fullUrl ?? `${resourceType}/${id}`
    return {
      fullUrl,
      resource: withMeta,
    }
  })

  const normalizedBundle: FhirInputBundle = fhirInputBundleSchema.parse({
    resourceType: 'Bundle',
    type: 'collection',
    entry: normalizedEntries,
  })

  return {
    bundle: normalizedBundle,
    sourceNamespace: options.sourceNamespace,
    stats: {
      resourceCount: normalizedEntries.length,
      encounterPeriodsMapped,
      encounterReasonsMapped,
      encounterClassesMapped,
      medicationConceptsMapped,
    },
  }
}

// ── Silver Data Contracts & PHI Guard ─────────────────────────────────────────

function buildSilverTableContracts(datasetAssetId: string): Readonly<Record<string, ClinMeshDataContract>> {
  return {
    patient_demographics: clinMeshDataContractSchema.parse({
      schemaVersion: 'clinmesh.contract.v1',
      id: `${datasetAssetId}.patient_demographics.contract`,
      version: '1.0.0',
      assetId: datasetAssetId,
      title: 'Silver Patient Demographics Data Contract',
      fields: [
        { name: 'patient_id', type: 'string', required: true, nullable: false },
        { name: 'gender', type: 'string', required: true, nullable: false, allowedValues: ['male', 'female', 'other', 'unknown'] },
        { name: 'birth_date', type: 'date', required: true, nullable: false },
        { name: 'source_namespace', type: 'string', required: true, nullable: false },
      ],
      qualityRules: [
        { id: 'patient-row-count-min', kind: 'row-count-min', params: { min: 1 }, severity: 'error' },
        { id: 'patient-id-unique', kind: 'unique', field: 'patient_id', severity: 'error' },
        { id: 'patient-id-not-null', kind: 'not-null', field: 'patient_id', params: { rejectEmptyString: true }, severity: 'error' },
      ],
    }),
    clinical_encounters: clinMeshDataContractSchema.parse({
      schemaVersion: 'clinmesh.contract.v1',
      id: `${datasetAssetId}.clinical_encounters.contract`,
      version: '1.0.0',
      assetId: datasetAssetId,
      title: 'Silver Clinical Encounters Data Contract',
      fields: [
        { name: 'encounter_id', type: 'string', required: true, nullable: false },
        { name: 'patient_id', type: 'string', required: true, nullable: false },
        { name: 'period_start', type: 'datetime', required: true, nullable: false },
        { name: 'source_namespace', type: 'string', required: true, nullable: false },
      ],
      qualityRules: [
        { id: 'encounter-row-count-min', kind: 'row-count-min', params: { min: 1 }, severity: 'error' },
        { id: 'encounter-id-unique', kind: 'unique', field: 'encounter_id', severity: 'error' },
      ],
    }),
    clinical_conditions: clinMeshDataContractSchema.parse({
      schemaVersion: 'clinmesh.contract.v1',
      id: `${datasetAssetId}.clinical_conditions.contract`,
      version: '1.0.0',
      assetId: datasetAssetId,
      title: 'Silver Clinical Conditions Data Contract',
      fields: [
        { name: 'condition_id', type: 'string', required: true, nullable: false },
        { name: 'patient_id', type: 'string', required: true, nullable: false },
        { name: 'code', type: 'string', required: true, nullable: false },
        { name: 'source_namespace', type: 'string', required: true, nullable: false },
      ],
      qualityRules: [
        { id: 'condition-id-unique', kind: 'unique', field: 'condition_id', severity: 'error' },
        { id: 'condition-code-not-null', kind: 'not-null', field: 'code', params: { rejectEmptyString: true }, severity: 'error' },
      ],
    }),
    clinical_observations: clinMeshDataContractSchema.parse({
      schemaVersion: 'clinmesh.contract.v1',
      id: `${datasetAssetId}.clinical_observations.contract`,
      version: '1.0.0',
      assetId: datasetAssetId,
      title: 'Silver Clinical Observations Data Contract',
      fields: [
        { name: 'observation_id', type: 'string', required: true, nullable: false },
        { name: 'patient_id', type: 'string', required: true, nullable: false },
        { name: 'code', type: 'string', required: true, nullable: false },
        { name: 'source_namespace', type: 'string', required: true, nullable: false },
      ],
      qualityRules: [
        { id: 'observation-id-unique', kind: 'unique', field: 'observation_id', severity: 'error' },
        { id: 'observation-code-not-null', kind: 'not-null', field: 'code', params: { rejectEmptyString: true }, severity: 'error' },
      ],
    }),
  }
}

const RAW_SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/
const RAW_CN_NATIONAL_ID_RE = /\b(?!990000)[1-8]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/
const RAW_CN_MOBILE_RE = /\b1[3-9]\d{9}\b/

export interface SilverQualityReport {
  readonly passed: boolean
  readonly errorCount: number
  readonly warningCount: number
  readonly phiViolations: readonly string[]
  readonly contractResults: readonly ContractValidationResult[]
  readonly contracts: readonly ClinMeshDataContract[]
}

function detectRawPhiViolations(bundle: FhirInputBundle): string[] {
  const violations: string[] = []
  for (const entry of bundle.entry) {
    const resource = entry.resource
    if (resource.resourceType === 'Patient') {
      if (Array.isArray(resource.photo) && resource.photo.length > 0) {
        violations.push(`Patient/${resource.id}: forbidden Patient.photo binary present in de-identified input`)
      }
      if (Array.isArray(resource.identifier)) {
        for (const ident of resource.identifier) {
          if (!isRecord(ident)) continue
          const sys = typeof ident.system === 'string' ? ident.system.toLowerCase() : ''
          const val = typeof ident.value === 'string' ? ident.value.trim() : ''
          if (sys.includes('us-ssn') || RAW_SSN_RE.test(val)) {
            violations.push(`Patient/${resource.id}: forbidden SSN identifier detected`)
          }
          if (RAW_CN_NATIONAL_ID_RE.test(val)) {
            violations.push(`Patient/${resource.id}: forbidden real resident national ID detected`)
          }
        }
      }
      if (Array.isArray(resource.telecom)) {
        for (const item of resource.telecom) {
          if (!isRecord(item)) continue
          const system = typeof item.system === 'string' ? item.system : ''
          const value = typeof item.value === 'string' ? item.value.trim() : ''
          if (system === 'phone' && value.length > 0 && !value.startsWith('100') && !value.startsWith('555-')) {
            if (RAW_CN_MOBILE_RE.test(value) || /\d{7,}/.test(value)) {
              violations.push(`Patient/${resource.id}: forbidden non-synthetic phone telecom detected`)
            }
          }
          if (system === 'email' && value.length > 0 && !/\.(?:test|example|invalid)$/i.test(value)) {
            violations.push(`Patient/${resource.id}: forbidden non-synthetic email telecom detected`)
          }
        }
      }
    }
    const narrativeDiv = nestedString(resource, 'text', 'div')
    if (narrativeDiv !== undefined) {
      if (RAW_SSN_RE.test(narrativeDiv) || RAW_CN_NATIONAL_ID_RE.test(narrativeDiv)) {
        violations.push(`${resource.resourceType}/${resource.id}: forbidden direct identifier in narrative text`)
      }
    }
  }
  return violations
}

function requiresDeidentificationGate(
  origin: AssetOrigin,
  classification: DataClassification,
): boolean {
  return (
    origin === 'deidentified-real'
    || classification === 'controlled-deidentified'
    || classification === 'public-deidentified'
  )
}

export function validateSilverBundleQuality(
  silverBundle: FhirInputBundle,
  evaluatedViews: readonly ViewDefinitionEvaluationResult[],
  options: {
    readonly assetId: string
    readonly origin: AssetOrigin
    readonly classification: DataClassification
  },
): SilverQualityReport {
  const contractsByTable = buildSilverTableContracts(options.assetId)
  const contractResults: ContractValidationResult[] = []
  const contracts: ClinMeshDataContract[] = []

  for (const view of evaluatedViews) {
    const contract = contractsByTable[view.viewName]
    if (contract === undefined) continue
    contracts.push(contract)
    contractResults.push(validateRecordsAgainstContract(view.rows, contract))
  }

  const phiViolations = requiresDeidentificationGate(options.origin, options.classification)
    ? detectRawPhiViolations(silverBundle)
    : []

  const errorCount = contractResults.reduce((sum, r) => sum + r.errorCount, 0) + phiViolations.length
  const warningCount = contractResults.reduce((sum, r) => sum + r.warningCount, 0)

  return {
    passed: errorCount === 0,
    errorCount,
    warningCount,
    phiViolations,
    contractResults,
    contracts,
  }
}

// ── Step 1: Bronze Ingest ─────────────────────────────────────────────────────

export interface IngestFhirBundleToBronzeInput {
  readonly bundle: unknown
  readonly datasetId: string
  readonly version: string
  readonly title: string
  readonly description?: string
  readonly origin: AssetOrigin
  readonly classification: DataClassification
  readonly source: AssetSource
  readonly license: AssetLicense
  readonly deidentification?: DeidentificationAttestation
  readonly blobStore: BlobStorePort
  readonly catalog: DataCatalogStore
  readonly createdAt?: string
}

export interface IngestFhirBundleToBronzeResult {
  readonly assetRecord: CatalogAssetRecord
  readonly blobKey: string
  readonly sha256: string
  readonly byteLength: number
  readonly bundle: FhirInputBundle
}

export async function ingestFhirBundleToBronze(
  input: IngestFhirBundleToBronzeInput,
): Promise<IngestFhirBundleToBronzeResult> {
  const datasetId = safeSingleSegmentIdSchema.parse(input.datasetId)
  const version = safeSingleSegmentVersionSchema.parse(input.version)
  const origin = assetOriginSchema.parse(input.origin)
  const classification = dataClassificationSchema.parse(input.classification)
  const source = assetSourceSchema.parse(input.source)
  const license = assetLicenseSchema.parse(input.license)
  const bundle = fhirInputBundleSchema.parse(input.bundle)

  if (requiresDeidentificationGate(origin, classification) && input.deidentification === undefined) {
    throw new FhirPipelineError(
      'DEIDENTIFICATION_ATTESTATION_REQUIRED',
      `Bronze FHIR asset "${datasetId}" with origin "${origin}" and classification "${classification}" requires a deidentification attestation with noDirectIdentifiers: true`,
    )
  }

  // Fail-closed PHI gate BEFORE writing any blob or catalog record.
  if (requiresDeidentificationGate(origin, classification)) {
    const phiViolations = detectRawPhiViolations(bundle)
    if (phiViolations.length > 0) {
      throw new FhirPipelineError(
        'PHI_FIELD_VIOLATION',
        `Bronze ingestion rejected raw PHI fields in "${datasetId}": ${phiViolations.join('; ')}`,
        { phiViolations },
      )
    }
  }

  const rawBytes = new TextEncoder().encode(`${JSON.stringify(bundle, null, 2)}\n`)
  const sha256 = computeSha256Hex(rawBytes)
  const blobKey = contentAddressedBlobKey(sha256)
  const createdAt = input.createdAt ?? new Date().toISOString()

  const bronzeAssetId = `${datasetId}.bronze`
  // Validate manifest strictly BEFORE writing any blob (fail-closed!)
  const manifest: ClinMeshAssetManifest = clinMeshAssetManifestSchema.parse({
    schemaVersion: 'clinmesh.asset.v1',
    id: bronzeAssetId,
    version,
    category: 'clinical',
    packKind: 'dataset-package',
    title: input.title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    classification,
    origin,
    source,
    license,
    ...(input.deidentification !== undefined ? { deidentification: input.deidentification } : {}),
    storage: {
      format: 'fhir-bundle-json',
      uri: `blob://${blobKey}`,
      sha256,
      byteLength: rawBytes.byteLength,
    },
    clinicalMetadata: {
      codeSystems: ['http://hl7.org/fhir/R4/4.0.1', 'http://hl7.org/fhir/R5/5.0.0'],
    },
    createdAt,
  })

  const bronzeBlobValid = await input.blobStore.verifySha256(blobKey, sha256)
  if (!bronzeBlobValid) {
    await input.blobStore.put(blobKey, rawBytes, {
      contentType: 'application/fhir+json',
      expectedSha256: sha256,
    })
  }
  const assetRecord = input.catalog.registerAsset(manifest)

  return {
    assetRecord,
    blobKey,
    sha256,
    byteLength: rawBytes.byteLength,
    bundle,
  }
}

// ── Step 2: Bronze -> Silver (R4->R5 + Data Contract + SQL on FHIR -> DuckLake) ─

export interface PromoteBronzeToSilverInput {
  readonly bronzeAssetId: string
  readonly bronzeVersion?: string
  readonly silverVersion?: string
  readonly datasetId?: string
  readonly viewDefinitions?: readonly SqlOnFhirViewDefinition[]
  readonly viewDefinitionsDir?: string
  readonly lakehouse: ClinicalLakehouseStore
  readonly blobStore: BlobStorePort
  readonly catalog: DataCatalogStore
  readonly createdAt?: string
}

export interface PromoteBronzeToSilverResult {
  readonly silverAssetRecord: CatalogAssetRecord
  readonly sourceNamespace: string
  readonly silverBundle: FhirInputBundle
  readonly r4ToR5Stats: R4ToR5NormalizationStats
  readonly qualityReport: SilverQualityReport
  readonly snapshots: readonly LakehouseSnapshotRecord[]
  readonly evaluatedViews: readonly ViewDefinitionEvaluationResult[]
}

export async function promoteBronzeToSilver(
  input: PromoteBronzeToSilverInput,
): Promise<PromoteBronzeToSilverResult> {
  const bronzeRecord = input.catalog.getAsset(input.bronzeAssetId, input.bronzeVersion)
  if (bronzeRecord === undefined) {
    throw new FhirPipelineError(
      'BRONZE_ASSET_NOT_FOUND',
      `Bronze asset "${input.bronzeAssetId}"${input.bronzeVersion !== undefined ? `@${input.bronzeVersion}` : ''} not found in catalog`,
    )
  }

  const bronzeManifest = bronzeRecord.manifest
  const blobUri = bronzeManifest.storage.uri
  if (!blobUri.startsWith('blob://')) {
    throw new FhirPipelineError(
      'BRONZE_BLOB_CORRUPTED',
      `Bronze asset "${bronzeRecord.assetId}" storage URI "${blobUri}" must be a blob:// reference`,
    )
  }
  const blobKey = blobUri.slice('blob://'.length)
  const rawBytes = await input.blobStore.get(blobKey)
  const actualSha = computeSha256Hex(rawBytes)
  if (bronzeManifest.storage.sha256 !== undefined && bronzeManifest.storage.sha256 !== actualSha) {
    throw new FhirPipelineError(
      'BRONZE_BLOB_CORRUPTED',
      `Bronze asset "${bronzeRecord.assetId}" blob digest mismatch (expected ${bronzeManifest.storage.sha256}, actual ${actualSha})`,
    )
  }

  const baseDatasetId = input.datasetId
    ?? (bronzeRecord.assetId.endsWith('.bronze')
      ? bronzeRecord.assetId.slice(0, -'.bronze'.length)
      : bronzeRecord.assetId)
  const origin = bronzeManifest.origin ?? 'authored-synthetic'
  const sourceNamespace = `${origin}:${baseDatasetId}`

  const parsedBronze = fhirInputBundleSchema.parse(JSON.parse(Buffer.from(rawBytes).toString('utf8')))
  const { bundle: silverBundle, stats: r4ToR5Stats } = normalizeFhirBundleR4ToR5(parsedBronze, {
    sourceNamespace,
  })

  const viewDefs = input.viewDefinitions !== undefined
    ? input.viewDefinitions.map(def => sqlOnFhirViewDefinitionSchema.parse(def))
    : await loadCanonicalViewDefinitions(input.viewDefinitionsDir)

  const evaluatedViews = viewDefs.map(viewDef => evaluateViewDefinition(viewDef, silverBundle as FhirBundleLike))
  const silverAssetId = `${baseDatasetId}.silver`
  const silverVersion = safeSingleSegmentVersionSchema.parse(input.silverVersion ?? bronzeRecord.version)
  const createdAt = input.createdAt ?? new Date().toISOString()

  const qualityReport = validateSilverBundleQuality(silverBundle, evaluatedViews, {
    assetId: silverAssetId,
    origin,
    classification: bronzeManifest.classification,
  })

  // Record Data Contracts & Validation Runs in DataCatalogStore for auditability.
  for (const contract of qualityReport.contracts) {
    input.catalog.registerContract(contract)
  }
  for (const result of qualityReport.contractResults) {
    input.catalog.recordValidationRun({
      assetId: silverAssetId,
      assetVersion: silverVersion,
      result,
      executedAt: createdAt,
    })
  }

  if (qualityReport.phiViolations.length > 0) {
    throw new FhirPipelineError(
      'PHI_FIELD_VIOLATION',
      `Silver quality gate rejected raw PHI fields in "${silverAssetId}": ${qualityReport.phiViolations.join('; ')}`,
      { phiViolations: [...qualityReport.phiViolations] },
    )
  }
  if (!qualityReport.passed) {
    const firstIssues = qualityReport.contractResults
      .flatMap(r => r.issues.filter(i => i.severity === 'error').map(i => i.message))
      .slice(0, 5)
    throw new FhirPipelineError(
      'SILVER_CONTRACT_VIOLATION',
      `Silver Data Contract quality check failed (${qualityReport.errorCount} error(s)): ${firstIssues.join('; ')}`,
      { errorCount: qualityReport.errorCount, issues: firstIssues },
    )
  }

  // Persist immutable Silver FHIR R5 Case Source Bundle to BlobStorePort.
  const silverBytes = new TextEncoder().encode(`${JSON.stringify(silverBundle, null, 2)}\n`)
  const silverSha = computeSha256Hex(silverBytes)
  const silverBlobKey = contentAddressedBlobKey(silverSha)
  const silverBlobValid = await input.blobStore.verifySha256(silverBlobKey, silverSha)
  if (!silverBlobValid) {
    await input.blobStore.put(silverBlobKey, silverBytes, {
      contentType: 'application/fhir+json',
      expectedSha256: silverSha,
    })
  }

  const silverManifest: ClinMeshAssetManifest = clinMeshAssetManifestSchema.parse({
    schemaVersion: 'clinmesh.asset.v1',
    id: silverAssetId,
    version: silverVersion,
    category: 'clinical',
    packKind: 'dataset-package',
    title: `${bronzeManifest.title} (Silver FHIR R5 Case Source)`,
    description: `Normalized FHIR R5 Case Source in isolated namespace "${sourceNamespace}" with verified Data Contracts and DuckLake Parquet projections.`,
    classification: bronzeManifest.classification,
    origin,
    source: bronzeManifest.source,
    license: bronzeManifest.license,
    ...(bronzeManifest.deidentification !== undefined
      ? { deidentification: bronzeManifest.deidentification }
      : {}),
    storage: {
      format: 'fhir-r5-bundle',
      uri: `blob://${silverBlobKey}`,
      sha256: silverSha,
      byteLength: silverBytes.byteLength,
    },
    clinicalMetadata: {
      codeSystems: ['http://hl7.org/fhir/R5/5.0.0'],
    },
    contractRef: `${silverAssetId}.patient_demographics.contract`,
    lineage: {
      recipeId: FHIR_CLINICAL_INGEST_RECIPE_ID,
      recipeVersion: FHIR_CLINICAL_INGEST_RECIPE_VERSION,
      parentAssetIds: [bronzeRecord.assetId],
    },
    createdAt,
  })
  const silverAssetRecord = input.catalog.registerAsset(silverManifest)
  input.catalog.recordLineageEdge({
    parentAssetId: bronzeRecord.assetId,
    parentVersion: bronzeRecord.version,
    childAssetId: silverAssetRecord.assetId,
    childVersion: silverAssetRecord.version,
    recipeId: FHIR_CLINICAL_INGEST_RECIPE_ID,
    recipeVersion: FHIR_CLINICAL_INGEST_RECIPE_VERSION,
  })

  // Write real DuckLake Apache Parquet snapshots for every evaluated ViewDefinition.
  const snapshots: LakehouseSnapshotRecord[] = []
  for (const evaluated of evaluatedViews) {
    const snapshot = await input.lakehouse.writeSnapshot(evaluated.viewName, evaluated.rows, {
      columns: evaluated.columns,
      description: `SQL on FHIR projection ${evaluated.viewName} from ${sourceNamespace}`,
      recipeId: FHIR_CLINICAL_INGEST_RECIPE_ID,
      recipeVersion: FHIR_CLINICAL_INGEST_RECIPE_VERSION,
      sourceAssetId: silverAssetRecord.assetId,
      sourceAssetVersion: silverAssetRecord.version,
      parentAssetIds: [silverAssetRecord.assetId],
      classification: bronzeManifest.classification,
      origin,
      ...(bronzeManifest.deidentification !== undefined
        ? { deidentification: bronzeManifest.deidentification }
        : {}),
      createdAt,
    })
    snapshots.push(snapshot)
  }

  return {
    silverAssetRecord,
    sourceNamespace,
    silverBundle,
    r4ToR5Stats,
    qualityReport,
    snapshots,
    evaluatedViews,
  }
}

// ── Step 3: Gold Case Pack & Dataset Package Packaging ────────────────────────

const CLINICAL_RESOURCE_TYPES = new Set([
  'Condition',
  'DiagnosticReport',
  'MedicationRequest',
  'Observation',
  'Procedure',
])
const SHARED_NON_PATIENT_RESOURCE_TYPES = new Set([
  'Location',
  'Organization',
  'Practitioner',
  'PractitionerRole',
])
const SHARED_RESOURCE_TYPES = new Set([
  'Location',
  'Organization',
  'Patient',
  'Practitioner',
  'PractitionerRole',
])
const EXCLUDED_RESOURCE_TYPES = new Set(['Claim', 'ExplanationOfBenefit'])

function entryRef(entry: FhirInputBundle['entry'][number]): string {
  return entry.fullUrl ?? `${entry.resource.resourceType}/${entry.resource.id}`
}

function collectResourceReferences(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(collectResourceReferences)
  if (!isRecord(value)) return []
  return Object.entries(value).flatMap(([key, val]) =>
    key === 'reference' && typeof val === 'string' ? [val] : collectResourceReferences(val),
  )
}

function extractClinicalDate(resource: FhirResourceRecord): string | undefined {
  const candidates = resource.resourceType === 'Encounter'
    ? [
        nestedString(resource, 'actualPeriod', 'start'),
        nestedString(resource, 'actualPeriod', 'end'),
        nestedString(resource, 'period', 'start'),
        nestedString(resource, 'period', 'end'),
      ]
    : [
        nestedString(resource, 'recordedDate'),
        nestedString(resource, 'effectiveDateTime'),
        nestedString(resource, 'effectivePeriod', 'start'),
        nestedString(resource, 'authoredOn'),
        nestedString(resource, 'performedDateTime'),
        nestedString(resource, 'performedPeriod', 'start'),
        nestedString(resource, 'occurrenceDateTime'),
        nestedString(resource, 'occurrencePeriod', 'start'),
        nestedString(resource, 'onsetDateTime'),
        nestedString(resource, 'issued'),
        nestedString(resource, 'actualPeriod', 'start'),
        nestedString(resource, 'period', 'start'),
      ]
  return candidates.find(v => v !== undefined)
}

function firstDisplay(concept: unknown): string | undefined {
  if (!isRecord(concept)) return undefined
  if (typeof concept.text === 'string' && concept.text.trim().length > 0) return concept.text.trim()
  if (Array.isArray(concept.coding)) {
    for (const coding of concept.coding) {
      if (isRecord(coding) && typeof coding.display === 'string' && coding.display.trim().length > 0) {
        return coding.display.trim()
      }
    }
  }
  return undefined
}

function historyTitle(resource: FhirResourceRecord): string {
  const codeDisplay = firstDisplay(resource.code)
  if (codeDisplay !== undefined) return codeDisplay
  if (resource.resourceType === 'MedicationRequest') {
    const r5 = isRecord(resource.medication) ? firstDisplay(resource.medication.concept) : undefined
    if (r5 !== undefined) return r5
    const r4 = firstDisplay(resource.medicationCodeableConcept)
    if (r4 !== undefined) return r4
  }
  if (resource.resourceType === 'Encounter') {
    if (Array.isArray(resource.reason)) {
      for (const item of resource.reason) {
        if (!isRecord(item) || !Array.isArray(item.value)) continue
        for (const val of item.value) {
          const display = isRecord(val) ? firstDisplay(val.concept) : undefined
          if (display !== undefined) return display
        }
      }
    }
    if (Array.isArray(resource.reasonCode)) {
      for (const reason of resource.reasonCode) {
        const display = firstDisplay(reason)
        if (display !== undefined) return display
      }
    }
    return '就诊'
  }
  return resource.resourceType
}

function normalizeLeakText(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('zh-CN')
    .replaceAll(/[^\p{L}\p{N}]+/gu, '')
}

function extractConditionTermsAndCodes(resources: readonly FhirResourceRecord[]): {
  readonly codes: Set<string>
  readonly terms: Set<string>
} {
  const codes = new Set<string>()
  const terms = new Set<string>()
  for (const resource of resources) {
    if (resource.resourceType !== 'Condition') continue
    if (!isRecord(resource.code)) continue
    if (typeof resource.code.text === 'string' && resource.code.text.trim().length >= 2) {
      terms.add(normalizeLeakText(resource.code.text))
    }
    if (Array.isArray(resource.code.coding)) {
      for (const coding of resource.code.coding) {
        if (!isRecord(coding)) continue
        if (typeof coding.code === 'string' && coding.code.trim().length >= 2) {
          codes.add(normalizeLeakText(coding.code))
        }
        if (typeof coding.display === 'string' && coding.display.trim().length >= 2) {
          terms.add(normalizeLeakText(coding.display))
        }
      }
    }
  }
  return { codes, terms }
}

function personaLeaksHiddenCondition(
  persona: PatientPersonaContent,
  hiddenResources: readonly FhirResourceRecord[],
  visibleResources: readonly FhirResourceRecord[],
): boolean {
  const visible = extractConditionTermsAndCodes(visibleResources)
  const hidden = extractConditionTermsAndCodes(hiddenResources)
  const forbiddenTokens = [...hidden.codes, ...hidden.terms].filter(
    token => token.length >= 2 && !visible.codes.has(token) && !visible.terms.has(token),
  )
  if (forbiddenTokens.length === 0) return false
  const haystack = normalizeLeakText(
    [
      persona.chiefComplaint,
      persona.knownHistorySummary,
      persona.medicationMemory,
      persona.openingStatement,
      persona.symptomExperience,
      persona.persona.attitude,
      persona.persona.character,
      persona.persona.healthLiteracy,
      persona.persona.speechStyle,
    ].join(' '),
  )
  return forbiddenTokens.some(token => haystack.includes(token))
}

function buildDefaultLeakSafePersona(input: {
  readonly visibleEntries: readonly FhirInputBundle['entry'][number][]
  readonly hiddenEntries: readonly FhirInputBundle['entry'][number][]
}): PatientPersonaContent {
  const visibleConditions = input.visibleEntries
    .filter(e => e.resource.resourceType === 'Condition')
    .map(e => historyTitle(e.resource))
  const visibleMeds = input.visibleEntries
    .filter(e => e.resource.resourceType === 'MedicationRequest')
    .map(e => historyTitle(e.resource))

  const knownHistorySummary = visibleConditions.length > 0
    ? `既往外院记录提示：${[...new Set(visibleConditions)].join('、')}。`
    : '患者自述既往体健，无明确慢性基础病史。'
  const medicationMemory = visibleMeds.length > 0
    ? `平时按医嘱服用${[...new Set(visibleMeds)].join('、')}。`
    : '近期未规律长期服用特殊处方药物。'

  const candidate = patientPersonaContentSchema.parse({
    chiefComplaint: '近期自觉不适前来门诊进一步评估',
    knownHistorySummary,
    medicationMemory,
    openingStatement: '医生您好，我最近身体不太舒服，带了之前的门诊记录想来请您帮我系统评估一下。',
    persona: {
      attitude: '配合问诊，愿意如实回答医生问题',
      character: '沉稳、有条理',
      healthLiteracy: '能复述既往告知过的慢病与用药，但不了解本次未确诊的医学结论',
      speechStyle: '口语化、简洁明确',
    },
    symptomExperience: '近几天逐渐感到乏力与轻微不适，活动耐量较前略有下降，尚不清楚具体病因，希望进一步检查明确。',
  })

  const hiddenResources = input.hiddenEntries.map(e => e.resource)
  const visibleResources = input.visibleEntries.map(e => e.resource)
  if (personaLeaksHiddenCondition(candidate, hiddenResources, visibleResources)) {
    throw new FhirPipelineError(
      'PERSONA_LEAKS_HIDDEN_DIAGNOSIS',
      'Generated template persona inadvertently matched a hidden index diagnosis token',
    )
  }
  return candidate
}

function partitionSilverCaseBundle(
  bundle: FhirInputBundle,
  indexEncounterReference?: string,
) {
  const knownRefs = new Set(bundle.entry.flatMap(entry => [
    entryRef(entry),
    `${entry.resource.resourceType}/${entry.resource.id}`,
  ]))

  for (const entry of bundle.entry) {
    for (const ref of collectResourceReferences(entry.resource)) {
      if (!ref.startsWith('#') && !knownRefs.has(ref)) {
        throw new FhirPipelineError(
          'FHIR_REFERENCE_INVALID',
          `Silver Case Source Bundle contains unresolved local reference "${ref}"`,
        )
      }
    }
  }

  const entriesByAlias = new Map<string, FhirInputBundle['entry'][number]>()
  for (const entry of bundle.entry) {
    entriesByAlias.set(entryRef(entry), entry)
    entriesByAlias.set(`${entry.resource.resourceType}/${entry.resource.id}`, entry)
  }

  const candidates = bundle.entry
    .flatMap((entry) => {
      if (entry.resource.resourceType !== 'Encounter') return []
      const aliases = new Set([entryRef(entry), `Encounter/${entry.resource.id}`])
      const directlyRelated = bundle.entry.filter((candidate) => {
        if (EXCLUDED_RESOURCE_TYPES.has(candidate.resource.resourceType)) return false
        const encRef = nestedString(candidate.resource, 'encounter', 'reference')
        return encRef !== undefined && aliases.has(encRef)
      })
      const qualifying = directlyRelated.filter(c => CLINICAL_RESOURCE_TYPES.has(c.resource.resourceType))
      const hasReason =
        (Array.isArray(entry.resource.reason) && entry.resource.reason.length > 0)
        || (Array.isArray(entry.resource.reasonCode) && entry.resource.reasonCode.length > 0)
      if (!hasReason && qualifying.length === 0) return []
      const date = extractClinicalDate(entry.resource)
      if (date === undefined || !Number.isFinite(Date.parse(date))) return []
      return [{ aliases, date, directlyRelated, entry }]
    })
    .toSorted(
      (a, b) => Date.parse(b.date) - Date.parse(a.date) || entryRef(a.entry).localeCompare(entryRef(b.entry)),
    )

  const index = indexEncounterReference === undefined
    ? candidates[0]
    : candidates.find(c => c.aliases.has(indexEncounterReference))

  if (index === undefined) {
    throw new FhirPipelineError(
      'INDEX_ENCOUNTER_NOT_FOUND',
      'Silver Case Source Bundle has no qualifying clinical Encounter',
    )
  }

  // Referenced closure for hidden index encounter resources (Case Truth)
  const hiddenMap = new Map<string, FhirInputBundle['entry'][number]>()
  const queue = [index.entry, ...index.directlyRelated]
  for (const item of queue) hiddenMap.set(entryRef(item), item)
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const ref of collectResourceReferences(current.resource)) {
      const target = entriesByAlias.get(ref)
      if (
        target === undefined
        || SHARED_RESOURCE_TYPES.has(target.resource.resourceType)
        || EXCLUDED_RESOURCE_TYPES.has(target.resource.resourceType)
        || hiddenMap.has(entryRef(target))
      ) {
        continue
      }
      hiddenMap.set(entryRef(target), target)
      queue.push(target)
    }
  }

  const hiddenEntries = [...hiddenMap.values()]
  const hiddenRefs = new Set(hiddenEntries.map(entryRef))
  const indexTs = Date.parse(index.date)

  const visibleEntries = bundle.entry.filter((entry) => {
    if (hiddenRefs.has(entryRef(entry))) return false
    if (SHARED_RESOURCE_TYPES.has(entry.resource.resourceType)) return true
    const date = extractClinicalDate(entry.resource)
    return date !== undefined && Number.isFinite(Date.parse(date)) && Date.parse(date) < indexTs
  })

  for (const entry of visibleEntries) {
    if (hiddenRefs.has(entryRef(entry))) {
      throw new FhirPipelineError(
        'CASE_TRUTH_ISOLATION_VIOLATION',
        `Resource "${entryRef(entry)}" appeared in both External History and Case Truth`,
      )
    }
  }

  const timeline = visibleEntries
    .flatMap((entry) => {
      if (SHARED_RESOURCE_TYPES.has(entry.resource.resourceType)) return []
      const date = extractClinicalDate(entry.resource)
      if (date === undefined) return []
      return [{
        clinicalDate: date,
        resourceType: entry.resource.resourceType,
        sourceReference: entryRef(entry),
        title: historyTitle(entry.resource),
      }]
    })
    .toSorted(
      (a, b) => Date.parse(a.clinicalDate) - Date.parse(b.clinicalDate) || a.sourceReference.localeCompare(b.sourceReference),
    )

  const hiddenCodes = extractConditionTermsAndCodes(hiddenEntries.map(e => e.resource)).codes
  const visibleCodes = extractConditionTermsAndCodes(visibleEntries.map(e => e.resource)).codes
  const caseType: 'follow-up' | 'new-problem' | 'preventive' = hiddenCodes.size === 0
    ? 'preventive'
    : [...hiddenCodes].some(code => visibleCodes.has(code))
      ? 'follow-up'
      : 'new-problem'

  return {
    indexEncounterReference: entryRef(index.entry),
    caseType,
    hiddenEntries,
    visibleEntries,
    timeline,
  }
}

function resourcePatientReference(resource: FhirResourceRecord): string | undefined {
  return nestedString(resource, 'subject', 'reference')
    ?? nestedString(resource, 'patient', 'reference')
}

function extractSinglePatientCohortBundle(
  silverBundle: FhirInputBundle,
  options: {
    readonly patientId?: string
    readonly indexEncounterReference?: string
  },
): {
  readonly patientEntry: FhirInputBundle['entry'][number]
  readonly caseSourceBundle: FhirInputBundle
} {
  const patientEntries = silverBundle.entry.filter(e => e.resource.resourceType === 'Patient')
  if (patientEntries.length === 0) {
    throw new FhirPipelineError('SILVER_CONTRACT_VIOLATION', 'Silver Case Source Bundle is missing a Patient resource')
  }

  const patientByAlias = new Map<string, FhirInputBundle['entry'][number]>()
  for (const p of patientEntries) {
    patientByAlias.set(entryRef(p), p)
    patientByAlias.set(`Patient/${p.resource.id}`, p)
  }

  const encountersByAlias = new Map<string, FhirInputBundle['entry'][number]>()
  for (const e of silverBundle.entry) {
    if (e.resource.resourceType === 'Encounter') {
      encountersByAlias.set(entryRef(e), e)
      encountersByAlias.set(`Encounter/${e.resource.id}`, e)
    }
  }

  let targetPatient: FhirInputBundle['entry'][number] | undefined
  if (options.patientId !== undefined) {
    targetPatient = patientEntries.find(
      p => p.resource.id === options.patientId
        || entryRef(p) === options.patientId
        || `Patient/${p.resource.id}` === options.patientId,
    )
    if (targetPatient === undefined) {
      throw new FhirPipelineError(
        'PATIENT_NOT_FOUND',
        `Target patient "${options.patientId}" was not found in Silver Case Source Bundle`,
      )
    }
    if (options.indexEncounterReference !== undefined) {
      const encEntry = encountersByAlias.get(options.indexEncounterReference)
      if (encEntry !== undefined) {
        const encPatRef = resourcePatientReference(encEntry.resource)
        const targetAliases = new Set([entryRef(targetPatient), `Patient/${targetPatient.resource.id}`])
        if (encPatRef === undefined || !targetAliases.has(encPatRef)) {
          throw new FhirPipelineError(
            'PATIENT_ENCOUNTER_MISMATCH',
            `Index encounter "${options.indexEncounterReference}" does not belong to target patient "${targetPatient.resource.id}"`,
          )
        }
      }
    }
  } else if (options.indexEncounterReference !== undefined) {
    const encEntry = encountersByAlias.get(options.indexEncounterReference)
    if (encEntry === undefined) {
      throw new FhirPipelineError(
        'INDEX_ENCOUNTER_NOT_FOUND',
        `Index encounter "${options.indexEncounterReference}" was not found in Silver Case Source Bundle`,
      )
    }
    const encPatRef = resourcePatientReference(encEntry.resource)
    targetPatient = encPatRef !== undefined ? patientByAlias.get(encPatRef) : undefined
    if (targetPatient === undefined) {
      throw new FhirPipelineError(
        'PATIENT_NOT_FOUND',
        `Index encounter "${options.indexEncounterReference}" references unknown patient "${encPatRef ?? ''}"`,
      )
    }
  } else if (patientEntries.length > 1) {
    throw new FhirPipelineError(
      'AMBIGUOUS_PATIENT_COHORT',
      `Silver Case Source Bundle contains ${patientEntries.length} Patient resources; specify patientId or indexEncounterReference to select one patient`,
    )
  } else {
    targetPatient = patientEntries[0]!
  }

  const targetPatientAliases = new Set([
    entryRef(targetPatient),
    `Patient/${targetPatient.resource.id}`,
  ])
  const targetEncounterAliases = new Set<string>()
  for (const e of silverBundle.entry) {
    if (e.resource.resourceType !== 'Encounter') continue
    const patRef = resourcePatientReference(e.resource)
    if (patRef !== undefined && targetPatientAliases.has(patRef)) {
      targetEncounterAliases.add(entryRef(e))
      targetEncounterAliases.add(`Encounter/${e.resource.id}`)
    }
  }

  const selectedRefs = new Set<string>([entryRef(targetPatient)])
  const bfsQueue: FhirInputBundle['entry'][number][] = [targetPatient]

  // Include all clinical/encounter resources belonging to the single target patient.
  for (const entry of silverBundle.entry) {
    const rType = entry.resource.resourceType
    if (rType === 'Patient' || SHARED_NON_PATIENT_RESOURCE_TYPES.has(rType)) continue
    const patRef = resourcePatientReference(entry.resource)
    if (patRef !== undefined) {
      if (targetPatientAliases.has(patRef) && !selectedRefs.has(entryRef(entry))) {
        selectedRefs.add(entryRef(entry))
        bfsQueue.push(entry)
      }
      continue
    }
    const encRef = nestedString(entry.resource, 'encounter', 'reference')
    if (encRef !== undefined && targetEncounterAliases.has(encRef) && !selectedRefs.has(entryRef(entry))) {
      selectedRefs.add(entryRef(entry))
      bfsQueue.push(entry)
    }
  }

  // Pull in ONLY shared non-patient resources (Organization, Location, Practitioner, PractitionerRole)
  // transitively referenced by the selected patient & their clinical/encounter resources.
  const entriesByAlias = new Map<string, FhirInputBundle['entry'][number]>()
  for (const entry of silverBundle.entry) {
    entriesByAlias.set(entryRef(entry), entry)
    entriesByAlias.set(`${entry.resource.resourceType}/${entry.resource.id}`, entry)
  }

  while (bfsQueue.length > 0) {
    const current = bfsQueue.shift()!
    for (const ref of collectResourceReferences(current.resource)) {
      const target = entriesByAlias.get(ref)
      if (target === undefined) continue
      if (!SHARED_NON_PATIENT_RESOURCE_TYPES.has(target.resource.resourceType)) continue
      const refKey = entryRef(target)
      if (selectedRefs.has(refKey)) continue
      selectedRefs.add(refKey)
      bfsQueue.push(target)
    }
  }

  const selectedEntries = silverBundle.entry.filter(entry => selectedRefs.has(entryRef(entry)))
  const caseSourceBundle = fhirInputBundleSchema.parse({
    resourceType: 'Bundle',
    type: 'collection',
    entry: selectedEntries,
  })

  return {
    patientEntry: targetPatient,
    caseSourceBundle,
  }
}

export interface BuildGoldenCasePackFromSilverInput {
  readonly silverAssetId: string
  readonly silverVersion?: string
  readonly packId: string
  readonly version: string
  readonly title: string
  readonly description?: string
  readonly caseId?: string
  readonly patientId?: string
  readonly indexEncounterReference?: string
  readonly persona?: PatientPersonaContent
  readonly media?: readonly PackMediaInput[]
  readonly snapshotAssetIds?: readonly string[]
  readonly outputBundleDir: string
  readonly blobStore: BlobStorePort
  readonly catalog: DataCatalogStore
  readonly createdAt?: string
}

export interface BuildGoldenCasePackResult {
  readonly bundle: PackBundleResult
  readonly goldenCase: GoldenCaseArtifact
  readonly casePack: CasePack
  readonly assetRecord: CatalogAssetRecord
}

export async function buildGoldenCasePackFromSilver(
  input: BuildGoldenCasePackFromSilverInput,
): Promise<BuildGoldenCasePackResult> {
  const silverRecord = input.catalog.getAsset(input.silverAssetId, input.silverVersion)
  if (silverRecord === undefined) {
    throw new FhirPipelineError(
      'SILVER_ASSET_NOT_FOUND',
      `Silver asset "${input.silverAssetId}"${input.silverVersion !== undefined ? `@${input.silverVersion}` : ''} not found in catalog`,
    )
  }

  const silverManifest = silverRecord.manifest
  if (!silverManifest.storage.uri.startsWith('blob://')) {
    throw new FhirPipelineError(
      'SILVER_ASSET_NOT_FOUND',
      `Silver asset "${silverRecord.assetId}" does not point to a blob:// URI`,
    )
  }
  const silverBytes = await input.blobStore.get(silverManifest.storage.uri.slice('blob://'.length))
  const silverBundle = fhirInputBundleSchema.parse(JSON.parse(Buffer.from(silverBytes).toString('utf8')))

  const { patientEntry, caseSourceBundle } = extractSinglePatientCohortBundle(silverBundle, {
    ...(input.patientId !== undefined ? { patientId: input.patientId } : {}),
    ...(input.indexEncounterReference !== undefined ? { indexEncounterReference: input.indexEncounterReference } : {}),
  })
  const patientRes = patientEntry.resource
  const patientName =
    (Array.isArray(patientRes.name) && isRecord(patientRes.name[0])
      ? (typeof patientRes.name[0].text === 'string' && patientRes.name[0].text.trim().length > 0
          ? patientRes.name[0].text.trim()
          : [
              typeof patientRes.name[0].family === 'string' ? patientRes.name[0].family : '',
              Array.isArray(patientRes.name[0].given) ? patientRes.name[0].given.join(' ') : '',
            ].filter(Boolean).join(' ').trim())
      : '')
    || `合成患者 ${patientRes.id}`

  const gender = z.enum(['female', 'male', 'other', 'unknown']).parse(patientRes.gender ?? 'unknown')
  const birthDate = z.iso.date().parse(patientRes.birthDate)
  const sourceNamespace = nestedString(patientRes, 'meta', 'source')
    ?? `${silverManifest.origin ?? 'authored-synthetic'}:${silverRecord.assetId}`

  const partitioned = partitionSilverCaseBundle(caseSourceBundle, input.indexEncounterReference)
  const hiddenResources = partitioned.hiddenEntries.map(e => e.resource)
  const visibleResources = partitioned.visibleEntries.map(e => e.resource)

  const personaContent = input.persona !== undefined
    ? patientPersonaContentSchema.parse(input.persona)
    : buildDefaultLeakSafePersona({
        visibleEntries: partitioned.visibleEntries,
        hiddenEntries: partitioned.hiddenEntries,
      })

  if (personaLeaksHiddenCondition(personaContent, hiddenResources, visibleResources)) {
    throw new FhirPipelineError(
      'PERSONA_LEAKS_HIDDEN_DIAGNOSIS',
      `Patient Persona for pack "${input.packId}" leaks an undiagnosed hidden condition from Case Truth`,
    )
  }

  const packId = safeSingleSegmentIdSchema.parse(input.packId)
  const version = safeSingleSegmentVersionSchema.parse(input.version)
  const caseId = safeSingleSegmentIdSchema.parse(input.caseId ?? `${packId}-${patientRes.id}`)
  const createdAt = input.createdAt ?? new Date().toISOString()
  const origin = silverManifest.origin ?? 'authored-synthetic'

  const mediaBindings = (input.media ?? []).map((item) => {
    const digest = item.bytes !== undefined
      ? computeSha256Hex(item.bytes)
      : item.sha256?.toLowerCase()
    if (digest === undefined) {
      throw new Error(`Media item "${item.mediaId}" requires bytes or sha256`)
    }
    return {
      mediaId: item.mediaId,
      modality: item.modality,
      sha256: sha256HexSchema.parse(digest),
    }
  })

  const goldenCaseCore = {
    schemaVersion: 'clinmesh.golden-case.v1' as const,
    caseId,
    packId,
    packVersion: version,
    origin,
    classification: silverManifest.classification,
    sourceNamespace,
    ...(silverManifest.deidentification !== undefined ? { deidentification: silverManifest.deidentification } : {}),
    patient: {
      id: patientRes.id,
      name: patientName,
      gender,
      birthDate,
    },
    caseType: partitioned.caseType,
    externalHistory: {
      readOnly: true as const,
      timeline: partitioned.timeline,
      visibleResourceReferences: partitioned.visibleEntries.map(entryRef).toSorted(),
      visibleResources: partitioned.visibleEntries.map(entry => ({
        sourceReference: entryRef(entry),
        resourceType: entry.resource.resourceType,
        resource: entry.resource,
      })),
    },
    caseTruth: {
      accessScope: 'administrator-only' as const,
      indexEncounterReference: partitioned.indexEncounterReference,
      hiddenResourceReferences: partitioned.hiddenEntries.map(entryRef).toSorted(),
      hiddenResources: partitioned.hiddenEntries.map(entry => ({
        sourceReference: entryRef(entry),
        resourceType: entry.resource.resourceType,
        resource: entry.resource,
      })),
    },
    persona: {
      content: personaContent,
      model: input.persona !== undefined ? 'clinmesh-reviewed-persona' : 'clinmesh-authored-template',
      version: '1.0.0',
    },
    mediaBindings,
    createdAt,
  }

  const goldenCase: GoldenCaseArtifact = goldenCaseArtifactSchema.parse({
    ...goldenCaseCore,
    contentHash: computeSha256Hex(canonicalJson(goldenCaseCore)),
  })

  const casePack: CasePack = casePackSchema.parse({
    schemaVersion: 'clinmesh.case-pack.v1',
    packId,
    version,
    title: input.title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    origin,
    classification: silverManifest.classification,
    ...(silverManifest.deidentification !== undefined ? { deidentification: silverManifest.deidentification } : {}),
    caseSource: {
      sourcePath: 'case-source.json',
      format: 'fhir-r5-bundle',
      readonlyExternalHistory: true,
    },
    personaPath: 'golden-case.json',
    caseTruthPath: 'golden-case.json',
    mediaBindings,
  })

  const parentAssetIds = [
    ...new Set([silverRecord.assetId, ...(input.snapshotAssetIds ?? [])]),
  ]

  const assetManifest: ClinMeshAssetManifest = clinMeshAssetManifestSchema.parse({
    schemaVersion: 'clinmesh.asset.v1',
    id: packId,
    version,
    category: 'simulation',
    packKind: 'case-pack',
    title: input.title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    classification: silverManifest.classification,
    origin,
    source: silverManifest.source,
    license: silverManifest.license,
    ...(silverManifest.deidentification !== undefined ? { deidentification: silverManifest.deidentification } : {}),
    storage: {
      format: 'clinmesh.pack.v1',
      uri: `pack://${packId}@${version}`,
    },
    clinicalMetadata: {
      codeSystems: ['http://hl7.org/fhir/R5/5.0.0'],
    },
    lineage: {
      recipeId: FHIR_CLINICAL_INGEST_RECIPE_ID,
      recipeVersion: FHIR_CLINICAL_INGEST_RECIPE_VERSION,
      parentAssetIds,
    },
    createdAt,
  })

  const outputBundleDir = resolve(input.outputBundleDir)
  const stagingSourceDir = join(dirname(outputBundleDir), `.gold-case-staging-${randomUUID()}`)
  await mkdir(stagingSourceDir, { recursive: true })
  try {
    await writeFile(join(stagingSourceDir, 'case-pack.json'), `${JSON.stringify(casePack, null, 2)}\n`, 'utf8')
    await writeFile(join(stagingSourceDir, 'golden-case.json'), `${JSON.stringify(goldenCase, null, 2)}\n`, 'utf8')
    await writeFile(join(stagingSourceDir, 'case-source.json'), `${JSON.stringify(caseSourceBundle, null, 2)}\n`, 'utf8')
    await writeFile(join(stagingSourceDir, 'asset-manifest.json'), `${JSON.stringify(assetManifest, null, 2)}\n`, 'utf8')

    const bundle = await packDirectoryToBundle({
      sourceDir: stagingSourceDir,
      outputDir: outputBundleDir,
      packId,
      version,
      packKind: 'case-pack',
      assetManifest,
      ...(input.media !== undefined ? { media: input.media } : {}),
      mediaBlobStore: input.blobStore,
      createdAt,
    })

    const assetRecord = input.catalog.registerAsset(bundle.manifest.assetManifest)
    input.catalog.recordLineageEdge({
      parentAssetId: silverRecord.assetId,
      parentVersion: silverRecord.version,
      childAssetId: assetRecord.assetId,
      childVersion: assetRecord.version,
      recipeId: FHIR_CLINICAL_INGEST_RECIPE_ID,
      recipeVersion: FHIR_CLINICAL_INGEST_RECIPE_VERSION,
    })
    for (const snapAssetId of input.snapshotAssetIds ?? []) {
      input.catalog.recordLineageEdge({
        parentAssetId: snapAssetId,
        childAssetId: assetRecord.assetId,
        childVersion: assetRecord.version,
        recipeId: FHIR_CLINICAL_INGEST_RECIPE_ID,
        recipeVersion: FHIR_CLINICAL_INGEST_RECIPE_VERSION,
      })
    }

    return {
      bundle,
      goldenCase,
      casePack,
      assetRecord,
    }
  } finally {
    await rm(stagingSourceDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export interface BuildDatasetPackageFromLakehouseInput {
  readonly lakehouse: ClinicalLakehouseStore
  readonly tableSelections: readonly { readonly tableName: string; readonly version?: number }[]
  readonly viewDefinitions?: readonly SqlOnFhirViewDefinition[]
  readonly packId: string
  readonly version: string
  readonly title: string
  readonly description?: string
  readonly medallionLayer?: 'bronze' | 'silver' | 'gold'
  readonly origin: AssetOrigin
  readonly classification: DataClassification
  readonly source: AssetSource
  readonly license: AssetLicense
  readonly deidentification?: DeidentificationAttestation
  readonly outputBundleDir: string
  readonly catalog: DataCatalogStore
  readonly createdAt?: string
}

export interface BuildDatasetPackageResult {
  readonly bundle: PackBundleResult
  readonly datasetPackage: DatasetPackage
  readonly assetRecord: CatalogAssetRecord
  readonly includedSnapshots: readonly LakehouseSnapshotRecord[]
}

export async function buildDatasetPackageFromLakehouse(
  input: BuildDatasetPackageFromLakehouseInput,
): Promise<BuildDatasetPackageResult> {
  if (input.tableSelections.length === 0) {
    throw new FhirPipelineError('LAKEHOUSE_TABLE_MISSING', 'At least one Lakehouse table selection is required')
  }

  const packId = safeSingleSegmentIdSchema.parse(input.packId)
  const version = safeSingleSegmentVersionSchema.parse(input.version)
  const origin = assetOriginSchema.parse(input.origin)
  const classification = dataClassificationSchema.parse(input.classification)
  const source = assetSourceSchema.parse(input.source)
  const license = assetLicenseSchema.parse(input.license)
  const createdAt = input.createdAt ?? new Date().toISOString()

  const includedSnapshots: LakehouseSnapshotRecord[] = []
  for (const selection of input.tableSelections) {
    const snapshot = input.lakehouse.getSnapshot(selection.tableName, selection.version)
    if (snapshot === undefined) {
      throw new FhirPipelineError(
        'LAKEHOUSE_TABLE_MISSING',
        `Lakehouse snapshot "${selection.tableName}"${selection.version !== undefined ? `@v${selection.version}` : ''} not found`,
      )
    }
    includedSnapshots.push(snapshot)
  }

  const parentAssetIds = includedSnapshots
    .map(s => s.catalogAssetId)
    .filter((id): id is string => id !== undefined)

  const datasetPackage: DatasetPackage = datasetPackageSchema.parse({
    schemaVersion: 'clinmesh.dataset-package.v1',
    packId,
    version,
    title: input.title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    medallionLayer: input.medallionLayer ?? 'gold',
    classification,
    origin,
    ...(input.deidentification !== undefined ? { deidentification: input.deidentification } : {}),
    tables: includedSnapshots.map(snap => ({
      name: snap.tableName,
      path: `tables/${snap.tableName}.parquet`,
      format: 'parquet' as const,
      rowCount: snap.rowCount,
    })),
    lineage: {
      recipeId: FHIR_CLINICAL_INGEST_RECIPE_ID,
      recipeVersion: FHIR_CLINICAL_INGEST_RECIPE_VERSION,
      ...(parentAssetIds.length > 0 ? { parentAssetIds } : {}),
      snapshotId: includedSnapshots.map(s => `${s.tableName}@v${s.snapshotVersion}`).join(','),
    },
  })

  const assetManifest: ClinMeshAssetManifest = clinMeshAssetManifestSchema.parse({
    schemaVersion: 'clinmesh.asset.v1',
    id: packId,
    version,
    category: 'research',
    packKind: 'dataset-package',
    title: input.title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    classification,
    origin,
    source,
    license,
    ...(input.deidentification !== undefined ? { deidentification: input.deidentification } : {}),
    storage: {
      format: 'clinmesh.pack.v1',
      uri: `pack://${packId}@${version}`,
    },
    lineage: datasetPackage.lineage,
    createdAt,
  })

  const outputBundleDir = resolve(input.outputBundleDir)
  const stagingSourceDir = join(dirname(outputBundleDir), `.gold-dataset-staging-${randomUUID()}`)
  await mkdir(join(stagingSourceDir, 'tables'), { recursive: true })
  try {
    for (const snap of includedSnapshots) {
      const verifiedPath = await input.lakehouse.resolveVerifiedParquetPath(snap)
      await copyFile(verifiedPath, join(stagingSourceDir, 'tables', `${snap.tableName}.parquet`))
    }

    if (input.viewDefinitions !== undefined && input.viewDefinitions.length > 0) {
      await mkdir(join(stagingSourceDir, 'view-definitions'), { recursive: true })
      for (const def of input.viewDefinitions) {
        const parsed = sqlOnFhirViewDefinitionSchema.parse(def)
        await writeFile(
          join(stagingSourceDir, 'view-definitions', `${parsed.name}.view.json`),
          `${JSON.stringify(parsed, null, 2)}\n`,
          'utf8',
        )
      }
    }

    await writeFile(
      join(stagingSourceDir, 'dataset-package.json'),
      `${JSON.stringify(datasetPackage, null, 2)}\n`,
      'utf8',
    )
    await writeFile(
      join(stagingSourceDir, 'asset-manifest.json'),
      `${JSON.stringify(assetManifest, null, 2)}\n`,
      'utf8',
    )

    const bundle = await packDirectoryToBundle({
      sourceDir: stagingSourceDir,
      outputDir: outputBundleDir,
      packId,
      version,
      packKind: 'dataset-package',
      assetManifest,
      createdAt,
    })

    const assetRecord = input.catalog.registerAsset(bundle.manifest.assetManifest)
    for (const snap of includedSnapshots) {
      if (snap.catalogAssetId !== undefined) {
        input.catalog.recordLineageEdge({
          parentAssetId: snap.catalogAssetId,
          parentVersion: `v${snap.snapshotVersion}`,
          childAssetId: assetRecord.assetId,
          childVersion: assetRecord.version,
          recipeId: FHIR_CLINICAL_INGEST_RECIPE_ID,
          recipeVersion: FHIR_CLINICAL_INGEST_RECIPE_VERSION,
          snapshotId: `${snap.tableName}@v${snap.snapshotVersion}`,
        })
      }
    }

    return {
      bundle,
      datasetPackage,
      assetRecord,
      includedSnapshots,
    }
  } finally {
    await rm(stagingSourceDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
