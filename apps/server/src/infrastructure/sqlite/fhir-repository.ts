import {
  createHash,
  createHmac,
  timingSafeEqual,
} from 'node:crypto'
import {
  SIGNED_COMPOSITION_FHIR_STATUSES,
  fhirResourceSchema,
  type FhirResource,
} from '@clinmesh/contracts/fhir'
import {
  operationOwnerModuleSchema,
  type OperationOwnerModule,
} from '@clinmesh/contracts/runtime-assembly'
import { z } from 'zod'
import {
  buildPatientToSubjectTaskSqlPredicate,
} from '../../kernel/clinical-request-context.ts'
import type { ActorContext } from '../../kernel/command-executor.ts'
import {
  FHIR_NON_PATIENT_ALLOWLIST,
  SQL_FALSE,
  SQL_TRUE,
  isFhirNonPatientResourceType,
  type FhirAccessPredicatePort,
  type SqlPredicate,
} from '../../kernel/fhir-access.ts'
import type { ClinMeshDatabase } from './database.ts'
import {
  type FhirResourceOwnerKind,
  getResourceOwnership,
  getResourceSearchParameters,
  isSupportedSearchParameter,
} from '../../fhir/capabilities.ts'

export const FHIR_LEGACY_SOURCE_MODULE = 'legacy' as const

export type FhirSourceModule = OperationOwnerModule | typeof FHIR_LEGACY_SOURCE_MODULE

export const FHIR_RESOURCE_OWNER_MODULES: Readonly<Record<string, readonly OperationOwnerModule[]>> = Object.freeze({
  Patient: ['outpatient', 'inpatient', 'case-simulation', 'identity', 'clinical-evidence'],
  AllergyIntolerance: ['outpatient', 'inpatient', 'clinical-evidence'],
  Condition: ['outpatient', 'inpatient', 'clinical-evidence', 'case-simulation'],
  Encounter: ['outpatient', 'inpatient'],
  Task: ['outpatient', 'inpatient', 'diagnostics', 'pharmacy', 'longitudinal-care'],
  Account: ['outpatient', 'inpatient', 'billing'],
  ChargeItem: ['billing'],
  Observation: ['outpatient', 'inpatient', 'diagnostics', 'cds', 'clinical-evidence'],
  ServiceRequest: ['outpatient', 'inpatient', 'diagnostics', 'pharmacy'],
  Specimen: ['diagnostics'],
  DiagnosticReport: ['diagnostics', 'clinical-evidence'],
  DocumentReference: ['clinical-evidence', 'outpatient', 'inpatient'],
  MedicationRequest: ['pharmacy'],
  MedicationDispense: ['pharmacy'],
  MedicationAdministration: ['pharmacy'],
  Procedure: ['inpatient'],
  Organization: ['hospital-catalog', 'identity', 'inpatient', 'case-simulation'],
  Location: ['hospital-catalog', 'identity', 'inpatient', 'case-simulation'],
  Practitioner: ['hospital-catalog', 'identity', 'inpatient', 'case-simulation'],
  PractitionerRole: ['hospital-catalog', 'identity', 'inpatient', 'case-simulation'],
  Medication: ['hospital-catalog', 'pharmacy', 'inpatient', 'case-simulation'],
  Composition: ['outpatient', 'inpatient'],
  Bundle: ['outpatient', 'inpatient'],
  Provenance: ['outpatient', 'inpatient', 'diagnostics', 'cds', 'clinical-evidence', 'pharmacy', 'billing'],
  InventoryItem: ['pharmacy'],
  AuditEvent: ['kernel'],
  Consent: ['identity'],
  ImagingStudy: ['diagnostics'],
})

/** 判定给定模块是否具备对 `'legacy'` 存量 FHIR 资源行执行归属接管与更新的权限。 */
export function isModuleAuthorizedForLegacyFhirResource(
  resourceType: string,
  moduleId: OperationOwnerModule,
): boolean {
  const allowed = FHIR_RESOURCE_OWNER_MODULES[resourceType]
  return allowed !== undefined && allowed.includes(moduleId)
}

export interface RepositoryContext {
  epoch: string
  workspaceId: string
}

export interface FhirRepositoryOptions {
  cursorSecret?: string
  now?: () => Date
  sourceModule?: OperationOwnerModule
}

export interface FhirWriteOptions {
  readonly sourceModule?: OperationOwnerModule
}

interface StoredResourceRow {
  content_json: string
  deleted?: number
  last_updated: string
  owner_kind: FhirResourceOwnerKind
  resource_id: string
  source_module?: string
  version_id: number
}

export interface FhirSearchPage {
  nextCursor?: string
  resources: FhirResource[]
  total?: number
}

export interface FhirAccessFilter {
  readonly actor: ActorContext
  readonly predicatePort: FhirAccessPredicatePort
}

export interface FhirReadOptions {
  readonly accessFilter?: FhirAccessFilter | undefined
}

const FHIR_NON_PATIENT_SQL_LIST = [...FHIR_NON_PATIENT_ALLOWLIST]
  .map(type => `'${type}'`)
  .join(', ')

const STANDARD_ENCOUNTER_OR_SUBJECT_TYPES: ReadonlySet<string> = new Set([
  'Condition',
  'ChargeItem',
  'Observation',
  'ServiceRequest',
  'DiagnosticReport',
  'MedicationRequest',
  'MedicationDispense',
  'MedicationAdministration',
  'Procedure',
  'Composition',
  'ImagingStudy',
])

const SYNTHETIC_EXTENSION_URL_PREFIX = 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/synthetic-'

function sanitizeResourceForAccessFilter(
  resource: FhirResource,
  accessFilter?: FhirAccessFilter,
): FhirResource {
  if (accessFilter?.actor.roleCode === 'registrar' && resource.resourceType === 'Patient') {
    const sanitized: FhirResource = {
      resourceType: resource.resourceType,
      id: resource.id,
    }
    if (resource.meta !== undefined) sanitized.meta = resource.meta
    if (resource.identifier !== undefined) sanitized.identifier = resource.identifier
    if (resource.name !== undefined) sanitized.name = resource.name
    if (resource.gender !== undefined) sanitized.gender = resource.gender
    if (resource.birthDate !== undefined) sanitized.birthDate = resource.birthDate
    if (resource.active !== undefined) sanitized.active = resource.active
    if (Array.isArray(resource.extension)) {
      const syntheticExtensions = resource.extension.filter(
        item =>
          typeof item === 'object'
          && item !== null
          && 'url' in item
          && typeof item.url === 'string'
          && item.url.startsWith(SYNTHETIC_EXTENSION_URL_PREFIX),
      )
      if (syntheticExtensions.length > 0) {
        sanitized.extension = syntheticExtensions
      }
    }
    return sanitized
  }
  return resource
}

