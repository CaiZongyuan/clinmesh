import { createHash } from 'node:crypto'
import {
  patientPersonaRevisionContentSchema,
  shanghaiBusinessDate,
  syntheticCaseInstanceSchema,
  syntheticCaseRegistrationListSchema,
  syntheticCaseRegistrationSummarySchema,
  syntheticPatientIdentitySchema,
  syntheticPatientProfileSchema,
  syntheticSourceHistoryGroupListSchema,
  syntheticSourceHistoryListSchema,
  syntheticSourceResourceDetailSchema,
  type PatientPersonaRevisionContent,
  type SyntheticCaseInstance,
  type SyntheticCaseRegistrationList,
  type SyntheticCaseRegistrationSummary,
  type SyntheticPatientProfile,
  type SyntheticSourceHistoryGroupList,
  type SyntheticSourceHistoryList,
  type SyntheticSourceResourceDetail,
} from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import type { CompiledSyntheaIndexCase } from '../domain/golden-case-compiler.ts'

const resourceSchema = z.object({
  id: z.string().min(1),
  resourceType: z.string().min(1),
}).passthrough()

const bundleSchema = z.object({
  entry: z.array(z.object({
    fullUrl: z.string().min(1).optional(),
    resource: resourceSchema,
  }).passthrough()).min(1),
  resourceType: z.literal('Bundle'),
  type: z.literal('collection'),
}).passthrough()

const compiledCaseSchema = z.object({
  caseType: z.enum(['follow-up', 'new-problem', 'preventive']),
  hiddenResourceReferences: z.array(z.string().min(1)),
  indexEncounterReference: z.string().min(1),
  visibleHistory: z.array(z.object({
    clinicalDate: z.iso.datetime({ offset: true }),
    resourceType: z.string().min(1),
    sourceReference: z.string().min(1),
    title: z.string().min(1),
  }).strict()),
  visibleResourceReferences: z.array(z.string().min(1)),
}).strict()

const caseRowSchema = z.object({
  active_brief_revision: z.number().int().positive().nullable(),
  case_id: z.string().min(1),
  case_type: z.enum(['new-problem', 'follow-up', 'preventive']),
  created_at: z.iso.datetime({ offset: true }),
  profile_id: z.string().min(1),
  profile_revision: z.number().int().positive(),
  revision: z.number().int().positive(),
  source_hash: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(['brief-pending', 'brief-ready', 'started', 'completed', 'retired']),
  updated_at: z.iso.datetime({ offset: true }),
  visible_history_count: z.number().int().nonnegative(),
  workspace_id: z.string().min(1),
}).strict()

const countRowSchema = z.object({ count: z.number().int().nonnegative() }).strict()

const registrationCaseRowSchema = z.object({
  package_id: z.string().nullable(),
  active_brief_revision: z.number().int().positive(),
  case_id: z.string().min(1),
  case_type: z.enum(['new-problem', 'follow-up', 'preventive']),
  demographics_json: z.string(),
  identity_json: z.string(),
  profile_revision: z.number().int().positive(),
  revision: z.number().int().positive(),
}).strict()

const registrationCaseRevisionRowSchema = z.object({
  revision: z.number().int().positive(),
}).strict()

const registrationCaseColumns = `
  json_extract(profile.authoring_json, '$.packageId') AS package_id,
  synthetic_case.case_id, synthetic_case.revision,
  synthetic_case.case_type, synthetic_case.profile_revision,
  synthetic_case.active_brief_revision,
  profile_revision.identity_json, profile_revision.demographics_json
`

const registrationCaseSource = `
  FROM synthetic_case_instance AS synthetic_case
  JOIN synthetic_patient_profile AS profile
    ON profile.workspace_id = synthetic_case.workspace_id AND profile.profile_id = synthetic_case.profile_id
  JOIN synthetic_patient_profile_revision AS profile_revision
    ON profile_revision.workspace_id = synthetic_case.workspace_id
   AND profile_revision.profile_id = synthetic_case.profile_id
   AND profile_revision.revision = synthetic_case.profile_revision
  JOIN patient_persona_revision AS active_brief
    ON active_brief.workspace_id = synthetic_case.workspace_id
   AND active_brief.case_id = synthetic_case.case_id
   AND active_brief.revision = synthetic_case.active_brief_revision
  WHERE synthetic_case.workspace_id = ?
    AND synthetic_case.status = 'brief-ready'
    AND NOT EXISTS (SELECT 1 FROM coronary_handoff h WHERE h.workspace_id = synthetic_case.workspace_id
      AND h.case_id = synthetic_case.case_id AND h.stage = 'ended')
`

const historyRowSchema = z.object({
  clinical_date: z.iso.datetime({ offset: true }),
  resource_type: z.string().min(1),
  source_reference: z.string().min(1),
  title: z.string().min(1),
}).strict()

const visibleResourceRowSchema = z.object({
  resource_json: z.string().min(1),
  source_reference: z.string().min(1),
}).strict()