function buildFhirResourceAccessPredicate(
  tableAlias: string,
  resourceType: string,
  accessFilter: FhirAccessFilter,
  allowProvenanceNesting = true,
): SqlPredicate {
  const { actor, predicatePort } = accessFilter
  if (isFhirNonPatientResourceType(resourceType)) {
    return SQL_TRUE
  }
  const ws = `${tableAlias}.workspace_id`
  const ep = `${tableAlias}.epoch`
  const id = `${tableAlias}.resource_id`
  const json = `${tableAlias}.content_json`

  if (resourceType === 'AuditEvent') {
    if (actor.roleCode === 'administrator') {
      return SQL_TRUE
    }
    return {
      sql: `(
        EXISTS (
          SELECT 1
          FROM audit_log AS al
          WHERE al.workspace_id = ${ws}
            AND al.epoch = ${ep}
            AND al.audit_id = ${id}
            AND al.actor_id = ?
        )
        OR json_extract(${json}, '$.agent[0].who.identifier.value') = ?
      )`,
      params: [actor.actorId, actor.actorId],
    }
  }

  if (actor.roleCode === 'administrator') {
    return SQL_FALSE
  }

  if (actor.roleCode === 'registrar' && resourceType !== 'Patient') {
    return SQL_FALSE
  }

  const buildPatientIdPredicate = (
    patientIdExpr: string,
    includeRegistrarHospitalWide: boolean,
  ): SqlPredicate => predicatePort.buildPatientAccessPredicate(
    actor,
    { workspaceIdExpr: ws, epochExpr: ep, patientIdExpr },
    {
      includeRegistrarHospitalWide,
      subjectTaskContextBridge: (subjectKind, buildSubjectPred) =>
        buildPatientToSubjectTaskSqlPredicate(
          { workspaceIdExpr: ws, epochExpr: ep, patientIdExpr },
          subjectKind,
          buildSubjectPred,
        ),
    },
  )

  const buildPatientRefPredicate = (refExpr: string): SqlPredicate => {
    const inner = buildPatientIdPredicate(`substr((${refExpr}), 9)`, false)
    if (inner.sql.trim() === '1 = 0') return SQL_FALSE
    return {
      sql: `((${refExpr}) LIKE 'Patient/%' AND (${inner.sql}))`,
      params: inner.params,
    }
  }

  const buildEncounterIdPredicate = (
    encounterIdExpr: string,
    fallbackPatientRefExpr: string,
  ): SqlPredicate => {
    const outpatientPred = predicatePort.buildSubjectAccessPredicate(
      actor,
      {
        workspaceIdExpr: 'crc.workspace_id',
        epochExpr: 'crc.epoch',
        subjectIdExpr: 'crc.outpatient_case_id',
        patientIdExpr: 'crc.patient_id',
      },
      { subjectKind: 'outpatient', mode: 'read' },
    )
    const inpatientPred = predicatePort.buildSubjectAccessPredicate(
      actor,
      {
        workspaceIdExpr: 'crc.workspace_id',
        epochExpr: 'crc.epoch',
        subjectIdExpr: 'crc.admission_id',
        patientIdExpr: 'crc.patient_id',
      },
      { subjectKind: 'inpatient', mode: 'read' },
    )
    const fallbackPred = buildPatientRefPredicate(fallbackPatientRefExpr)
    return {
      sql: `(CASE
        WHEN EXISTS (
          SELECT 1
          FROM clinical_request_context AS crc
          WHERE crc.workspace_id = ${ws}
            AND crc.epoch = ${ep}
            AND crc.encounter_id = (${encounterIdExpr})
        ) THEN EXISTS (
          SELECT 1
          FROM clinical_request_context AS crc
          WHERE crc.workspace_id = ${ws}
            AND crc.epoch = ${ep}
            AND crc.encounter_id = (${encounterIdExpr})
            AND (
              (crc.outpatient_case_id IS NOT NULL AND (${outpatientPred.sql}))
              OR (crc.admission_id IS NOT NULL AND (${inpatientPred.sql}))
            )
        )
        ELSE (${fallbackPred.sql})
      END)`,
      params: [
        ...outpatientPred.params,
        ...inpatientPred.params,
        ...fallbackPred.params,
      ],
    }
  }

  const buildEncounterRefOrPatientPredicate = (
    encounterRefExpr: string,
    fallbackPatientRefExpr: string,
  ): SqlPredicate => {
    const encPred = buildEncounterIdPredicate(`substr((${encounterRefExpr}), 11)`, fallbackPatientRefExpr)
    const fallbackPred = buildPatientRefPredicate(fallbackPatientRefExpr)
    return {
      sql: `(CASE
        WHEN (${encounterRefExpr}) LIKE 'Encounter/%' THEN (${encPred.sql})
        ELSE (${fallbackPred.sql})
      END)`,
      params: [...encPred.params, ...fallbackPred.params],
    }
  }

  if (resourceType === 'Patient') {
    return buildPatientIdPredicate(id, true)
  }

  if (resourceType === 'Encounter') {
    return buildEncounterIdPredicate(id, `json_extract(${json}, '$.subject.reference')`)
  }

  if (STANDARD_ENCOUNTER_OR_SUBJECT_TYPES.has(resourceType)) {
    return buildEncounterRefOrPatientPredicate(
      `json_extract(${json}, '$.encounter.reference')`,
      `json_extract(${json}, '$.subject.reference')`,
    )
  }

  if (resourceType === 'DocumentReference') {
    const encounterRefExpr = `COALESCE(
      json_extract(${json}, '$.encounter.reference'),
      CASE WHEN json_type(${json}, '$.context') = 'array' THEN (
        SELECT CASE WHEN ctx.type = 'object' THEN json_extract(ctx.value, '$.reference') END
        FROM json_each(${json}, '$.context') AS ctx
        WHERE ctx.type = 'object'
          AND CASE WHEN ctx.type = 'object' THEN json_extract(ctx.value, '$.reference') END LIKE 'Encounter/%'
        LIMIT 1
      ) END
    )`
    return buildEncounterRefOrPatientPredicate(
      encounterRefExpr,
      `json_extract(${json}, '$.subject.reference')`,
    )
  }

  if (resourceType === 'CarePlan') {
    return predicatePort.buildSubjectAccessPredicate(actor, {
      workspaceIdExpr: ws, epochExpr: ep, subjectIdExpr: `json_extract(${json}, '$.id')`,
      patientIdExpr: `substr(json_extract(${json}, '$.subject.reference'), 9)`,
    }, { subjectKind: 'care-plan', mode: 'read' })
  }

  if (resourceType === 'Task') {
    const encounterRefExpr = `COALESCE(
      CASE WHEN json_extract(${json}, '$.encounter.reference') LIKE 'Encounter/%'
        THEN json_extract(${json}, '$.encounter.reference') END,
      CASE WHEN json_extract(${json}, '$.focus.reference') LIKE 'Encounter/%'
        THEN json_extract(${json}, '$.focus.reference') END,
      CASE WHEN json_extract(${json}, '$.focus.reference') LIKE '%/%' THEN (
        SELECT json_extract(focus_res.content_json, '$.encounter.reference')
        FROM fhir_resource AS focus_res
        WHERE focus_res.workspace_id = ${ws}
          AND focus_res.epoch = ${ep}
          AND focus_res.deleted = 0
          AND focus_res.resource_type = substr(
            json_extract(${json}, '$.focus.reference'),
            1,
            instr(json_extract(${json}, '$.focus.reference'), '/') - 1
          )
          AND focus_res.resource_id = substr(
            json_extract(${json}, '$.focus.reference'),
            instr(json_extract(${json}, '$.focus.reference'), '/') + 1
          )
        LIMIT 1
      ) END
    )`
    const fallbackPatientRefExpr = `COALESCE(
      json_extract(${json}, '$.for.reference'),
      json_extract(${json}, '$.subject.reference')
    )`
    const other = buildEncounterRefOrPatientPredicate(encounterRefExpr, fallbackPatientRefExpr)
    const closure = predicatePort.buildSubjectAccessPredicate(actor, {
      workspaceIdExpr: ws, epochExpr: ep,
      subjectIdExpr: `json_extract(${json}, '$.id')`,
      patientIdExpr: `substr(json_extract(${json}, '$.for.reference'), 9)`,
    }, { subjectKind: 'diagnostic-closure', mode: 'read' })
    return {
      sql: `(CASE WHEN json_extract(${json}, '$.code.coding[0].code') = 'diagnostic-closure'
        THEN (${closure.sql}) ELSE (${other.sql}) END)`,
      params: [...closure.params, ...other.params],
    }
  }

  if (resourceType === 'Bundle') {
    const compPred = buildEncounterRefOrPatientPredicate(
      `CASE WHEN be.type = 'object' THEN json_extract(be.value, '$.resource.encounter.reference') END`,
      `CASE WHEN be.type = 'object' THEN json_extract(be.value, '$.resource.subject.reference') END`,
    )
    return {
      sql: `(
        json_type(${json}, '$.entry') = 'array'
        AND EXISTS (
          SELECT 1
          FROM json_each(${json}, '$.entry') AS be
          WHERE be.type = 'object'
            AND CASE WHEN be.type = 'object' THEN json_extract(be.value, '$.resource.resourceType') END = 'Composition'
            AND (${compPred.sql})
        )
      )`,
      params: compPred.params,
    }
  }

  if (resourceType === 'Specimen') {
    const encounterRefExpr = `COALESCE(
      json_extract(${json}, '$.encounter.reference'),
      (
        SELECT json_extract(sr.content_json, '$.encounter.reference')
        FROM fhir_resource AS sr
        WHERE sr.workspace_id = ${ws}
          AND sr.epoch = ${ep}
          AND sr.resource_type = 'ServiceRequest'
          AND sr.deleted = 0
          AND ('ServiceRequest/' || sr.resource_id) = json_extract(${json}, '$.request[0].reference')
        LIMIT 1
      )
    )`
    return buildEncounterRefOrPatientPredicate(
      encounterRefExpr,
      `json_extract(${json}, '$.subject.reference')`,
    )
  }

  if (resourceType === 'Consent') {
    return buildPatientRefPredicate(`json_extract(${json}, '$.subject.reference')`)
  }

  if (resourceType === 'AllergyIntolerance') {
    return buildPatientRefPredicate(
      `COALESCE(json_extract(${json}, '$.patient.reference'), json_extract(${json}, '$.subject.reference'))`,
    )
  }

  if (resourceType === 'Account') {
    return buildPatientRefPredicate(
      `COALESCE(json_extract(${json}, '$.subject[0].reference'), json_extract(${json}, '$.subject.reference'))`,
    )
  }

  if (resourceType === 'Provenance' && allowProvenanceNesting) {
    const refExpr = `CASE WHEN pt.type = 'object' THEN json_extract(pt.value, '$.reference') END`
    const targetTypeExpr = `substr(${refExpr}, 1, instr(${refExpr}, '/') - 1)`
    const targetIdExpr = `substr(${refExpr}, instr(${refExpr}, '/') + 1)`
    const tgtPatientPred = buildPatientIdPredicate(targetIdExpr, false)
    const tgtEncounterPred = buildFhirResourceAccessPredicate('tgt', 'Encounter', accessFilter, false)
    const tgtAuditPred = buildFhirResourceAccessPredicate('tgt', 'AuditEvent', accessFilter, false)
    const tgtTaskPred = buildFhirResourceAccessPredicate('tgt', 'Task', accessFilter, false)
    const tgtBundlePred = buildFhirResourceAccessPredicate('tgt', 'Bundle', accessFilter, false)
    const tgtDocRefPred = buildFhirResourceAccessPredicate('tgt', 'DocumentReference', accessFilter, false)
    const tgtSpecimenPred = buildFhirResourceAccessPredicate('tgt', 'Specimen', accessFilter, false)
    const tgtAllergyPred = buildFhirResourceAccessPredicate('tgt', 'AllergyIntolerance', accessFilter, false)
    const tgtAccountPred = buildFhirResourceAccessPredicate('tgt', 'Account', accessFilter, false)
    const tgtStandardPred = buildFhirResourceAccessPredicate('tgt', 'Observation', accessFilter, false)
    const standardSqlTypes = [...STANDARD_ENCOUNTER_OR_SUBJECT_TYPES].map(type => `'${type}'`).join(', ')
    return {
      sql: `(
        json_type(${json}, '$.target') = 'array'
        AND json_array_length(${json}, '$.target') > 0
        AND NOT EXISTS (
          SELECT 1
          FROM json_each(${json}, '$.target') AS pt
          WHERE NOT (
            pt.type = 'object'
            AND ${refExpr} LIKE '%/%'
            AND (
              CASE
                WHEN ${targetTypeExpr} IN (${FHIR_NON_PATIENT_SQL_LIST}) THEN 1
                WHEN ${targetTypeExpr} = 'Patient' THEN (${tgtPatientPred.sql})
                WHEN ${targetTypeExpr} = 'Encounter' THEN EXISTS (
                  SELECT 1 FROM fhir_resource AS tgt
                  WHERE tgt.workspace_id = ${ws} AND tgt.epoch = ${ep}
                    AND tgt.resource_type = 'Encounter' AND tgt.resource_id = ${targetIdExpr}
                    AND tgt.deleted = 0 AND (${tgtEncounterPred.sql})
                )
                WHEN ${targetTypeExpr} = 'AuditEvent' THEN EXISTS (
                  SELECT 1 FROM fhir_resource AS tgt
                  WHERE tgt.workspace_id = ${ws} AND tgt.epoch = ${ep}
                    AND tgt.resource_type = 'AuditEvent' AND tgt.resource_id = ${targetIdExpr}
                    AND tgt.deleted = 0 AND (${tgtAuditPred.sql})
                )
                WHEN ${targetTypeExpr} = 'Task' THEN EXISTS (
                  SELECT 1 FROM fhir_resource AS tgt
                  WHERE tgt.workspace_id = ${ws} AND tgt.epoch = ${ep}
                    AND tgt.resource_type = 'Task' AND tgt.resource_id = ${targetIdExpr}
                    AND tgt.deleted = 0 AND (${tgtTaskPred.sql})
                )
                WHEN ${targetTypeExpr} = 'Bundle' THEN EXISTS (
                  SELECT 1 FROM fhir_resource AS tgt
                  WHERE tgt.workspace_id = ${ws} AND tgt.epoch = ${ep}
                    AND tgt.resource_type = 'Bundle' AND tgt.resource_id = ${targetIdExpr}
                    AND tgt.deleted = 0 AND (${tgtBundlePred.sql})
                )
                WHEN ${targetTypeExpr} = 'DocumentReference' THEN EXISTS (
                  SELECT 1 FROM fhir_resource AS tgt
                  WHERE tgt.workspace_id = ${ws} AND tgt.epoch = ${ep}
                    AND tgt.resource_type = 'DocumentReference' AND tgt.resource_id = ${targetIdExpr}
                    AND tgt.deleted = 0 AND (${tgtDocRefPred.sql})
                )
                WHEN ${targetTypeExpr} = 'Specimen' THEN EXISTS (
                  SELECT 1 FROM fhir_resource AS tgt
                  WHERE tgt.workspace_id = ${ws} AND tgt.epoch = ${ep}
                    AND tgt.resource_type = 'Specimen' AND tgt.resource_id = ${targetIdExpr}
                    AND tgt.deleted = 0 AND (${tgtSpecimenPred.sql})
                )
                WHEN ${targetTypeExpr} = 'AllergyIntolerance' THEN EXISTS (
                  SELECT 1 FROM fhir_resource AS tgt
                  WHERE tgt.workspace_id = ${ws} AND tgt.epoch = ${ep}
                    AND tgt.resource_type = 'AllergyIntolerance' AND tgt.resource_id = ${targetIdExpr}
                    AND tgt.deleted = 0 AND (${tgtAllergyPred.sql})
                )
                WHEN ${targetTypeExpr} = 'Account' THEN EXISTS (
                  SELECT 1 FROM fhir_resource AS tgt
                  WHERE tgt.workspace_id = ${ws} AND tgt.epoch = ${ep}
                    AND tgt.resource_type = 'Account' AND tgt.resource_id = ${targetIdExpr}
                    AND tgt.deleted = 0 AND (${tgtAccountPred.sql})
                )
                WHEN ${targetTypeExpr} IN (${standardSqlTypes}) THEN EXISTS (
                  SELECT 1 FROM fhir_resource AS tgt
                  WHERE tgt.workspace_id = ${ws} AND tgt.epoch = ${ep}
                    AND tgt.resource_type = ${targetTypeExpr} AND tgt.resource_id = ${targetIdExpr}
                    AND tgt.deleted = 0 AND (${tgtStandardPred.sql})
                )
                ELSE 0
              END
            )
          )
        )
      )`,
      params: [
        ...tgtPatientPred.params,
        ...tgtEncounterPred.params,
        ...tgtAuditPred.params,
        ...tgtTaskPred.params,
        ...tgtBundlePred.params,
        ...tgtDocRefPred.params,
        ...tgtSpecimenPred.params,
        ...tgtAllergyPred.params,
        ...tgtAccountPred.params,
        ...tgtStandardPred.params,
      ],
    }
  }

  return SQL_FALSE
}