const truthRowSchema = z.object({
  hidden_resource_references_json: z.string().min(1),
  hidden_resources_json: z.string().min(1),
  index_encounter_reference: z.string().min(1),
  source_hash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

const hiddenResourceSchema = z.object({
  resource: z.json(),
  sourceReference: z.string().min(1),
}).strict()

const syntheticCaseTruthSchema = z.object({
  hiddenResourceReferences: z.array(z.string().min(1)),
  hiddenResources: z.array(hiddenResourceSchema),
  indexEncounterReference: z.string().min(1),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

const materializationBindingRowSchema = z.object({
  case_id: z.string().min(1),
  case_revision: z.number().int().positive(),
  profile_id: z.string().min(1),
  profile_revision: z.number().int().positive(),
}).strict()

const inpatientReplayRowSchema = z.object({
  brief_revision: z.number().int().positive(),
  case_id: z.string().min(1),
  case_revision: z.number().int().positive(),
  demographics_json: z.string().min(1),
  identity_json: z.string().min(1),
  profile_id: z.string().min(1),
  profile_revision: z.number().int().positive(),
}).strict()

export type SyntheticCaseTruth = z.infer<typeof syntheticCaseTruthSchema>
export type SyntheticCaseMaterializationBinding = z.infer<typeof materializationBindingRowSchema>
export type InpatientCaseReplayRow = z.infer<typeof inpatientReplayRowSchema>

export class SyntheticCaseRepositoryError extends Error {
  readonly code: 'CASE_ALREADY_EXISTS' | 'CASE_SOURCE_INVALID'

  constructor(
    code: 'CASE_ALREADY_EXISTS' | 'CASE_SOURCE_INVALID',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'SyntheticCaseRepositoryError'
    this.code = code
  }
}

const selectCase = `
  SELECT workspace_id, case_id, profile_id, profile_revision, revision,
    case_type, status, active_brief_revision, source_hash,
    visible_history_count, created_at, updated_at
  FROM synthetic_case_instance
`

function sourceReference(entry: z.infer<typeof bundleSchema>['entry'][number]): string {
  return entry.fullUrl ?? `${entry.resource.resourceType}/${entry.resource.id}`
}

function visibleHistoryItem(row: z.infer<typeof historyRowSchema>) {
  return {
    clinicalDate: row.clinical_date,
    resourceType: row.resource_type,
    sourceReference: row.source_reference,
    title: row.title,
  }
}

function registrationCaseSummary(
  row: z.infer<typeof registrationCaseRowSchema>,
): SyntheticCaseRegistrationSummary {
  const identity = syntheticPatientIdentitySchema.parse(JSON.parse(row.identity_json))
  const demographics = syntheticPatientProfileSchema.shape.demographics.parse(
    JSON.parse(row.demographics_json),
  )
  return syntheticCaseRegistrationSummarySchema.parse({
    activeBriefRevision: row.active_brief_revision,
    birthDate: demographics.birthDate,
    caseId: row.case_id,
    caseRevision: row.revision,
    caseType: row.case_type,
    gender: demographics.gender,
    mrn: identity.mrn,
    name: identity.displayName,
    profileRevision: row.profile_revision,
  })
}

function caseId(profile: SyntheticPatientProfile): string {
  const digest = createHash('sha256')
    .update(`${profile.workspaceId}:${profile.profileId}:${profile.revision}:${profile.source.hash}`)
    .digest('hex')
    .slice(0, 32)
  return `synthetic-case-${digest}`
}

export class SyntheticCaseRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  createFromProfile(input: {
    actorId: string
    compiled: CompiledSyntheaIndexCase
    profile: SyntheticPatientProfile
  }): SyntheticCaseInstance {
    const profile = syntheticPatientProfileSchema.parse(input.profile)
    const compiled = compiledCaseSchema.parse(input.compiled)
    const bundleResult = bundleSchema.safeParse(profile.source.raw)
    if (
      (profile.source.format !== 'fhir-r4-bundle' && profile.source.format !== 'fhir-r5-bundle')
      || !bundleResult.success
    ) {
      throw new SyntheticCaseRepositoryError(
        'CASE_SOURCE_INVALID',
        'A Synthetic Case requires an immutable FHIR R4/R5 source Bundle',
      )
    }
    const entryByReference = new Map(bundleResult.data.entry.map(entry => (
      [sourceReference(entry), entry] as const
    )))
    const visibleReferences = new Set(compiled.visibleResourceReferences)
    const hiddenReferences = new Set(compiled.hiddenResourceReferences)
    if (
      !hiddenReferences.has(compiled.indexEncounterReference)
      || [...visibleReferences].some(reference => hiddenReferences.has(reference))
      || [...visibleReferences, ...hiddenReferences].some(reference => !entryByReference.has(reference))
      || compiled.visibleHistory.some(item => !visibleReferences.has(item.sourceReference))
    ) {
      throw new SyntheticCaseRepositoryError(
        'CASE_SOURCE_INVALID',
        'The compiled Synthetic Case manifests do not match the source Bundle',
      )
    }
    const created = syntheticCaseInstanceSchema.parse({
      activeBriefRevision: null,
      caseId: caseId(profile),
      caseType: compiled.caseType,
      createdAt: profile.createdAt,
      profileId: profile.profileId,
      profileRevision: profile.revision,
      revision: 1,
      sourceHash: profile.source.hash,
      status: 'brief-pending',
      updatedAt: profile.updatedAt,
      visibleHistoryCount: compiled.visibleHistory.length,
      workspaceId: profile.workspaceId,
    })
    const persist = this.#database.driver.transaction(() => {
      this.#database.driver.prepare(`
        INSERT INTO synthetic_case_instance (
          workspace_id, case_id, profile_id, profile_revision, revision,
          case_type, status, active_brief_revision, source_hash,
          visible_history_count, created_by_actor_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
      `).run(
        created.workspaceId,
        created.caseId,
        created.profileId,
        created.profileRevision,
        created.revision,
        created.caseType,
        created.status,
        created.sourceHash,
        created.visibleHistoryCount,
        input.actorId,
        created.createdAt,
        created.updatedAt,
      )
      const insertVisibleResource = this.#database.driver.prepare(`
        INSERT INTO synthetic_case_visible_resource (
          workspace_id, case_id, source_reference, resource_type, resource_json
        ) VALUES (?, ?, ?, ?, ?)
      `)
      for (const reference of compiled.visibleResourceReferences) {
        const entry = entryByReference.get(reference)!
        insertVisibleResource.run(
          created.workspaceId,
          created.caseId,
          reference,
          entry.resource.resourceType,
          JSON.stringify(entry.resource),
        )
      }
      const insertHistory = this.#database.driver.prepare(`
        INSERT INTO synthetic_case_visible_history (
          workspace_id, case_id, sequence, source_reference,
          resource_type, clinical_date, title
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      compiled.visibleHistory.forEach((item, sequence) => {
        insertHistory.run(
          created.workspaceId,
          created.caseId,
          sequence,
          item.sourceReference,
          item.resourceType,
          item.clinicalDate,
          item.title,
        )
      })
      const hiddenResources = compiled.hiddenResourceReferences.map(reference => ({
        resource: entryByReference.get(reference)!.resource,
        sourceReference: reference,
      }))
      this.#database.driver.prepare(`
        INSERT INTO synthetic_case_truth (
          workspace_id, case_id, index_encounter_reference,
          hidden_resource_references_json, hidden_resources_json,
          source_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        created.workspaceId,
        created.caseId,
        compiled.indexEncounterReference,
        JSON.stringify(compiled.hiddenResourceReferences),
        JSON.stringify(hiddenResources),
        created.sourceHash,
        created.createdAt,
      )
    })
    try {
      persist()
    } catch (error) {
      const existing = this.getByProfileRevision(
        profile.workspaceId,
        profile.profileId,
        profile.revision,
      )
      if (existing !== undefined) {
        throw new SyntheticCaseRepositoryError(
          'CASE_ALREADY_EXISTS',
          'The Synthetic Patient Profile Revision already owns a Case',
          { cause: error },
        )
      }
      throw error
    }
    return created
  }

  get(workspaceId: string, caseIdValue: string): SyntheticCaseInstance | undefined {
    const row = this.#database.driver.prepare(`${selectCase}
      WHERE workspace_id = ? AND case_id = ? AND status != 'retired'
    `).get(workspaceId, caseIdValue)
    return row === undefined ? undefined : this.#mapCase(caseRowSchema.parse(row))
  }

  findSourceHash(workspaceId: string, caseIdValue: string): string | undefined {
    return z.object({ source_hash: z.string().min(1) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT source_hash
        FROM synthetic_case_instance
        WHERE workspace_id = ? AND case_id = ?
      `).get(workspaceId, caseIdValue),
    )?.source_hash
  }

  restoreRetired(workspaceId: string, caseIdValue: string, now: string): SyntheticCaseInstance {
    this.#database.driver.prepare(`
      UPDATE synthetic_case_instance
      SET status = CASE WHEN active_brief_revision IS NULL THEN 'brief-pending' ELSE 'brief-ready' END,
        revision = revision + 1, updated_at = ?
      WHERE workspace_id = ? AND case_id = ? AND status = 'retired'
    `).run(now, workspaceId, caseIdValue)
    const restored = this.get(workspaceId, caseIdValue)
    if (restored === undefined) throw new SyntheticCaseRepositoryError('CASE_SOURCE_INVALID', 'The archived Synthetic Case could not be restored')
    return restored
  }

  registrationCancelled(workspaceId: string, caseId: string) {
    return this.#database.driver.prepare(`
      SELECT 1 FROM coronary_handoff WHERE workspace_id=? AND case_id=? AND stage='ended'
    `).get(workspaceId, caseId) !== undefined
  }

  hasMaterialization(workspaceId: string, epoch: string, caseIdValue: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS present
      FROM synthetic_case_materialization
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      LIMIT 1
    `).get(workspaceId, epoch, caseIdValue) !== undefined
  }

  findMaterializationAccessTarget(
    workspaceId: string,
    epoch: string,
    caseIdValue: string,
  ): {
    readonly visitKind: 'outpatient' | 'inpatient'
    readonly patientId: string
    readonly outpatientCaseId: string | null
    readonly encounterId: string
  } | undefined {
    const row = z.object({
      visit_kind: z.enum(['outpatient', 'inpatient']),
      patient_id: z.string().min(1),
      outpatient_case_id: z.string().min(1).nullable(),
      encounter_id: z.string().min(1),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT visit_kind, patient_id, outpatient_case_id, encounter_id
        FROM synthetic_case_materialization
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        LIMIT 1
      `).get(workspaceId, epoch, caseIdValue),
    )
    if (row === undefined) return undefined
    return {
      visitKind: row.visit_kind,
      patientId: row.patient_id,
      outpatientCaseId: row.outpatient_case_id,
      encounterId: row.encounter_id,
    }
  }

  visitDate(workspaceId: string, epoch: string, scope: string) {
    return z.object({ visit_date: z.iso.date() }).optional().parse(this.#database.driver.prepare(`
      SELECT visit_date FROM coronary_visit_date WHERE workspace_id=? AND epoch=? AND selection_hash=?
    `).get(workspaceId, epoch, scope))?.visit_date
  }

  saveVisitDate(workspaceId: string, epoch: string, scope: string, caseId: string, date: string) {
    this.#database.driver.prepare(`
      INSERT INTO coronary_visit_date VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING
    `).run(workspaceId, epoch, scope, caseId, date)
  }

  registrationAuthoring(input: { workspaceId: string; epoch: string; registrationId: string }) {
    const row = this.#database.driver.prepare(`
      SELECT p.authoring_json, d.visit_date FROM synthetic_case_materialization m
      JOIN coronary_visit_date d ON d.workspace_id=m.workspace_id AND d.epoch=m.epoch AND d.case_id=m.case_id
      JOIN synthetic_patient_profile p ON p.workspace_id = m.workspace_id AND p.profile_id = m.profile_id
      WHERE m.workspace_id = ? AND m.epoch = ? AND m.registration_id = ? AND p.provider_id = 'clinmesh-authored'
    `).get(input.workspaceId, input.epoch, input.registrationId)
    if (!row) return undefined
    const { authoring_json, visit_date } = z.object({ authoring_json: z.string(), visit_date: z.iso.date() }).parse(row)
    return { visitDate: visit_date, ...z.object({ packageId: z.string(), packageVersion: z.string(), draftId: z.string() }).parse(JSON.parse(authoring_json)) }
  }

  findMaterializationForOutpatientCase(
    workspaceId: string,
    epoch: string,
    patientId: string,
    outpatientCaseId: string,
    revisitSourceCaseId?: string,
  ): SyntheticCaseMaterializationBinding | undefined {
    const direct = materializationBindingRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, case_revision, profile_id, profile_revision
        FROM synthetic_case_materialization
        WHERE workspace_id = ? AND epoch = ? AND outpatient_case_id = ?
        LIMIT 1
      `).get(workspaceId, epoch, outpatientCaseId),
    )
    if (direct !== undefined) return direct
    if (revisitSourceCaseId === undefined) return undefined
    return materializationBindingRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, case_revision, profile_id, profile_revision
        FROM synthetic_case_materialization
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ? AND case_id = ?
        LIMIT 1
      `).get(workspaceId, epoch, patientId, revisitSourceCaseId),
    )
  }

  findMaterializationForInpatientCase(
    workspaceId: string,
    epoch: string,
    patientId: string,
    sourceCaseId: string,
  ): SyntheticCaseMaterializationBinding | undefined {
    return materializationBindingRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, case_revision, profile_id, profile_revision
        FROM synthetic_case_materialization
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ? AND case_id = ?
        LIMIT 1
      `).get(workspaceId, epoch, patientId, sourceCaseId),
    )
  }

  listInpatientMaterializationsForReplay(
    workspaceId: string,
    epoch: string,
  ): InpatientCaseReplayRow[] {
    return z.array(inpatientReplayRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT m.case_id, m.case_revision, m.profile_id, m.profile_revision,
          m.brief_revision, p.identity_json, p.demographics_json
        FROM synthetic_case_materialization AS m
        JOIN synthetic_patient_profile_revision AS p
          ON p.workspace_id = m.workspace_id
         AND p.profile_id = m.profile_id
         AND p.revision = m.profile_revision
        WHERE m.workspace_id = ? AND m.epoch = ? AND m.visit_kind = 'inpatient'
        ORDER BY m.created_at, m.case_id
      `).all(workspaceId, epoch),
    )
  }

  insertInpatientMaterialization(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly caseId: string
    readonly caseRevision: number
    readonly profileId: string
    readonly profileRevision: number
    readonly briefRevision: number
    readonly patientId: string
    readonly encounterId: string
    readonly actorId: string
    readonly createdAt: string
  }): void {
    this.#database.driver.prepare(`
      INSERT INTO synthetic_case_materialization (
        visit_kind, workspace_id, epoch, case_id, case_revision, profile_id,
        profile_revision, brief_revision, patient_id, encounter_id,
        started_by_actor_id, created_at
      ) VALUES ('inpatient', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.workspaceId,
      input.epoch,
      input.caseId,
      input.caseRevision,
      input.profileId,
      input.profileRevision,
      input.briefRevision,
      input.patientId,
      input.encounterId,
      input.actorId,
      input.createdAt,
    )
  }

  markStarted(input: {
    readonly workspaceId: string
    readonly caseId: string
    readonly expectedCaseRevision: number
    readonly briefRevision: number
    readonly now: string
  }): boolean {
    const updated = this.#database.driver.prepare(`
      UPDATE synthetic_case_instance
      SET status = 'started', revision = revision + 1, updated_at = ?
      WHERE workspace_id = ? AND case_id = ? AND revision = ?
        AND status = 'brief-ready' AND active_brief_revision = ?
    `).run(
      input.now,
      input.workspaceId,
      input.caseId,
      input.expectedCaseRevision,
      input.briefRevision,
    )
    return updated.changes === 1
  }

  insertPatientMaterialization(
    context: { readonly workspaceId: string; readonly epoch: string },
    input: {
      readonly profileId: string
      readonly patientId: string
      readonly profileRevision: number
      readonly createdAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO synthetic_patient_materialization (
        workspace_id, epoch, profile_id, patient_id, profile_revision, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.profileId,
      input.patientId,
      input.profileRevision,
      input.createdAt,
    )
  }

  insertOutpatientCaseMaterialization(
    context: { readonly workspaceId: string; readonly epoch: string; readonly actorId: string },
    input: {
      readonly caseId: string
      readonly caseRevision: number
      readonly profileId: string
      readonly profileRevision: number
      readonly briefRevision: number
      readonly patientId: string
      readonly outpatientCaseId: string
      readonly registrationId: string
      readonly encounterId: string
      readonly queueTaskId: string
      readonly createdAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO synthetic_case_materialization (
        workspace_id, epoch, case_id, case_revision, profile_id,
        profile_revision, brief_revision, patient_id, outpatient_case_id,
        registration_id, encounter_id, queue_task_id, started_by_actor_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.caseRevision,
      input.profileId,
      input.profileRevision,
      input.briefRevision,
      input.patientId,
      input.outpatientCaseId,
      input.registrationId,
      input.encounterId,
      input.queueTaskId,
      context.actorId,
      input.createdAt,
    )
  }

  getByProfileRevision(
    workspaceId: string,
    profileId: string,
    profileRevision: number,
  ): SyntheticCaseInstance | undefined {
    const row = this.#database.driver.prepare(`${selectCase}
      WHERE workspace_id = ? AND profile_id = ? AND profile_revision = ?
    `).get(workspaceId, profileId, profileRevision)
    return row === undefined ? undefined : this.#mapCase(caseRowSchema.parse(row))
  }

  getByProfile(workspaceId: string, profileId: string): SyntheticCaseInstance | undefined {
    const row = this.#database.driver.prepare(`${selectCase}
      WHERE workspace_id = ? AND profile_id = ? AND status != 'retired'
      ORDER BY profile_revision DESC, case_id
      LIMIT 1
    `).get(workspaceId, profileId)
    return row === undefined ? undefined : this.#mapCase(caseRowSchema.parse(row))
  }

  getRegistrationCandidateRevision(
    workspaceId: string,
    caseIdValue: string,
  ): number | undefined {
    const row = this.#database.driver.prepare(`
      SELECT synthetic_case.revision
      ${registrationCaseSource}
        AND synthetic_case.case_id = ?
    `).get(workspaceId, caseIdValue)
    return row === undefined ? undefined : registrationCaseRevisionRowSchema.parse(row).revision
  }

  listForRegistration(input: {
    preferred?: { packageIds: string[]; visitTypeId: string } | undefined
    page: number
    pageSize: number
    search?: string
    workspaceId: string
  }): SyntheticCaseRegistrationList {
    const query = input.search ?? null
    const filterBindings = [input.workspaceId, query, query, query] as const
    const fromAndFilter = `
      ${registrationCaseSource}
        AND (
          ? IS NULL
          OR instr(lower(json_extract(profile_revision.identity_json, '$.displayName')), lower(?)) > 0
          OR instr(lower(json_extract(profile_revision.identity_json, '$.mrn')), lower(?)) > 0
        )
    `
    const total = countRowSchema.parse(this.#database.driver.prepare(`
      SELECT COUNT(*) AS count
      ${fromAndFilter}
    `).get(...filterBindings)).count
    const rows = z.array(registrationCaseRowSchema).parse(this.#database.driver.prepare(`
      SELECT ${registrationCaseColumns}
      ${fromAndFilter}
      ORDER BY (package_id IN (SELECT value FROM json_each(?))) DESC, synthetic_case.updated_at DESC, synthetic_case.case_id
      LIMIT ? OFFSET ?
    `).all(
      ...filterBindings,
      JSON.stringify(input.preferred?.packageIds ?? []),
      input.pageSize,
      (input.page - 1) * input.pageSize,
    ))
    return syntheticCaseRegistrationListSchema.parse({
      items: rows.map(row => row.package_id && input.preferred?.packageIds.includes(row.package_id)
        ? { ...registrationCaseSummary(row), suggestedVisitTypeId: input.preferred.visitTypeId }
        : registrationCaseSummary(row)),
      page: input.page,
      pageSize: input.pageSize,
      total,
    })
  }

  listVisibleHistory(input: {
    caseId: string
    page: number
    pageSize: number
    workspaceId: string
  }): SyntheticSourceHistoryList {
    const total = countRowSchema.parse(this.#database.driver.prepare(`
      SELECT COUNT(*) AS count
      FROM synthetic_case_visible_history
      WHERE workspace_id = ? AND case_id = ?
    `).get(input.workspaceId, input.caseId)).count
    const rows = z.array(historyRowSchema).parse(this.#database.driver.prepare(`
      SELECT source_reference, resource_type, clinical_date, title
      FROM synthetic_case_visible_history
      WHERE workspace_id = ? AND case_id = ?
      ORDER BY sequence
      LIMIT ? OFFSET ?
    `).all(
      input.workspaceId,
      input.caseId,
      input.pageSize,
      (input.page - 1) * input.pageSize,
    ))
    return syntheticSourceHistoryListSchema.parse({
      items: rows.map(visibleHistoryItem),
      page: input.page,
      pageSize: input.pageSize,
      total,
    })
  }

  listVisibleHistoryGroups(input: {
    caseId: string
    page: number
    pageSize: number
    workspaceId: string
  }): SyntheticSourceHistoryGroupList {
    const rows = z.array(historyRowSchema).parse(this.#database.driver.prepare(`
      SELECT source_reference, resource_type, clinical_date, title
      FROM synthetic_case_visible_history
      WHERE workspace_id = ? AND case_id = ?
      ORDER BY sequence
    `).all(
      input.workspaceId,
      input.caseId,
    ))
    const groups: SyntheticSourceHistoryGroupList['items'] = []
    rows.forEach((row) => {
      const businessDate = shanghaiBusinessDate(row.clinical_date)
      const current = groups.at(-1)
      if (current?.businessDate === businessDate) {
        current.items.push(visibleHistoryItem(row))
        return
      }
      groups.push({
        businessDate,
        items: [visibleHistoryItem(row)],
      })
    })
    const offset = (input.page - 1) * input.pageSize
    return syntheticSourceHistoryGroupListSchema.parse({
      items: groups.slice(offset, offset + input.pageSize),
      page: input.page,
      pageSize: input.pageSize,
      total: groups.length,
    })
  }

  listRecentVisibleHistory(input: {
    caseId: string
    limit: number
    workspaceId: string
  }): SyntheticSourceHistoryList['items'] {
    const rows = z.array(historyRowSchema).parse(this.#database.driver.prepare(`
      SELECT source_reference, resource_type, clinical_date, title
      FROM synthetic_case_visible_history
      WHERE workspace_id = ? AND case_id = ?
      ORDER BY sequence DESC
      LIMIT ?
    `).all(input.workspaceId, input.caseId, input.limit))
    return rows.toReversed().map(visibleHistoryItem)
  }

  listVisibleResourceJsons(workspaceId: string, caseIdValue: string): string[] {
    const rows = z.array(z.object({ resource_json: z.string() }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT resource_json
        FROM synthetic_case_visible_resource
        WHERE workspace_id = ? AND case_id = ?
      `).all(workspaceId, caseIdValue),
    )
    return rows.map(row => row.resource_json)
  }

  getVisibleResource(
    workspaceId: string,
    caseIdValue: string,
    sourceReferenceValue: string,
  ): SyntheticSourceResourceDetail | undefined {
    const row = this.#database.driver.prepare(`
      SELECT source_reference, resource_json
      FROM synthetic_case_visible_resource
      WHERE workspace_id = ? AND case_id = ? AND source_reference = ?
    `).get(workspaceId, caseIdValue, sourceReferenceValue)
    if (row === undefined) return undefined
    const parsed = visibleResourceRowSchema.parse(row)
    return syntheticSourceResourceDetailSchema.parse({
      caseId: caseIdValue,
      resource: JSON.parse(parsed.resource_json),
      sourceKind: 'synthea-r4-external',
      sourceReference: parsed.source_reference,
    })
  }

  getTruthForSimulator(workspaceId: string, caseIdValue: string): SyntheticCaseTruth | undefined {
    const row = this.#database.driver.prepare(`
      SELECT index_encounter_reference, hidden_resource_references_json,
        hidden_resources_json, source_hash
      FROM synthetic_case_truth
      WHERE workspace_id = ? AND case_id = ?
    `).get(workspaceId, caseIdValue)
    if (row === undefined) return undefined
    const parsed = truthRowSchema.parse(row)
    return syntheticCaseTruthSchema.parse({
      hiddenResourceReferences: JSON.parse(parsed.hidden_resource_references_json),
      hiddenResources: JSON.parse(parsed.hidden_resources_json),
      indexEncounterReference: parsed.index_encounter_reference,
      sourceHash: parsed.source_hash,
    })
  }

  getVisibleResourcesForSimulator(
    workspaceId: string,
    caseIdValue: string,
  ): Array<{ resource: z.infer<typeof resourceSchema>; sourceReference: string }> {
    const rows = z.array(z.object({
      resource_json: z.string().min(1),
      source_reference: z.string().min(1),
    }).strict()).parse(this.#database.driver.prepare(`
      SELECT source_reference, resource_json
      FROM synthetic_case_visible_resource
      WHERE workspace_id = ? AND case_id = ?
      ORDER BY source_reference
    `).all(workspaceId, caseIdValue))
    return rows.map(row => ({
      resource: resourceSchema.parse(JSON.parse(row.resource_json)),
      sourceReference: row.source_reference,
    }))
  }

  listVisibleHistoryWithResources(
    workspaceId: string,
    sourceCaseId: string,
  ): Array<{
    readonly clinical_date: string
    readonly resource_json: string
    readonly resource_type: string
    readonly sequence: number
    readonly source_reference: string
    readonly title: string
  }> {
    return z.array(z.object({
      clinical_date: z.string(),
      resource_json: z.string(),
      resource_type: z.string(),
      sequence: z.number().int(),
      source_reference: z.string(),
      title: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT vh.sequence, vh.source_reference, vh.resource_type, vh.clinical_date, vh.title, vr.resource_json
        FROM synthetic_case_visible_history AS vh
        JOIN synthetic_case_visible_resource AS vr
          ON vr.workspace_id = vh.workspace_id
         AND vr.case_id = vh.case_id
         AND vr.source_reference = vh.source_reference
        WHERE vh.workspace_id = ? AND vh.case_id = ?
        ORDER BY vh.sequence ASC
      `).all(workspaceId, sourceCaseId),
    )
  }

  findMaterializationIdsForPatient(
    context: { readonly workspaceId: string; readonly epoch: string },
    patientId: string,
    sourceEncounterId?: string,
  ): string[] {
    return z.array(z.object({ case_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT case_id FROM synthetic_case_materialization
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
        ${sourceEncounterId === undefined ? '' : 'AND encounter_id = ?'}
      `).all(
        context.workspaceId,
        context.epoch,
        patientId,
        ...(sourceEncounterId === undefined ? [] : [sourceEncounterId]),
      ),
    ).map(row => row.case_id)
  }

  readCasePersonaBinding(
    context: { readonly workspaceId: string; readonly epoch: string },
    sourceCaseId: string,
  ): {
    readonly content: PatientPersonaRevisionContent
    readonly revision: number
    readonly syntheticCaseId: string
  } | undefined {
    const row = z.object({
      content_json: z.string(),
      revision: z.number().int().positive(),
      synthetic_case_id: z.string().min(1),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT brief.revision, brief.content_json, materialization.case_id AS synthetic_case_id
        FROM synthetic_case_materialization AS materialization
        JOIN patient_persona_revision AS brief
          ON brief.workspace_id = materialization.workspace_id
         AND brief.case_id = materialization.case_id
         AND brief.revision = materialization.brief_revision
        WHERE materialization.workspace_id = ? AND materialization.epoch = ? AND materialization.case_id = ?
      `).get(context.workspaceId, context.epoch, sourceCaseId),
    )
    if (row === undefined) return undefined
    return {
      content: patientPersonaRevisionContentSchema.parse(JSON.parse(row.content_json) as unknown),
      revision: row.revision,
      syntheticCaseId: row.synthetic_case_id,
    }
  }

  resolveMaterializedCaseSource(
    context: { readonly workspaceId: string; readonly epoch: string },
    input: {
      readonly outpatientCaseId: string
      readonly encounterId: string
      readonly patientId: string
      readonly sourceCaseId?: string | undefined
    },
  ): { readonly case_id: string; readonly brief_revision: number } | undefined {
    return z.object({
      case_id: z.string(),
      brief_revision: z.number().int().positive(),
    }).optional().parse(
      input.sourceCaseId === undefined
        ? this.#database.driver.prepare(`
            SELECT m.case_id, m.brief_revision
            FROM synthetic_case_materialization AS m
            JOIN synthetic_patient_materialization AS patient
              ON patient.workspace_id = m.workspace_id
             AND patient.epoch = m.epoch
             AND patient.profile_id = m.profile_id
             AND patient.profile_revision = m.profile_revision
             AND patient.patient_id = m.patient_id
            JOIN synthetic_case_instance AS original
              ON original.workspace_id = m.workspace_id
             AND original.case_id = m.case_id
             AND original.profile_id = m.profile_id
             AND original.profile_revision = m.profile_revision
             AND original.status != 'retired'
            WHERE m.workspace_id = ? AND m.epoch = ? AND m.patient_id = ?
              AND m.outpatient_case_id = ? AND m.encounter_id = ?
          `).get(context.workspaceId, context.epoch, input.patientId, input.outpatientCaseId, input.encounterId)
        : this.#database.driver.prepare(`
            SELECT m.case_id, m.brief_revision
            FROM synthetic_case_materialization AS m
            JOIN synthetic_patient_materialization AS patient
              ON patient.workspace_id = m.workspace_id
             AND patient.epoch = m.epoch
             AND patient.profile_id = m.profile_id
             AND patient.profile_revision = m.profile_revision
             AND patient.patient_id = m.patient_id
            JOIN synthetic_case_instance AS original
              ON original.workspace_id = m.workspace_id
             AND original.case_id = m.case_id
             AND original.profile_id = m.profile_id
             AND original.profile_revision = m.profile_revision
             AND original.status != 'retired'
            WHERE m.workspace_id = ? AND m.epoch = ? AND m.patient_id = ? AND m.case_id = ?
          `).get(context.workspaceId, context.epoch, input.patientId, input.sourceCaseId),
    )
  }

  readUniquePatientCaseSource(
    context: { readonly workspaceId: string; readonly epoch: string },
    patientId: string,
  ): { readonly case_id: string; readonly brief_revision: number } | undefined {
    const sources = z.array(z.object({
      case_id: z.string(),
      brief_revision: z.number().int().positive(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT m.case_id, m.brief_revision
        FROM synthetic_case_materialization AS m
        JOIN synthetic_case_instance AS original
          ON original.workspace_id = m.workspace_id
         AND original.case_id = m.case_id
         AND original.profile_id = m.profile_id
         AND original.profile_revision = m.profile_revision
         AND original.status != 'retired'
        JOIN synthetic_patient_materialization AS patient
          ON patient.workspace_id = m.workspace_id
         AND patient.epoch = m.epoch
         AND patient.profile_id = m.profile_id
         AND patient.profile_revision = m.profile_revision
         AND patient.patient_id = m.patient_id
        WHERE m.workspace_id = ? AND m.epoch = ? AND m.patient_id = ?
        ORDER BY m.case_id
      `).all(context.workspaceId, context.epoch, patientId),
    )
    return sources.length === 1 ? sources[0] : undefined
  }

  hasVisibleHistoryEntry(workspaceId: string, sourceCaseId: string, entryId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM synthetic_case_visible_history
      WHERE workspace_id = ? AND case_id = ? AND source_reference = ?
    `).get(workspaceId, sourceCaseId, entryId) !== undefined
  }

  readVisibleHistoryDetail(
    workspaceId: string,
    sourceCaseId: string,
    entryId: string,
  ): {
    clinicalDate: string
    resourceType: string
    title: string
    resource: unknown
  } | undefined {
    const item = z.object({
      clinical_date: z.string(),
      resource_type: z.string(),
      title: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT clinical_date, resource_type, title
        FROM synthetic_case_visible_history
        WHERE workspace_id = ? AND case_id = ? AND source_reference = ?
      `).get(workspaceId, sourceCaseId, entryId),
    )
    if (item === undefined) return undefined
    const detail = this.getVisibleResource(workspaceId, sourceCaseId, entryId)
    if (detail === undefined) return undefined
    return {
      clinicalDate: item.clinical_date,
      resourceType: item.resource_type,
      title: item.title,
      resource: detail.resource,
    }
  }

  listVisibleHistoryDetails(
    workspaceId: string,
    sourceCaseId: string,
  ): Array<{
    clinicalDate: string
    resourceType: string
    title: string
    sourceReference: string
    resourceJson: string
  }> {
    return z.array(z.object({
      clinical_date: z.string(),
      resource_type: z.string(),
      title: z.string(),
      source_reference: z.string(),
      resource_json: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT history.clinical_date, history.resource_type, history.title,
          history.source_reference, resource.resource_json
        FROM synthetic_case_visible_history AS history
        LEFT JOIN synthetic_case_visible_resource AS resource
          ON resource.workspace_id = history.workspace_id
         AND resource.case_id = history.case_id
         AND resource.source_reference = history.source_reference
        WHERE history.workspace_id = ? AND history.case_id = ?
        ORDER BY history.sequence
      `).all(workspaceId, sourceCaseId),
    ).map(row => ({
      clinicalDate: row.clinical_date,
      resourceType: row.resource_type,
      title: row.title,
      sourceReference: row.source_reference,
      resourceJson: row.resource_json,
    }))
  }

  listSyntheticCaseMaterializationReplays(
    context: { readonly workspaceId: string; readonly epoch: string },
  ): Array<{
    readonly brief_content_json: string
    readonly brief_revision: number
    readonly case_id: string
    readonly case_revision: number
    readonly demographics_json: string
    readonly identity_json: string
    readonly outpatient_case_id: string
    readonly profile_id: string
    readonly profile_revision: number
    readonly registration_id: string
  }> {
    return z.array(z.object({
      brief_content_json: z.string().min(1),
      brief_revision: z.number().int().positive(),
      case_id: z.string().min(1),
      case_revision: z.number().int().positive(),
      demographics_json: z.string().min(1),
      identity_json: z.string().min(1),
      outpatient_case_id: z.string().min(1),
      profile_id: z.string().min(1),
      profile_revision: z.number().int().positive(),
      registration_id: z.string().min(1),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT
          materialization.case_id,
          materialization.case_revision,
          materialization.profile_id,
          materialization.profile_revision,
          materialization.brief_revision,
          materialization.outpatient_case_id,
          materialization.registration_id,
          brief.content_json AS brief_content_json,
          profile.identity_json,
          profile.demographics_json
        FROM synthetic_case_materialization AS materialization
        JOIN synthetic_patient_profile_revision AS profile
          ON profile.workspace_id = materialization.workspace_id
         AND profile.profile_id = materialization.profile_id
         AND profile.revision = materialization.profile_revision
        JOIN patient_persona_revision AS brief
          ON brief.workspace_id = materialization.workspace_id
         AND brief.case_id = materialization.case_id
         AND brief.revision = materialization.brief_revision
        WHERE materialization.workspace_id = ? AND materialization.epoch = ?
          AND materialization.outpatient_case_id IS NOT NULL
          AND materialization.registration_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM coronary_handoff AS handoff
            WHERE handoff.workspace_id = materialization.workspace_id
              AND handoff.epoch = materialization.epoch
              AND handoff.case_id = materialization.case_id
          )
        ORDER BY materialization.created_at, materialization.case_id
      `).all(context.workspaceId, context.epoch),
    )
  }

  findSyntheticCaseInstanceSummary(
    workspaceId: string,
    caseIdValue: string,
  ): {
    readonly active_brief_revision: number | null
    readonly profile_id: string
    readonly profile_revision: number
    readonly revision: number
    readonly status: 'brief-pending' | 'brief-ready' | 'started' | 'completed' | 'retired'
  } | undefined {
    return z.object({
      active_brief_revision: z.number().int().positive().nullable(),
      profile_id: z.string().min(1),
      profile_revision: z.number().int().positive(),
      revision: z.number().int().positive(),
      status: z.enum(['brief-pending', 'brief-ready', 'started', 'completed', 'retired']),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT profile_id, profile_revision, revision, status, active_brief_revision
        FROM synthetic_case_instance
        WHERE workspace_id = ? AND case_id = ?
      `).get(workspaceId, caseIdValue),
    )
  }

  hasSyntheticCaseMaterialization(workspaceId: string, caseIdValue: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 AS present FROM synthetic_case_materialization
      WHERE workspace_id = ? AND case_id = ?
      LIMIT 1
    `).get(workspaceId, caseIdValue) !== undefined
  }

  hasMaterializedSyntheticCaseInEpoch(
    context: { readonly workspaceId: string; readonly epoch: string },
    caseIdValue: string,
  ): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM synthetic_case_materialization
      WHERE workspace_id = ? AND epoch = ? AND (outpatient_case_id = ? OR encounter_id = ?)
      LIMIT 1
    `).get(context.workspaceId, context.epoch, caseIdValue, caseIdValue) !== undefined
  }

  #mapCase(row: z.infer<typeof caseRowSchema>): SyntheticCaseInstance {
    return syntheticCaseInstanceSchema.parse({
      activeBriefRevision: row.active_brief_revision,
      caseId: row.case_id,
      caseType: row.case_type,
      createdAt: row.created_at,
      profileId: row.profile_id,
      profileRevision: row.profile_revision,
      revision: row.revision,
      sourceHash: row.source_hash,
      status: row.status,
      updatedAt: row.updated_at,
      visibleHistoryCount: row.visible_history_count,
      workspaceId: row.workspace_id,
    })
  }
}