export interface FhirChangeLogEntry {
  readonly lastUpdated: string
  readonly resource: FhirResource
  readonly resourceId: string
  readonly sequence: number
  readonly versionId: number
}

export interface FhirChangeFeedPage {
  readonly entries: FhirChangeLogEntry[]
  readonly hasMore: boolean
  readonly latestSequence: number | undefined
}

const batchRowSchema = z.strictObject({
  content_json: z.string().nullable(),
  resource_id: z.string().min(1),
  resource_type: z.string().min(1),
  version_id: z.int().positive(),
})

const searchCursorSchema = z.object({
  epoch: z.string().min(1),
  expiresAt: z.number().int().positive(),
  lastUpdated: z.string().min(1),
  queryHash: z.string().regex(/^[a-f0-9]{64}$/),
  resourceId: z.string().min(1),
  resourceType: z.string().min(1),
  workspaceId: z.string().min(1),
}).strict()

type SearchCursor = z.infer<typeof searchCursorSchema>

export type FhirRepositoryErrorCode =
  | 'CONFLICT'
  | 'CROSS_MODULE_WRITE_FORBIDDEN'
  | 'INVALID'
  | 'NOT_FOUND'
  | 'NOT_SUPPORTED'

export interface FhirCrossModuleWriteDetails {
  readonly existingSourceModule: FhirSourceModule
  readonly resourceId: string
  readonly resourceType: string
  readonly writerModule: OperationOwnerModule
}

export class FhirRepositoryError extends Error {
  readonly code: FhirRepositoryErrorCode
  readonly details: FhirCrossModuleWriteDetails | undefined

  constructor(
    code: FhirRepositoryErrorCode,
    message: string,
    details?: FhirCrossModuleWriteDetails,
  ) {
    super(message)
    this.name = 'FhirRepositoryError'
    this.code = code
    this.details = details
  }
}

function normalizeStoredSourceModule(raw: string | undefined): FhirSourceModule {
  if (raw === undefined || raw === FHIR_LEGACY_SOURCE_MODULE) return FHIR_LEGACY_SOURCE_MODULE
  const parsed = operationOwnerModuleSchema.safeParse(raw)
  return parsed.success ? parsed.data : FHIR_LEGACY_SOURCE_MODULE
}

function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function parseStoredResource(content: string): FhirResource {
  return fhirResourceSchema.parse(JSON.parse(content))
}

function valuesAtPath(value: unknown, path: string[]): unknown[] {
  if (path.length === 0) return Array.isArray(value) ? value : [value]
  if (Array.isArray(value)) return value.flatMap(entry => valuesAtPath(entry, path))
  if (typeof value !== 'object' || value === null) return []
  const [head, ...tail] = path
  if (head === undefined) return []
  return valuesAtPath((value as Record<string, unknown>)[head], tail)
}

const localReferencePattern = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9.-]{1,64})$/

function localReferences(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(localReferences)
  if (typeof value !== 'object' || value === null) return []
  const record = value as Record<string, unknown>
  return [
    ...(typeof record.reference === 'string' && localReferencePattern.test(record.reference)
      ? [record.reference]
      : []),
    ...Object.entries(record)
      .filter(([key]) => key !== 'reference')
      .flatMap(([, entry]) => localReferences(entry)),
  ]
}

const databasesWithSourceModuleColumn = new WeakSet<ClinMeshDatabase>()
const writeSequences = new WeakMap<ClinMeshDatabase['driver'], Map<string, number>>()
let batchSavepointSequence = 0

export class FhirRepository {
  readonly #cursorSecret: string | undefined
  readonly #database: ClinMeshDatabase
  readonly #now: () => Date
  readonly #sourceModule: OperationOwnerModule | undefined

  constructor(database: ClinMeshDatabase, options: FhirRepositoryOptions = {}) {
    this.#database = database
    this.#cursorSecret = options.cursorSecret
    this.#now = options.now ?? (() => new Date())
    this.#sourceModule = options.sourceModule
  }

  get sourceModule(): OperationOwnerModule | undefined {
    return this.#sourceModule
  }

  writeSequence(resourceType: string): number {
    let sequences = writeSequences.get(this.#database.driver)
    if (!sequences) {
      sequences = new Map()
      writeSequences.set(this.#database.driver, sequences)
    }
    return sequences.get(resourceType) ?? 0
  }

  /** 返回绑定到指定写入模块作用域的视图，共享底层连接与时钟。已绑定模块作用域的视图禁止重绑至其他模块。 */
  forModule(moduleId: OperationOwnerModule): FhirRepository {
    if (this.#sourceModule === moduleId) return this
    if (this.#sourceModule !== undefined) {
      throw new FhirRepositoryError(
        'CROSS_MODULE_WRITE_FORBIDDEN',
        `Module-scoped FhirRepository for "${this.#sourceModule}" cannot be rebound to "${moduleId}"`,
      )
    }
    return new FhirRepository(this.#database, {
      ...(this.#cursorSecret === undefined ? {} : { cursorSecret: this.#cursorSecret }),
      now: this.#now,
      sourceModule: moduleId,
    })
  }

  readSourceModule(
    context: RepositoryContext,
    resourceType: string,
    resourceId: string,
  ): FhirSourceModule | undefined {
    const row = this.#currentRow(context, resourceType, resourceId)
    if (row === undefined) return undefined
    return normalizeStoredSourceModule(row.source_module)
  }

  create(context: RepositoryContext, input: FhirResource, options?: FhirWriteOptions): FhirResource {
    return this.#create(context, input, 'fhir-native', options)
  }

  createBatch(
    context: RepositoryContext,
    inputs: readonly FhirResource[],
    options?: FhirWriteOptions,
  ): FhirResource[] {
    return this.#createBatch(context, inputs, 'fhir-native', options)
  }

  createProjection(context: RepositoryContext, input: FhirResource, options?: FhirWriteOptions): FhirResource {
    return this.#create(context, input, 'domain-projection', options)
  }

  createImmutable(context: RepositoryContext, input: FhirResource, options?: FhirWriteOptions): FhirResource {
    return this.#create(context, input, 'fhir-native-immutable', options)
  }

  #create(
    context: RepositoryContext,
    input: FhirResource,
    ownerKind: FhirResourceOwnerKind,
    options?: FhirWriteOptions,
  ): FhirResource {
    const resource = fhirResourceSchema.parse(input)
    if (getResourceOwnership(resource.resourceType) !== ownerKind) {
      throw new FhirRepositoryError(
        'NOT_SUPPORTED',
        `${resource.resourceType} cannot be created through the ${ownerKind} write path`,
      )
    }
    const existing = this.#existingRow(context, resource.resourceType, resource.id)
    if (existing !== undefined && existing.deleted === 0) {
      throw new FhirRepositoryError('CONFLICT', `${resource.resourceType}/${resource.id} already exists`)
    }
    if (existing !== undefined) {
      const existingSourceModule = normalizeStoredSourceModule(existing.source_module)
      if (
        this.#sourceModule !== undefined
        && options?.sourceModule !== undefined
        && options.sourceModule !== this.#sourceModule
      ) {
        throw new FhirRepositoryError(
          'CROSS_MODULE_WRITE_FORBIDDEN',
          `Module "${this.#sourceModule}" cannot impersonate "${options.sourceModule}" when recreating ${resource.resourceType}/${resource.id}`,
          {
            existingSourceModule,
            resourceId: resource.id,
            resourceType: resource.resourceType,
            writerModule: this.#sourceModule,
          },
        )
      }
      const writerModule = this.#sourceModule ?? options?.sourceModule
      const targetSourceModule = this.#assertCrossModuleWriteAllowed(
        resource.resourceType,
        resource.id,
        existingSourceModule,
        writerModule,
      )
      return this.#write(context, resource, existing.version_id + 1, ownerKind, targetSourceModule)
    }
    if (
      options?.sourceModule !== undefined
      && options.sourceModule !== this.#sourceModule
      && !isModuleAuthorizedForLegacyFhirResource(resource.resourceType, options.sourceModule)
    ) {
      throw new FhirRepositoryError(
        'CROSS_MODULE_WRITE_FORBIDDEN',
        `Module "${this.#sourceModule ?? 'root'}" cannot assign ownership of ${resource.resourceType}/${resource.id} to unauthorized module "${options.sourceModule}"`,
        {
          existingSourceModule: FHIR_LEGACY_SOURCE_MODULE,
          resourceId: resource.id,
          resourceType: resource.resourceType,
          writerModule: this.#sourceModule ?? options.sourceModule,
        },
      )
    }
    const targetSourceModule: FhirSourceModule = options?.sourceModule ?? this.#sourceModule ?? FHIR_LEGACY_SOURCE_MODULE
    return this.#write(context, resource, 1, ownerKind, targetSourceModule)
  }

  #createBatch(
    context: RepositoryContext,
    inputs: readonly FhirResource[],
    ownerKind: FhirResourceOwnerKind,
    options?: FhirWriteOptions,
  ): FhirResource[] {
    if (inputs.length === 0) return []
    const parsedResources: FhirResource[] = []
    const batchKeySet = new Set<string>()
    for (const input of inputs) {
      const resource = fhirResourceSchema.parse(input)
      if (getResourceOwnership(resource.resourceType) !== ownerKind) {
        throw new FhirRepositoryError(
          'NOT_SUPPORTED',
          `${resource.resourceType} cannot be created through the ${ownerKind} write path`,
        )
      }
      const key = `${resource.resourceType}/${resource.id}`
      if (batchKeySet.has(key)) {
        throw new FhirRepositoryError('CONFLICT', `${key} already exists`)
      }
      batchKeySet.add(key)
      parsedResources.push(resource)
    }

    const hasSourceModule = this.#hasSourceModuleColumn()
    const sourceModuleSelect = hasSourceModule ? ', resource.source_module' : ''
    const alreadyInTransaction = this.#database.driver.inTransaction
    const savepointName = alreadyInTransaction
      ? `clinmesh_fhir_batch_sp_${++batchSavepointSequence}`
      : undefined
    let savepointOpen = false

    if (savepointName !== undefined) {
      this.#database.driver.exec(`SAVEPOINT ${savepointName}`)
      savepointOpen = true
    } else {
      this.#database.driver.exec('BEGIN IMMEDIATE')
    }
    try {
      const existingRows = this.#database.driver.prepare(`
        SELECT resource.resource_type, resource.resource_id, resource.deleted, resource.version_id${sourceModuleSelect}
        FROM json_each(?) AS requested
        JOIN fhir_resource AS resource
          ON resource.workspace_id = ? AND resource.epoch = ?
         AND resource.resource_type = json_extract(requested.value, '$.resourceType')
         AND resource.resource_id = json_extract(requested.value, '$.id')
      `).all(
        JSON.stringify(parsedResources.map(resource => ({
          id: resource.id,
          resourceType: resource.resourceType,
        }))),
        context.workspaceId,
        context.epoch,
      ) as Array<{
        deleted: number
        resource_id: string
        resource_type: string
        source_module?: string
        version_id: number
      }>
      const existingByKey = new Map(existingRows.map(row => [`${row.resource_type}/${row.resource_id}`, row]))

      const prepared: Array<{
        committed: FhirResource
        content: string
        hash: string
        recreated: boolean
        sourceModule: FhirSourceModule
        versionId: number
      }> = []

      for (const resource of parsedResources) {
        const key = `${resource.resourceType}/${resource.id}`
        const existing = existingByKey.get(key)
        let versionId = 1
        let targetSourceModule: FhirSourceModule
        let recreated = false
        if (existing !== undefined) {
          if (existing.deleted === 0) {
            throw new FhirRepositoryError('CONFLICT', `${key} already exists`)
          }
          const existingSourceModule = normalizeStoredSourceModule(existing.source_module)
          if (
            this.#sourceModule !== undefined
            && options?.sourceModule !== undefined
            && options.sourceModule !== this.#sourceModule
          ) {
            throw new FhirRepositoryError(
              'CROSS_MODULE_WRITE_FORBIDDEN',
              `Module "${this.#sourceModule}" cannot impersonate "${options.sourceModule}" when recreating ${key}`,
              {
                existingSourceModule,
                resourceId: resource.id,
                resourceType: resource.resourceType,
                writerModule: this.#sourceModule,
              },
            )
          }
          const writerModule = this.#sourceModule ?? options?.sourceModule
          targetSourceModule = this.#assertCrossModuleWriteAllowed(
            resource.resourceType,
            resource.id,
            existingSourceModule,
            writerModule,
          )
          versionId = existing.version_id + 1
          recreated = true
        } else {
          if (
            options?.sourceModule !== undefined
            && options.sourceModule !== this.#sourceModule
            && !isModuleAuthorizedForLegacyFhirResource(resource.resourceType, options.sourceModule)
          ) {
            throw new FhirRepositoryError(
              'CROSS_MODULE_WRITE_FORBIDDEN',
              `Module "${this.#sourceModule ?? 'root'}" cannot assign ownership of ${key} to unauthorized module "${options.sourceModule}"`,
              {
                existingSourceModule: FHIR_LEGACY_SOURCE_MODULE,
                resourceId: resource.id,
                resourceType: resource.resourceType,
                writerModule: this.#sourceModule ?? options.sourceModule,
              },
            )
          }
          targetSourceModule = options?.sourceModule ?? this.#sourceModule ?? FHIR_LEGACY_SOURCE_MODULE
        }

        const committed = fhirResourceSchema.parse({
          ...resource,
          meta: {
            ...resource.meta,
            lastUpdated: this.#now().toISOString(),
            versionId: String(versionId),
          },
        })
        const content = JSON.stringify(committed)
        prepared.push({
          committed,
          content,
          hash: contentHash(content),
          recreated,
          sourceModule: targetSourceModule,
          versionId,
        })
      }

      const chunkSize = 100
      for (let offset = 0; offset < prepared.length; offset += chunkSize) {
        const chunk = prepared.slice(offset, offset + chunkSize)
        const historyPlaceholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')
        const historyParams: Array<string | number | undefined> = []
        for (const item of chunk) {
          historyParams.push(
            context.workspaceId,
            context.epoch,
            item.committed.resourceType,
            item.committed.id,
            item.versionId,
            item.committed.meta?.lastUpdated,
            ownerKind,
            item.content,
            item.hash,
          )
        }
        this.#database.driver.prepare(`
          INSERT INTO fhir_history (
            workspace_id, epoch, resource_type, resource_id, version_id,
            last_updated, owner_kind, content_json, content_hash
          ) VALUES ${historyPlaceholders}
        `).run(...historyParams)

        if (hasSourceModule) {
          const resourcePlaceholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')
          const resourceParams: Array<string | number | undefined> = []
          for (const item of chunk) {
            resourceParams.push(
              context.workspaceId,
              context.epoch,
              item.committed.resourceType,
              item.committed.id,
              item.versionId,
              item.committed.meta?.lastUpdated,
              ownerKind,
              item.content,
              item.hash,
              item.sourceModule,
            )
          }
          this.#database.driver.prepare(`
            INSERT INTO fhir_resource (
              workspace_id, epoch, resource_type, resource_id, version_id,
              last_updated, owner_kind, content_json, content_hash, source_module
            ) VALUES ${resourcePlaceholders}
            ON CONFLICT (workspace_id, epoch, resource_type, resource_id)
            DO UPDATE SET
              version_id = excluded.version_id,
              last_updated = excluded.last_updated,
              owner_kind = excluded.owner_kind,
              deleted = 0,
              content_json = excluded.content_json,
              content_hash = excluded.content_hash,
              source_module = excluded.source_module
          `).run(...resourceParams)
        } else {
          this.#database.driver.prepare(`
            INSERT INTO fhir_resource (
              workspace_id, epoch, resource_type, resource_id, version_id,
              last_updated, owner_kind, content_json, content_hash
            ) VALUES ${historyPlaceholders}
            ON CONFLICT (workspace_id, epoch, resource_type, resource_id)
            DO UPDATE SET
              version_id = excluded.version_id,
              last_updated = excluded.last_updated,
              owner_kind = excluded.owner_kind,
              deleted = 0,
              content_json = excluded.content_json,
              content_hash = excluded.content_hash
          `).run(...historyParams)
        }
      }

      const externalRefs = new Map<string, { id: string; resourceType: string }>()
      const searchEntries: Array<{
        exactValue: string
        normalized: string
        param: string
        resourceId: string
        resourceType: string
      }> = []

      for (const item of prepared) {
        for (const reference of new Set(localReferences(item.committed))) {
          if (batchKeySet.has(reference)) continue
          const match = localReferencePattern.exec(reference)
          if (match === null) continue
          const [, targetType, targetId] = match
          if (targetType !== undefined && targetId !== undefined) {
            externalRefs.set(reference, { id: targetId, resourceType: targetType })
          }
        }
        if (item.recreated) {
          this.#database.driver.prepare(`
            DELETE FROM fhir_sp_string
            WHERE workspace_id = ? AND epoch = ? AND resource_type = ? AND resource_id = ?
          `).run(context.workspaceId, context.epoch, item.committed.resourceType, item.committed.id)
        }
        searchEntries.push(...this.#collectSearchIndexEntries(item.committed))
      }

      if (externalRefs.size > 0) {
        const foundRows = this.#database.driver.prepare(`
          SELECT DISTINCT resource.resource_type, resource.resource_id
          FROM json_each(?) AS requested
          JOIN fhir_resource AS resource
            ON resource.workspace_id = ? AND resource.epoch = ?
           AND resource.resource_type = json_extract(requested.value, '$.resourceType')
           AND resource.resource_id = json_extract(requested.value, '$.id')
           AND resource.deleted = 0
        `).all(JSON.stringify([...externalRefs.values()]), context.workspaceId, context.epoch) as Array<{
          resource_id: string
          resource_type: string
        }>
        const foundKeys = new Set(foundRows.map(row => `${row.resource_type}/${row.resource_id}`))
        for (const reference of externalRefs.keys()) {
          if (!foundKeys.has(reference)) {
            throw new FhirRepositoryError(
              'INVALID',
              `The FHIR reference target was not found in the active context: ${reference}`,
            )
          }
        }
      }

      for (let offset = 0; offset < searchEntries.length; offset += chunkSize) {
        const chunk = searchEntries.slice(offset, offset + chunkSize)
        const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')
        const params: string[] = []
        for (const entry of chunk) {
          params.push(
            context.workspaceId,
            context.epoch,
            entry.resourceType,
            entry.resourceId,
            entry.param,
            entry.normalized,
            entry.exactValue,
          )
        }
        this.#database.driver.prepare(`
          INSERT OR IGNORE INTO fhir_sp_string (
            workspace_id, epoch, resource_type, resource_id, param, normalized, exact_value
          ) VALUES ${placeholders}
        `).run(...params)
      }

      const sequences = writeSequences.get(this.#database.driver)
      if (sequences !== undefined) {
        for (const item of prepared) {
          sequences.set(item.committed.resourceType, (sequences.get(item.committed.resourceType) ?? 0) + 1)
        }
      }

      if (savepointName !== undefined) {
        this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
        savepointOpen = false
      } else {
        this.#database.driver.exec('COMMIT')
      }
      return prepared.map(item => item.committed)
    } catch (error) {
      if (savepointName !== undefined) {
        if (savepointOpen && this.#database.driver.inTransaction) {
          savepointOpen = false
          this.#database.driver.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`)
          this.#database.driver.exec(`RELEASE SAVEPOINT ${savepointName}`)
        }
      } else if (this.#database.driver.inTransaction) {
        this.#database.driver.exec('ROLLBACK')
      }
      throw error
    }
  }

  update(
    context: RepositoryContext,
    input: FhirResource,
    expectedVersion: string,
    options?: FhirWriteOptions,
  ): FhirResource {
    return this.#update(context, input, expectedVersion, 'fhir-native', options)
  }

  updateProjection(
    context: RepositoryContext,
    input: FhirResource,
    expectedVersion: string,
    options?: FhirWriteOptions,
  ): FhirResource {
    return this.#update(context, input, expectedVersion, 'domain-projection', options)
  }

  #update(
    context: RepositoryContext,
    input: FhirResource,
    expectedVersion: string,
    ownerKind: FhirResourceOwnerKind,
    options?: FhirWriteOptions,
  ): FhirResource {
    const resource = fhirResourceSchema.parse(input)
    const existing = this.#currentRow(context, resource.resourceType, resource.id)
    if (existing === undefined) {
      throw new FhirRepositoryError('NOT_FOUND', `${resource.resourceType}/${resource.id} was not found`)
    }
    if (existing.owner_kind !== ownerKind) {
      throw new FhirRepositoryError(
        'NOT_SUPPORTED',
        `${resource.resourceType}/${resource.id} is owned by ${existing.owner_kind}`,
      )
    }
    const existingSourceModule = normalizeStoredSourceModule(existing.source_module)
    if (
      this.#sourceModule !== undefined
      && options?.sourceModule !== undefined
      && options.sourceModule !== this.#sourceModule
    ) {
      throw new FhirRepositoryError(
        'CROSS_MODULE_WRITE_FORBIDDEN',
        `Module "${this.#sourceModule}" cannot impersonate "${options.sourceModule}" when updating ${resource.resourceType}/${resource.id}`,
        {
          existingSourceModule,
          resourceId: resource.id,
          resourceType: resource.resourceType,
          writerModule: this.#sourceModule,
        },
      )
    }
    const writerModule = this.#sourceModule ?? options?.sourceModule
    const nextSourceModule = this.#assertCrossModuleWriteAllowed(
      resource.resourceType,
      resource.id,
      existingSourceModule,
      writerModule,
    )
    if (String(existing.version_id) !== expectedVersion) {
      throw new FhirRepositoryError('CONFLICT', `Expected version ${expectedVersion} but found ${existing.version_id}`)
    }
    return this.#write(context, resource, existing.version_id + 1, ownerKind, nextSourceModule)
  }

  #assertCrossModuleWriteAllowed(
    resourceType: string,
    resourceId: string,
    existingSourceModule: FhirSourceModule,
    writerModule: OperationOwnerModule | undefined,
  ): FhirSourceModule {
    if (writerModule === undefined) return existingSourceModule
    if (existingSourceModule === writerModule) return writerModule
    if (existingSourceModule === FHIR_LEGACY_SOURCE_MODULE) {
      if (isModuleAuthorizedForLegacyFhirResource(resourceType, writerModule)) {
        return writerModule
      }
      throw new FhirRepositoryError(
        'CROSS_MODULE_WRITE_FORBIDDEN',
        `Module "${writerModule}" is not authorized to claim legacy ${resourceType}/${resourceId}`,
        {
          existingSourceModule,
          resourceId,
          resourceType,
          writerModule,
        },
      )
    }
    throw new FhirRepositoryError(
      'CROSS_MODULE_WRITE_FORBIDDEN',
      `Module "${writerModule}" cannot overwrite ${resourceType}/${resourceId} owned by "${existingSourceModule}"`,
      {
        existingSourceModule,
        resourceId,
        resourceType,
        writerModule,
      },
    )
  }

  #hasSourceModuleColumn(): boolean {
    if (databasesWithSourceModuleColumn.has(this.#database)) return true
    const columns = this.#database.driver.prepare('PRAGMA table_info(fhir_resource)').all() as Array<{ name: string }>
    if (columns.some(column => column.name === 'source_module')) {
      databasesWithSourceModuleColumn.add(this.#database)
      return true
    }
    return false
  }

  read(
    context: RepositoryContext,
    resourceType: string,
    resourceId: string,
    options?: FhirReadOptions,
  ): FhirResource {
    const row = this.#currentRow(context, resourceType, resourceId, options?.accessFilter)
    if (row === undefined) {
      throw new FhirRepositoryError('NOT_FOUND', `${resourceType}/${resourceId} was not found`)
    }
    return sanitizeResourceForAccessFilter(parseStoredResource(row.content_json), options?.accessFilter)
  }

  tryRead(
    context: RepositoryContext,
    resourceType: string,
    resourceId: string,
    options?: FhirReadOptions,
  ): FhirResource | undefined {
    const row = this.#currentRow(context, resourceType, resourceId, options?.accessFilter)
    return row === undefined
      ? undefined
      : sanitizeResourceForAccessFilter(parseStoredResource(row.content_json), options?.accessFilter)
  }

  exists(
    context: RepositoryContext,
    resourceType: string,
    resourceId: string,
    options: { readonly includeDeleted?: boolean } = {},
  ): boolean {
    const deletedClause = options.includeDeleted === true ? '' : 'AND deleted = 0'
    return this.#database.driver.prepare(`
      SELECT 1
      FROM fhir_resource
      WHERE workspace_id = ?
        AND epoch = ?
        AND resource_type = ?
        AND resource_id = ?
        ${deletedClause}
    `).get(context.workspaceId, context.epoch, resourceType, resourceId) !== undefined
  }

  listActiveByType(context: RepositoryContext, resourceType: string): FhirResource[] {
    const rows = this.#database.driver.prepare(`
      SELECT content_json
      FROM fhir_resource
      WHERE workspace_id = ?
        AND epoch = ?
        AND resource_type = ?
        AND deleted = 0
      ORDER BY resource_id
    `).all(context.workspaceId, context.epoch, resourceType) as Array<{ content_json: string }>
    return rows.map(row => parseStoredResource(row.content_json))
  }

  listEncounterFinalObservationJsons(context: RepositoryContext, encounterId: string): string[] {
    const rows = z.array(z.object({ content_json: z.string() }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT content_json
        FROM fhir_resource
        WHERE workspace_id = ? AND epoch = ? AND deleted = 0
          AND resource_type = 'Observation'
          AND json_extract(content_json, '$.encounter.reference') = ?
          AND json_extract(content_json, '$.status') IN ('final', 'amended', 'corrected')
      `).all(context.workspaceId, context.epoch, `Encounter/${encounterId}`),
    )
    return rows.map(row => row.content_json)
  }

  listFormalEvidenceJsons(
    context: RepositoryContext,
    patientId: string,
    encounterId: string,
    limit: number,
  ): string[] {
    const rows = z.array(z.object({ content_json: z.string() }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT content_json
        FROM fhir_resource
        WHERE workspace_id = ? AND epoch = ? AND deleted = 0
          AND resource_type IN ('Condition', 'Observation')
          AND (
            json_extract(content_json, '$.encounter.reference') = ?
            OR (
              resource_type = 'Condition'
              AND json_extract(content_json, '$.subject.reference') = ?
            )
          )
        ORDER BY last_updated DESC, resource_type, resource_id
        LIMIT ?
      `).all(context.workspaceId, context.epoch, `Encounter/${encounterId}`, `Patient/${patientId}`, limit),
    )
    return rows.map(row => row.content_json)
  }

  listPatientClinicalResourceJsons(context: RepositoryContext, patientId: string): string[] {
    const rows = z.array(z.object({ content_json: z.string() }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT content_json
        FROM fhir_resource
        WHERE workspace_id = ? AND epoch = ? AND deleted = 0
          AND resource_type IN ('Condition', 'Observation', 'Procedure')
          AND json_extract(content_json, '$.subject.reference') = ?
      `).all(context.workspaceId, context.epoch, `Patient/${patientId}`),
    )
    return rows.map(row => row.content_json)
  }

  compositionPrecedesFirstReport(context: RepositoryContext, compositionId: string, reportIds: string[]): boolean {
    if (!reportIds.length) return false
    // 虚拟时钟可能停在同一刻，报告签发时间也可能早于回传。只在同一历史表内比较首次写入的顺序。
    const row = this.#database.driver.prepare(`
      SELECT MIN(c.rowid) < MIN(r.rowid) AS precedes
      FROM fhir_history AS c JOIN fhir_history AS r
        ON r.workspace_id = c.workspace_id AND r.epoch = c.epoch
      WHERE c.workspace_id = ? AND c.epoch = ?
        AND c.resource_type = 'Composition' AND c.resource_id = ? AND c.version_id = 1
        AND r.resource_type = 'DiagnosticReport' AND r.version_id = 1
        AND r.resource_id IN (SELECT value FROM json_each(?))
    `).get(context.workspaceId, context.epoch, compositionId, JSON.stringify(reportIds))
    return z.object({ precedes: z.union([z.literal(0), z.literal(1)]) }).parse(row).precedes === 1
  }

  readRawContentJson(
    context: RepositoryContext,
    resourceType: string,
    resourceId: string,
    versionId?: string,
  ): string | undefined {
    if (versionId !== undefined) {
      const parsedVersion = Number.parseInt(versionId, 10)
      if (!Number.isInteger(parsedVersion) || parsedVersion <= 0) return undefined
      const row = z.object({ content_json: z.string() }).optional().parse(
        this.#database.driver.prepare(`
          SELECT content_json
          FROM fhir_history
          WHERE workspace_id = ? AND epoch = ? AND resource_type = ? AND resource_id = ? AND version_id = ?
        `).get(context.workspaceId, context.epoch, resourceType, resourceId, parsedVersion),
      )
      return row?.content_json
    }
    const current = z.object({ content_json: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT content_json
        FROM fhir_resource
        WHERE workspace_id = ? AND epoch = ? AND resource_type = ? AND resource_id = ?
      `).get(context.workspaceId, context.epoch, resourceType, resourceId),
    )
    if (current !== undefined) return current.content_json
    const latestHistory = z.object({ content_json: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT content_json
        FROM fhir_history
        WHERE workspace_id = ? AND epoch = ? AND resource_type = ? AND resource_id = ?
        ORDER BY version_id DESC
        LIMIT 1
      `).get(context.workspaceId, context.epoch, resourceType, resourceId),
    )
    return latestHistory?.content_json
  }

  listActivePatientRecords(context: RepositoryContext): Array<{ id: string; content_json: string }> {
    return z.array(z.object({ content_json: z.string(), id: z.string() }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT resource_id AS id, content_json
        FROM fhir_resource
        WHERE workspace_id = ? AND epoch = ? AND resource_type = 'Patient' AND deleted = 0
        ORDER BY resource_id ASC
      `).all(context.workspaceId, context.epoch),
    )
  }

  listPatientAllergyHistoryRows(context: RepositoryContext, patientId: string): Array<{
    content_json: string
    deleted: number
    last_updated: string
    resource_id: string
    version_id: number
  }> {
    const patientRef = `Patient/${patientId}`
    return z.array(z.object({
      content_json: z.string(),
      deleted: z.number().int(),
      last_updated: z.string(),
      resource_id: z.string(),
      version_id: z.number().int(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT resource_id, version_id, last_updated, deleted, content_json
        FROM fhir_history
        WHERE workspace_id = ? AND epoch = ?
          AND resource_type = 'AllergyIntolerance'
          AND (
            json_extract(content_json, '$.patient.reference') = ?
            OR json_extract(content_json, '$.subject.reference') = ?
          )
        ORDER BY resource_id ASC, version_id ASC
      `).all(context.workspaceId, context.epoch, patientRef, patientRef),
    )
  }

  listActivePatientFhirHistoryRows(
    context: RepositoryContext,
    resourceType: string,
    patientId: string,
  ): Array<{
    content_json: string
    last_updated: string
    resource_id: string
    version_id: number
  }> {
    const patientRef = `Patient/${patientId}`
    return z.array(z.object({
      content_json: z.string(),
      last_updated: z.string(),
      resource_id: z.string(),
      version_id: z.number().int(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT h.resource_id, h.version_id, h.last_updated, h.content_json
        FROM fhir_history AS h
        WHERE h.workspace_id = ? AND h.epoch = ? AND h.resource_type = ? AND h.deleted = 0
          AND (
            json_extract(h.content_json, '$.subject.reference') = ?
            OR json_extract(h.content_json, '$.patient.reference') = ?
          )
          AND NOT EXISTS (
            SELECT 1 FROM fhir_resource AS r
            WHERE r.workspace_id = h.workspace_id
              AND r.epoch = h.epoch
              AND r.resource_type = h.resource_type
              AND r.resource_id = h.resource_id
              AND r.deleted = 1
          )
        ORDER BY h.resource_id ASC, h.version_id ASC
      `).all(context.workspaceId, context.epoch, resourceType, patientRef, patientRef),
    )
  }

  findMedicationRequestCompletedAt(context: RepositoryContext, orderId: string): string | null | undefined {
    const row = z.object({ completed_at: z.string().nullable() }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT MIN(last_updated) AS completed_at
        FROM fhir_history
        WHERE workspace_id = ? AND epoch = ?
          AND resource_type = 'MedicationRequest'
          AND resource_id = ?
          AND json_extract(content_json, '$.status') = 'completed'
      `).get(context.workspaceId, context.epoch, orderId),
    )
    return row?.completed_at
  }

  listEncounterDiagnosticReportJsons(
    context: RepositoryContext,
    encounterId: string,
    patientId: string,
    options: { readonly statuses?: readonly string[] } = {},
  ): Array<{ resourceId: string; contentJson: string }> {
    const statuses = options.statuses ?? ['final', 'amended', 'corrected']
    const placeholders = statuses.map(() => '?').join(', ')
    const rows = z.array(z.object({ resource_id: z.string(), content_json: z.string() }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT resource_id, content_json
        FROM fhir_resource
        WHERE workspace_id = ? AND epoch = ? AND resource_type = 'DiagnosticReport' AND deleted = 0
          AND json_extract(content_json, '$.encounter.reference') = ?
          AND json_extract(content_json, '$.subject.reference') = ?
          AND json_extract(content_json, '$.status') IN (${placeholders})
        ORDER BY resource_id
      `).all(context.workspaceId, context.epoch, `Encounter/${encounterId}`, `Patient/${patientId}`, ...statuses),
    )
    return rows.map(row => ({ resourceId: row.resource_id, contentJson: row.content_json }))
  }

  readEncounterFinalObservationJson(
    context: RepositoryContext,
    observationId: string,
    encounterId: string,
    patientId: string,
  ): string | undefined {
    const row = z.object({ content_json: z.string() }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT content_json
        FROM fhir_resource
        WHERE workspace_id = ? AND epoch = ? AND resource_type = 'Observation' AND resource_id = ? AND deleted = 0
          AND json_extract(content_json, '$.encounter.reference') = ?
          AND json_extract(content_json, '$.subject.reference') = ?
          AND json_extract(content_json, '$.status') IN ('final', 'amended', 'corrected')
      `).get(context.workspaceId, context.epoch, observationId, `Encounter/${encounterId}`, `Patient/${patientId}`),
    )
    return row?.content_json
  }

  resolvePractitionerRoleDisplayName(
    context: RepositoryContext,
    practitionerRoleId: string,
  ): string | undefined {
    const roleResource = this.readBatch(context, 'PractitionerRole', [practitionerRoleId]).get(practitionerRoleId)
    if (roleResource === undefined) return undefined
    const pracRef = z.object({
      practitioner: z.object({
        display: z.string().trim().min(1).optional(),
        reference: z.string().optional(),
      }).optional(),
    }).safeParse(roleResource).data?.practitioner
    if (pracRef?.display) return pracRef.display
    const pracId = pracRef?.reference?.startsWith('Practitioner/')
      ? pracRef.reference.slice('Practitioner/'.length)
      : undefined
    if (pracId === undefined) return undefined
    const pracResource = this.readBatch(context, 'Practitioner', [pracId]).get(pracId)
    if (pracResource === undefined) return undefined
    return z.object({
      name: z.array(z.object({ text: z.string().trim().min(1).optional() })).optional(),
    }).safeParse(pracResource).data?.name?.[0]?.text
  }

  readReferencesBatch(
    context: RepositoryContext,
    references: readonly { resourceType: string; id: string }[],
  ): Map<string, FhirResource> {
    if (references.length === 0) return new Map()
    const rows = this.#database.driver.prepare(`
      SELECT DISTINCT resource.resource_type, resource.resource_id, resource.content_json
      FROM json_each(?) AS requested
      JOIN fhir_resource AS resource
        ON resource.workspace_id = ? AND resource.epoch = ?
       AND resource.resource_type = json_extract(requested.value, '$.resourceType')
       AND resource.resource_id = json_extract(requested.value, '$.id')
       AND resource.deleted = 0
    `).all(JSON.stringify(references), context.workspaceId, context.epoch) as Array<{
      resource_type: string
      resource_id: string
      content_json: string
    }>
    return new Map(rows.map(row => [
      `${row.resource_type}/${row.resource_id}`,
      parseStoredResource(row.content_json),
    ]))
  }

  readBatch(
    context: RepositoryContext,
    resourceType: string,
    resourceIds: readonly string[],
  ): Map<string, FhirResource> {
    return this.#readBatch(context, resourceType, resourceIds, false)
  }

  readSpecimensForLabels(context: RepositoryContext, ids: readonly string[]): Map<string, FhirResource> {
    return this.#readBatch(context, 'Specimen', ids, true)
  }

  #readBatch(
    context: RepositoryContext,
    resourceType: string,
    resourceIds: readonly string[],
    skipInvalid: boolean,
  ): Map<string, FhirResource> {
    const result = new Map<string, FhirResource>()
    const uniqueIds = [...new Set(resourceIds)]
    if (uniqueIds.length === 0) return result
    const chunkSize = 500
    for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
      const chunk = uniqueIds.slice(offset, offset + chunkSize)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = this.#database.driver.prepare(`
        SELECT resource_id, content_json
        FROM fhir_resource
        WHERE workspace_id = ?
          AND epoch = ?
          AND resource_type = ?
          AND resource_id IN (${placeholders})
          AND deleted = 0
      `).all(context.workspaceId, context.epoch, resourceType, ...chunk) as Array<{
        content_json: string
        resource_id: string
      }>
      for (const row of rows) {
        try {
          result.set(row.resource_id, parseStoredResource(row.content_json))
        } catch (error) {
          if (!skipInvalid || !(error instanceof SyntaxError || error instanceof z.ZodError)) throw error
        }
      }
    }
    return result
  }

  readVersionIdsBatch(
    context: RepositoryContext,
    resourceType: string,
    resourceIds: readonly string[],
  ): Map<string, string> {
    const result = new Map<string, string>()
    const uniqueIds = [...new Set(resourceIds)]
    if (uniqueIds.length === 0) return result
    const chunkSize = 500
    for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
      const chunk = uniqueIds.slice(offset, offset + chunkSize)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = this.#database.driver.prepare(`
        SELECT resource_id, version_id
        FROM fhir_resource
        WHERE workspace_id = ?
          AND epoch = ?
          AND resource_type = ?
          AND resource_id IN (${placeholders})
          AND deleted = 0
      `).all(context.workspaceId, context.epoch, resourceType, ...chunk) as Array<{
        resource_id: string
        version_id: number
      }>
      for (const row of rows) {
        result.set(row.resource_id, String(row.version_id))
      }
    }
    return result
  }

  readMultiTypeBatch(
    context: RepositoryContext,
    input: {
      readonly resources?: ReadonlyArray<{ readonly resourceType: string; readonly ids: readonly string[] }>
      readonly versionIds?: ReadonlyArray<{ readonly resourceType: string; readonly ids: readonly string[] }>
    },
  ): {
    readonly resources: Map<string, Map<string, FhirResource>>
    readonly versionIds: Map<string, Map<string, string>>
  } {
    const resources = new Map<string, Map<string, FhirResource>>()
    const versionIds = new Map<string, Map<string, string>>()
    const fullIdsByType = new Map<string, Set<string>>()
    const versionIdsByType = new Map<string, Set<string>>()
    const allIdsByType = new Map<string, Set<string>>()

    for (const entry of input.resources ?? []) {
      const target = resources.get(entry.resourceType) ?? new Map<string, FhirResource>()
      resources.set(entry.resourceType, target)
      const fullSet = fullIdsByType.get(entry.resourceType) ?? new Set<string>()
      const allSet = allIdsByType.get(entry.resourceType) ?? new Set<string>()
      for (const id of entry.ids) {
        fullSet.add(id)
        allSet.add(id)
      }
      if (fullSet.size > 0) fullIdsByType.set(entry.resourceType, fullSet)
      if (allSet.size > 0) allIdsByType.set(entry.resourceType, allSet)
    }

    for (const entry of input.versionIds ?? []) {
      const target = versionIds.get(entry.resourceType) ?? new Map<string, string>()
      versionIds.set(entry.resourceType, target)
      const versionSet = versionIdsByType.get(entry.resourceType) ?? new Set<string>()
      const allSet = allIdsByType.get(entry.resourceType) ?? new Set<string>()
      for (const id of entry.ids) {
        versionSet.add(id)
        allSet.add(id)
      }
      if (versionSet.size > 0) versionIdsByType.set(entry.resourceType, versionSet)
      if (allSet.size > 0) allIdsByType.set(entry.resourceType, allSet)
    }

    let totalRequestedIds = 0
    for (const set of allIdsByType.values()) totalRequestedIds += set.size
    if (totalRequestedIds === 0) return { resources, versionIds }

    if (totalRequestedIds > 500) {
      for (const [resourceType, ids] of fullIdsByType) {
        resources.set(resourceType, this.#readBatch(context, resourceType, [...ids], false))
      }
      for (const [resourceType, ids] of versionIdsByType) {
        versionIds.set(resourceType, this.readVersionIdsBatch(context, resourceType, [...ids]))
      }
      return { resources, versionIds }
    }

    const fullTypes = [...fullIdsByType.keys()]
    const contentExpr = fullTypes.length === 0
      ? 'NULL AS content_json'
      : `CASE WHEN resource_type IN (${fullTypes.map(() => '?').join(', ')}) THEN content_json ELSE NULL END AS content_json`
    const clauses: string[] = []
    const params: Array<string> = [...fullTypes, context.workspaceId, context.epoch]
    for (const [resourceType, ids] of allIdsByType) {
      const idList = [...ids]
      clauses.push(`(resource_type = ? AND resource_id IN (${idList.map(() => '?').join(', ')}))`)
      params.push(resourceType, ...idList)
    }
    const rows = this.#database.driver.prepare(`
      SELECT resource_type, resource_id, version_id, ${contentExpr}
      FROM fhir_resource
      WHERE workspace_id = ?
        AND epoch = ?
        AND deleted = 0
        AND (${clauses.join(' OR ')})
    `).all(...params)
    for (const raw of rows) {
      const row = batchRowSchema.parse(raw)
      if (fullIdsByType.get(row.resource_type)?.has(row.resource_id) && row.content_json !== null) {
        resources.get(row.resource_type)?.set(row.resource_id, parseStoredResource(row.content_json))
      }
      if (versionIdsByType.get(row.resource_type)?.has(row.resource_id)) {
        versionIds.get(row.resource_type)?.set(row.resource_id, String(row.version_id))
      }
    }
    return { resources, versionIds }
  }

  hasExactSearchValue(
    context: RepositoryContext,
    resourceType: string,
    param: string,
    exactValue: string,
  ): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS present
      FROM fhir_sp_string
      WHERE workspace_id = ?
        AND epoch = ?
        AND resource_type = ?
        AND param = ?
        AND exact_value = ?
      LIMIT 1
    `).get(context.workspaceId, context.epoch, resourceType, param, exactValue) !== undefined
  }

  #buildSearchPatientsQuery(
    context: RepositoryContext,
    input: {
      readonly normalizedPrefix: string
      readonly extraPatientIds: readonly string[]
      readonly accessFilter?: FhirAccessFilter | undefined
    },
  ): { readonly whereClause: string; readonly bindings: Array<string | number> } {
    const escaped = input.normalizedPrefix
      .replaceAll('\\', '\\\\')
      .replaceAll('%', '\\%')
      .replaceAll('_', '\\_')
    const likePattern = `${escaped}%`
    const uniqueExtra = [...new Set(input.extraPatientIds)]
    const extraClause = uniqueExtra.length === 0
      ? ''
      : ` OR resource.resource_id IN (${uniqueExtra.map(() => '?').join(', ')})`
    const bindings: Array<string | number> = [
      context.workspaceId,
      context.epoch,
      likePattern,
      ...uniqueExtra,
    ]
    let accessSql = ''
    if (input.accessFilter !== undefined) {
      const predicate = buildFhirResourceAccessPredicate('resource', 'Patient', input.accessFilter)
      accessSql = `\n        AND (${predicate.sql})`
      bindings.push(...predicate.params)
    }
    const whereClause = `
      WHERE resource.workspace_id = ? AND resource.epoch = ?
        AND resource.resource_type = 'Patient' AND resource.deleted = 0
        AND (
          EXISTS (
            SELECT 1 FROM fhir_sp_string AS lookup
            WHERE lookup.workspace_id = resource.workspace_id
              AND lookup.epoch = resource.epoch
              AND lookup.resource_type = resource.resource_type
              AND lookup.resource_id = resource.resource_id
              AND lookup.param IN ('name', 'identifier')
              AND lookup.normalized LIKE ? ESCAPE '\\'
          )${extraClause}
        )${accessSql}
    `
    return { whereClause, bindings }
  }

  searchPatientsMatching(
    context: RepositoryContext,
    input: {
      readonly normalizedPrefix: string
      readonly extraPatientIds: readonly string[]
      readonly page: number
      readonly pageSize: number
      readonly accessFilter?: FhirAccessFilter | undefined
    },
  ): { readonly total: number; readonly resources: FhirResource[] } {
    const { whereClause, bindings } = this.#buildSearchPatientsQuery(context, input)
    const total = (this.#database.driver.prepare(`
      SELECT COUNT(*) AS count
      FROM fhir_resource AS resource
      ${whereClause}
    `).get(...bindings) as { count: number }).count
    const rows = this.#database.driver.prepare(`
      SELECT resource.content_json
      FROM fhir_resource AS resource
      ${whereClause}
      ORDER BY resource.last_updated DESC, resource.resource_id
      LIMIT ? OFFSET ?
    `).all(...bindings, input.pageSize, (input.page - 1) * input.pageSize) as Array<{
      content_json: string
    }>
    return {
      total,
      resources: rows.map(row =>
        sanitizeResourceForAccessFilter(parseStoredResource(row.content_json), input.accessFilter),
      ),
    }
  }

  explainSearchPatientsMatchingPlan(
    context: RepositoryContext,
    input: {
      readonly normalizedPrefix: string
      readonly extraPatientIds: readonly string[]
      readonly page: number
      readonly pageSize: number
      readonly accessFilter?: FhirAccessFilter | undefined
    },
  ): string[] {
    const { whereClause, bindings } = this.#buildSearchPatientsQuery(context, input)
    const rows = this.#database.driver.prepare(`
      EXPLAIN QUERY PLAN
      SELECT resource.content_json
      FROM fhir_resource AS resource
      ${whereClause}
      ORDER BY resource.last_updated DESC, resource.resource_id
      LIMIT ? OFFSET ?
    `).all(...bindings, input.pageSize, (input.page - 1) * input.pageSize) as Array<{
      detail: string
    }>
    return rows.map(row => row.detail)
  }

  vread(
    context: RepositoryContext,
    resourceType: string,
    resourceId: string,
    versionId: string,
    options?: FhirReadOptions,
  ): FhirResource {
    const accessFilter = options?.accessFilter
    const accessPredicate = accessFilter === undefined
      ? undefined
      : buildFhirResourceAccessPredicate('resource', resourceType, accessFilter)
    const accessClause = accessPredicate === undefined ? '' : `\n        AND (${accessPredicate.sql})`
    const row = this.#database.driver.prepare(`
      SELECT resource.content_json
      FROM fhir_history AS resource
      WHERE resource.workspace_id = ?
        AND resource.epoch = ?
        AND resource.resource_type = ?
        AND resource.resource_id = ?
        AND resource.version_id = ?
        AND resource.deleted = 0${accessClause}
    `).get(
      context.workspaceId,
      context.epoch,
      resourceType,
      resourceId,
      Number(versionId),
      ...(accessPredicate === undefined ? [] : accessPredicate.params),
    ) as {
      content_json: string
    } | undefined
    if (row === undefined) {
      throw new FhirRepositoryError('NOT_FOUND', `${resourceType}/${resourceId}/_history/${versionId} was not found`)
    }
    return sanitizeResourceForAccessFilter(parseStoredResource(row.content_json), accessFilter)
  }

  history(
    context: RepositoryContext,
    resourceType: string,
    resourceId: string,
    options?: FhirReadOptions,
  ): FhirResource[] {
    const accessFilter = options?.accessFilter
    const accessPredicate = accessFilter === undefined
      ? undefined
      : buildFhirResourceAccessPredicate('resource', resourceType, accessFilter)
    const accessClause = accessPredicate === undefined ? '' : `\n        AND (${accessPredicate.sql})`
    const rows = this.#database.driver.prepare(`
      SELECT resource.content_json
      FROM fhir_history AS resource
      WHERE resource.workspace_id = ?
        AND resource.epoch = ?
        AND resource.resource_type = ?
        AND resource.resource_id = ?
        AND resource.deleted = 0${accessClause}
      ORDER BY resource.version_id DESC
    `).all(
      context.workspaceId,
      context.epoch,
      resourceType,
      resourceId,
      ...(accessPredicate === undefined ? [] : accessPredicate.params),
    ) as Array<{
      content_json: string
    }>
    if (accessFilter !== undefined && rows.length === 0) {
      throw new FhirRepositoryError('NOT_FOUND', `${resourceType}/${resourceId} was not found`)
    }
    return rows.map(row =>
      sanitizeResourceForAccessFilter(parseStoredResource(row.content_json), accessFilter),
    )
  }

  listChangeFeed(
    context: RepositoryContext,
    resourceType: string,
    options: {
      readonly afterSequence?: number | undefined
      readonly fromSequence?: number | undefined
      readonly limit?: number | undefined
      readonly toSequence?: number | undefined
    } = {},
  ): FhirChangeFeedPage {
    const limit = options.limit ?? 100
    if (!Number.isInteger(limit) || limit < 1) {
      throw new FhirRepositoryError('INVALID', 'Change feed limit must be a positive integer')
    }
    const countRow = z.object({
      count: z.number().int().nonnegative(),
    }).strict().parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count
        FROM fhir_history
        WHERE workspace_id = ?
          AND epoch = ?
          AND resource_type = ?
          AND deleted = 0
      `).get(context.workspaceId, context.epoch, resourceType),
    )
    const latestSequence = countRow.count === 0 ? undefined : countRow.count
    if (latestSequence === undefined) {
      return { entries: [], hasMore: false, latestSequence: undefined }
    }

    const seqConditions: string[] = []
    const seqBindings: number[] = []
    if (options.afterSequence !== undefined) {
      seqConditions.push('sequence > ?')
      seqBindings.push(options.afterSequence)
    }
    if (options.fromSequence !== undefined) {
      seqConditions.push('sequence >= ?')
      seqBindings.push(options.fromSequence)
    }
    if (options.toSequence !== undefined) {
      seqConditions.push('sequence <= ?')
      seqBindings.push(options.toSequence)
    }
    const outerWhere = seqConditions.length === 0 ? '' : `WHERE ${seqConditions.join(' AND ')}`

    const rows = z.array(z.object({
      content_json: z.string(),
      last_updated: z.string(),
      resource_id: z.string(),
      sequence: z.number().int().positive(),
      version_id: z.number().int().positive(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        WITH numbered AS (
          SELECT
            ROW_NUMBER() OVER (ORDER BY rowid ASC) AS sequence,
            resource_id,
            version_id,
            last_updated,
            content_json
          FROM fhir_history
          WHERE workspace_id = ?
            AND epoch = ?
            AND resource_type = ?
            AND deleted = 0
        )
        SELECT sequence, resource_id, version_id, last_updated, content_json
        FROM numbered
        ${outerWhere}
        ORDER BY sequence ASC
        LIMIT ?
      `).all(context.workspaceId, context.epoch, resourceType, ...seqBindings, limit + 1),
    )
    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    return {
      entries: pageRows.map(row => ({
        sequence: row.sequence,
        resourceId: row.resource_id,
        versionId: row.version_id,
        lastUpdated: row.last_updated,
        resource: parseStoredResource(row.content_json),
      })),
      hasMore,
      latestSequence,
    }
  }

  searchAll(
    context: RepositoryContext,
    resourceType: string,
    parameters: URLSearchParams,
  ): FhirResource[] {
    const { conditions, bindings } = this.#buildSearchWhere(context, resourceType, parameters)
    const rows = this.#database.driver.prepare(`
      SELECT resource.content_json
      FROM fhir_resource AS resource
      WHERE ${conditions.join('\n AND ')}
      ORDER BY resource.last_updated DESC, resource.resource_id ASC
    `).all(...bindings) as Array<{ content_json: string }>
    return rows.map(row => parseStoredResource(row.content_json))
  }

  #buildSearchWhere(
    context: RepositoryContext,
    resourceType: string,
    parameters: URLSearchParams,
    options?: {
      readonly excludeUnsignedCompositions?: boolean
      readonly accessFilter?: FhirAccessFilter | undefined
    },
  ): { readonly bindings: Array<number | string>; readonly conditions: string[] } {
    const allowedControlParameters = new Set(['_count', '_cursor', '_total'])
    for (const parameter of parameters.keys()) {
      if (!allowedControlParameters.has(parameter) && !isSupportedSearchParameter(resourceType, parameter)) {
        throw new FhirRepositoryError('NOT_SUPPORTED', `Search parameter ${parameter} is not supported for ${resourceType}`)
      }
    }

    const conditions = [
      'resource.workspace_id = ?',
      'resource.epoch = ?',
      'resource.resource_type = ?',
      'resource.deleted = 0',
    ]
    const bindings: Array<number | string> = [context.workspaceId, context.epoch, resourceType]
    if (options?.excludeUnsignedCompositions === true && resourceType === 'Composition') {
      const placeholders = SIGNED_COMPOSITION_FHIR_STATUSES.map(() => '?').join(', ')
      conditions.push(`json_extract(resource.content_json, '$.status') IN (${placeholders})`)
      bindings.push(...SIGNED_COMPOSITION_FHIR_STATUSES)
    }

    for (const [parameter, value] of parameters.entries()) {
      if (allowedControlParameters.has(parameter)) continue
      const normalized = value.normalize('NFKC').toLocaleLowerCase()
      conditions.push(`EXISTS (
        SELECT 1
        FROM fhir_sp_string AS search_string
        WHERE search_string.workspace_id = resource.workspace_id
          AND search_string.epoch = resource.epoch
          AND search_string.resource_type = resource.resource_type
          AND search_string.resource_id = resource.resource_id
          AND search_string.param = ?
          AND search_string.normalized ${parameter === 'name' ? "LIKE ? ESCAPE '\\'" : '= ?'}
      )`)
      bindings.push(parameter)
      bindings.push(parameter === 'name'
        ? `${normalized.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
        : normalized)
    }
    if (options?.accessFilter !== undefined) {
      const accessPredicate = buildFhirResourceAccessPredicate('resource', resourceType, options.accessFilter)
      conditions.push(`(${accessPredicate.sql})`)
      bindings.push(...accessPredicate.params)
    }
    return { conditions, bindings }
  }

  explainSearchPlan(
    context: RepositoryContext,
    resourceType: string,
    parameters: URLSearchParams,
    options?: {
      readonly excludeUnsignedCompositions?: boolean
      readonly accessFilter?: FhirAccessFilter | undefined
    },
  ): string[] {
    const { conditions, bindings } = this.#buildSearchWhere(context, resourceType, parameters, options)
    const count = Number(parameters.get('_count') ?? '20')
    const rows = this.#database.driver.prepare(`
      EXPLAIN QUERY PLAN
      SELECT resource.content_json, resource.last_updated, resource.resource_id, resource.version_id
      FROM fhir_resource AS resource
      WHERE ${conditions.join('\n AND ')}
      ORDER BY resource.last_updated DESC, resource.resource_id ASC
      LIMIT ?
    `).all(...bindings, count + 1) as Array<{ detail: string }>
    return rows.map(row => row.detail)
  }

  search(
    context: RepositoryContext,
    resourceType: string,
    parameters: URLSearchParams,
    options?: {
      readonly excludeUnsignedCompositions?: boolean
      readonly accessFilter?: FhirAccessFilter | undefined
    },
  ): FhirSearchPage {
    const { conditions, bindings } = this.#buildSearchWhere(context, resourceType, parameters, options)

    const countValue = parameters.get('_count') ?? '20'
    if (!/^\d+$/.test(countValue)) {
      throw new FhirRepositoryError('INVALID', '_count must be an integer')
    }
    const count = Number(countValue)
    if (count < 1 || count > 100) {
      throw new FhirRepositoryError('INVALID', '_count must be between 1 and 100')
    }
    const totalMode = parameters.get('_total') ?? 'none'
    if (totalMode !== 'none' && totalMode !== 'accurate') {
      throw new FhirRepositoryError('INVALID', '_total must be none or accurate')
    }

    const normalizedQuery = [...parameters.entries()]
      .filter(([key]) => key !== '_cursor')
      .toSorted(([leftKey, leftValue], [rightKey, rightValue]) => (
        leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue)
      ))
    const excludeUnsignedCompositions = options?.excludeUnsignedCompositions === true && resourceType === 'Composition'
    const scopeKey = options?.accessFilter === undefined
      ? undefined
      : options.accessFilter.predicatePort.cursorScopeKey(options.accessFilter.actor)
    const queryHash = contentHash(JSON.stringify({
      excludeUnsignedCompositions,
      parameters: normalizedQuery,
      ...(scopeKey === undefined ? {} : { scopeKey }),
    }))
    const cursorValue = parameters.get('_cursor')
    const cursor = cursorValue === null
      ? undefined
      : this.#parseCursor(cursorValue, context, resourceType, queryHash)
    if (cursor !== undefined) {
      conditions.push('(resource.last_updated < ? OR (resource.last_updated = ? AND resource.resource_id > ?))')
      bindings.push(cursor.lastUpdated, cursor.lastUpdated, cursor.resourceId)
    }

    const where = conditions.join('\n AND ')
    const rows = this.#database.driver.prepare(`
      SELECT resource.content_json, resource.last_updated, resource.resource_id, resource.version_id
      FROM fhir_resource AS resource
      WHERE ${where}
      ORDER BY resource.last_updated DESC, resource.resource_id ASC
      LIMIT ?
    `).all(...bindings, count + 1) as StoredResourceRow[]
    const hasNextPage = rows.length > count
    const pageRows = hasNextPage ? rows.slice(0, count) : rows
    const result: FhirSearchPage = {
      resources: pageRows.map(row =>
        sanitizeResourceForAccessFilter(parseStoredResource(row.content_json), options?.accessFilter),
      ),
    }

    if (totalMode === 'accurate') {
      const totalConditions = conditions.filter(condition => !condition.startsWith('(resource.last_updated <'))
      const totalBindings = cursor === undefined ? bindings : bindings.slice(0, -3)
      const totalRow = this.#database.driver.prepare(`
        SELECT COUNT(*) AS count
        FROM fhir_resource AS resource
        WHERE ${totalConditions.join('\n AND ')}
      `).get(...totalBindings) as { count: number }
      result.total = totalRow.count
    }

    const lastRow = pageRows.at(-1)
    if (hasNextPage && lastRow !== undefined) {
      result.nextCursor = this.#createCursor({
        epoch: context.epoch,
        expiresAt: this.#now().getTime() + 5 * 60_000,
        lastUpdated: lastRow.last_updated,
        queryHash,
        resourceId: lastRow.resource_id,
        resourceType,
        workspaceId: context.workspaceId,
      })
    }
    return result
  }

  #currentRow(
    context: RepositoryContext,
    resourceType: string,
    resourceId: string,
    accessFilter?: FhirAccessFilter,
  ): StoredResourceRow | undefined {
    const sourceModuleSelect = this.#hasSourceModuleColumn() ? ', resource.source_module' : ''
    const accessPredicate = accessFilter === undefined
      ? undefined
      : buildFhirResourceAccessPredicate('resource', resourceType, accessFilter)
    const accessClause = accessPredicate === undefined ? '' : `\n        AND (${accessPredicate.sql})`
    return this.#database.driver.prepare(`
      SELECT resource.content_json, resource.deleted, resource.last_updated, resource.owner_kind, resource.resource_id, resource.version_id${sourceModuleSelect}
      FROM fhir_resource AS resource
      WHERE resource.workspace_id = ?
        AND resource.epoch = ?
        AND resource.resource_type = ?
        AND resource.resource_id = ?
        AND resource.deleted = 0${accessClause}
    `).get(
      context.workspaceId,
      context.epoch,
      resourceType,
      resourceId,
      ...(accessPredicate === undefined ? [] : accessPredicate.params),
    ) as StoredResourceRow | undefined
  }

  #existingRow(
    context: RepositoryContext,
    resourceType: string,
    resourceId: string,
  ): StoredResourceRow | undefined {
    const sourceModuleSelect = this.#hasSourceModuleColumn() ? ', source_module' : ''
    return this.#database.driver.prepare(`
      SELECT content_json, deleted, last_updated, owner_kind, resource_id, version_id${sourceModuleSelect}
      FROM fhir_resource
      WHERE workspace_id = ?
        AND epoch = ?
        AND resource_type = ?
        AND resource_id = ?
    `).get(context.workspaceId, context.epoch, resourceType, resourceId) as StoredResourceRow | undefined
  }

  #write(
    context: RepositoryContext,
    resource: FhirResource,
    versionId: number,
    ownerKind: FhirResourceOwnerKind,
    sourceModule: FhirSourceModule,
  ): FhirResource {
    const committed = fhirResourceSchema.parse({
      ...resource,
      meta: {
        ...resource.meta,
        lastUpdated: this.#now().toISOString(),
        versionId: String(versionId),
      },
    })
    const content = JSON.stringify(committed)
    const parameters = [
      context.workspaceId,
      context.epoch,
      committed.resourceType,
      committed.id,
      versionId,
      committed.meta?.lastUpdated,
      ownerKind,
      content,
      contentHash(content),
    ] as const
    const hasSourceModule = this.#hasSourceModuleColumn()

    const ownsTransaction = !this.#database.driver.inTransaction
    if (ownsTransaction) this.#database.driver.exec('BEGIN IMMEDIATE')
    try {
      this.#database.driver.prepare(`
        INSERT INTO fhir_history (
          workspace_id, epoch, resource_type, resource_id, version_id,
          last_updated, owner_kind, content_json, content_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(...parameters)
      if (hasSourceModule) {
        this.#database.driver.prepare(`
          INSERT INTO fhir_resource (
            workspace_id, epoch, resource_type, resource_id, version_id,
            last_updated, owner_kind, content_json, content_hash, source_module
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (workspace_id, epoch, resource_type, resource_id)
          DO UPDATE SET
            version_id = excluded.version_id,
            last_updated = excluded.last_updated,
            owner_kind = excluded.owner_kind,
            deleted = 0,
            content_json = excluded.content_json,
            content_hash = excluded.content_hash,
            source_module = excluded.source_module
        `).run(...parameters, sourceModule)
      } else {
        this.#database.driver.prepare(`
          INSERT INTO fhir_resource (
            workspace_id, epoch, resource_type, resource_id, version_id,
            last_updated, owner_kind, content_json, content_hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (workspace_id, epoch, resource_type, resource_id)
          DO UPDATE SET
            version_id = excluded.version_id,
            last_updated = excluded.last_updated,
            owner_kind = excluded.owner_kind,
            deleted = 0,
            content_json = excluded.content_json,
            content_hash = excluded.content_hash
        `).run(...parameters)
      }
      const sequences = writeSequences.get(this.#database.driver)
      sequences?.set(committed.resourceType, (sequences.get(committed.resourceType) ?? 0) + 1)
      this.#assertLocalReferences(context, committed)
      this.#replaceSearchIndexes(context, committed, versionId)
      if (ownsTransaction) this.#database.driver.exec('COMMIT')
      return committed
    } catch (error) {
      if (ownsTransaction && this.#database.driver.inTransaction) {
        this.#database.driver.exec('ROLLBACK')
      }
      throw error
    }
  }

  #assertLocalReferences(context: RepositoryContext, resource: FhirResource): void {
    for (const reference of new Set(localReferences(resource))) {
      const match = localReferencePattern.exec(reference)
      if (match === null) continue
      const [, targetType, targetId] = match
      if (
        targetType !== undefined
        && targetId !== undefined
        && this.#currentRow(context, targetType, targetId) === undefined
      ) {
        throw new FhirRepositoryError(
          'INVALID',
          `The FHIR reference target was not found in the active context: ${reference}`,
        )
      }
    }
  }

  #collectSearchIndexEntries(resource: FhirResource): Array<{
    exactValue: string
    normalized: string
    param: string
    resourceId: string
    resourceType: string
  }> {
    const entries: Array<{
      exactValue: string
      normalized: string
      param: string
      resourceId: string
      resourceType: string
    }> = []
    for (const capability of getResourceSearchParameters(resource.resourceType)) {
      if (capability.type !== 'reference') continue
      for (const path of capability.paths ?? []) {
        for (const value of valuesAtPath(resource, path.split('.'))) {
          const reference = typeof value === 'object' && value !== null
            ? (value as Record<string, unknown>).reference
            : undefined
          if (typeof reference !== 'string') continue
          const match = localReferencePattern.exec(reference)
          if (match === null) {
            throw new FhirRepositoryError('INVALID', 'An indexed FHIR reference must be a local relative reference')
          }
          const [, targetType, targetId] = match
          if (
            targetType === undefined
            || targetId === undefined
            || (capability.target !== undefined && !capability.target.includes(targetType))
          ) {
            throw new FhirRepositoryError('INVALID', 'An indexed FHIR reference has an unsupported target type')
          }
          entries.push({
            exactValue: reference,
            normalized: reference.normalize('NFKC').toLocaleLowerCase(),
            param: capability.name,
            resourceId: resource.id,
            resourceType: resource.resourceType,
          })
        }
      }
    }
    if (resource.resourceType !== 'Patient') return entries

    const names: unknown[] = Array.isArray(resource.name) ? resource.name : []
    for (const candidate of names) {
      if (typeof candidate !== 'object' || candidate === null) continue
      const name = candidate as Record<string, unknown>
      const values = [
        typeof name.text === 'string' ? name.text : undefined,
        typeof name.family === 'string' ? name.family : undefined,
        ...(Array.isArray(name.given)
          ? name.given.filter((value: unknown): value is string => typeof value === 'string')
          : []),
      ].filter((value): value is string => value !== undefined && value.length > 0)
      for (const value of values) {
        entries.push({
          exactValue: value,
          normalized: value.normalize('NFKC').toLocaleLowerCase(),
          param: 'name',
          resourceId: resource.id,
          resourceType: resource.resourceType,
        })
      }
    }
    const identifiers: unknown[] = Array.isArray(resource.identifier) ? resource.identifier : []
    for (const candidate of identifiers) {
      if (typeof candidate !== 'object' || candidate === null) continue
      const value = (candidate as Record<string, unknown>).value
      if (typeof value !== 'string' || value.length === 0) continue
      entries.push({
        exactValue: value,
        normalized: value.normalize('NFKC').toLocaleLowerCase(),
        param: 'identifier',
        resourceId: resource.id,
        resourceType: resource.resourceType,
      })
    }
    return entries
  }

  #replaceSearchIndexes(context: RepositoryContext, resource: FhirResource, versionId: number): void {
    // 首版没有旧索引。更新和删除后重建都会递增版本，仍需清理旧值。
    if (versionId > 1) {
      this.#database.driver.prepare(`
        DELETE FROM fhir_sp_string
        WHERE workspace_id = ? AND epoch = ? AND resource_type = ? AND resource_id = ?
      `).run(context.workspaceId, context.epoch, resource.resourceType, resource.id)
    }
    const entries = this.#collectSearchIndexEntries(resource)
    if (entries.length === 0) return
    const insert = this.#database.driver.prepare(`
      INSERT OR IGNORE INTO fhir_sp_string (
        workspace_id, epoch, resource_type, resource_id, param, normalized, exact_value
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    for (const entry of entries) {
      insert.run(
        context.workspaceId,
        context.epoch,
        entry.resourceType,
        entry.resourceId,
        entry.param,
        entry.normalized,
        entry.exactValue,
      )
    }
  }

  #createCursor(cursor: SearchCursor): string {
    if (this.#cursorSecret === undefined) {
      throw new FhirRepositoryError('INVALID', 'Search cursor secret is not configured')
    }
    const payload = Buffer.from(JSON.stringify(cursor)).toString('base64url')
    const signature = createHmac('sha256', this.#cursorSecret).update(payload).digest('base64url')
    return `${payload}.${signature}`
  }

  #parseCursor(
    value: string,
    context: RepositoryContext,
    resourceType: string,
    queryHash: string,
  ): SearchCursor {
    if (this.#cursorSecret === undefined) {
      throw new FhirRepositoryError('INVALID', 'Search cursor secret is not configured')
    }
    const [payload, signature, extra] = value.split('.')
    if (payload === undefined || signature === undefined || extra !== undefined) {
      throw new FhirRepositoryError('INVALID', 'Search cursor is malformed')
    }
    const expected = createHmac('sha256', this.#cursorSecret).update(payload).digest()
    const actual = Buffer.from(signature, 'base64url')
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new FhirRepositoryError('INVALID', 'Search cursor signature is invalid')
    }

    let cursor: SearchCursor
    try {
      cursor = searchCursorSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')))
    } catch {
      throw new FhirRepositoryError('INVALID', 'Search cursor payload is invalid')
    }
    if (
      cursor.workspaceId !== context.workspaceId
      || cursor.epoch !== context.epoch
      || cursor.resourceType !== resourceType
      || cursor.queryHash !== queryHash
      || cursor.expiresAt < this.#now().getTime()
    ) {
      throw new FhirRepositoryError('INVALID', 'Search cursor does not match the active context')
    }
    return cursor
  }
}
