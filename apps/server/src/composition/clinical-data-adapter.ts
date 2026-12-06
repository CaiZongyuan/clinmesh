import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../kernel/index.ts'
import type {
  ClinicalActionTraceRecord,
  ClinicalAgentApprovalRecord,
  ClinicalAgentProposalRecord,
  ClinicalAgentToolCallRecord,
  ClinicalAuditEventRecord,
  ClinicalConsultationTurnRecord,
  ClinicalDataReadPort,
  ClinicalFhirResourceRecord,
  ClinicalMediaStudyRefRecord,
  ClinicalModelUsageRecord,
  ClinicalPatientScopeRecord,
  ClinicalPiSessionEntryRecord,
  ClinicalPiSessionReadResult,
  ClinicalScopeOwnershipResult,
  ClinicalScopeRef,
} from '../modules/clinical-data/ports.ts'

const ALLOWED_PI_TEXT_BLOCK_TYPES = new Set([
  'text',
  'output_text',
  'input_text',
])

const PI_TOOL_CALL_BLOCK_TYPES = new Set([
  'toolcall',
  'tool_call',
  'tool-call',
  'tool_use',
  'tool-use',
])

const presentRowSchema = z.object({ present: z.number() })
const singleIdRowSchema = z.object({ id: z.string() })
const scenarioRunRowSchema = z.object({ scenario_run_id: z.string() })
const nullablePatientIdRowSchema = z.object({ patient_id: z.string().nullable() })

const outpatientScopeRowSchema = z.object({
  case_id: z.string(),
  encounter_id: z.string(),
  scenario_run_id: z.string(),
})

const inpatientScopeRowSchema = z.object({
  admission_id: z.string(),
  source_case_id: z.string().nullable(),
  referral_encounter_id: z.string().nullable(),
  source_scenario_run_id: z.string().nullable(),
})

const fhirRowSchema = z.object({
  resource_type: z.string(),
  resource_id: z.string(),
  version_id: z.number(),
  last_updated: z.string(),
  content_json: z.string(),
})

const consultationTurnRowSchema = z.object({
  turn_id: z.string(),
  case_id: z.string(),
  encounter_id: z.string().nullable(),
  patient_id: z.string().nullable(),
  sequence: z.number(),
  speaker: z.enum(['doctor', 'patient']),
  kind: z.enum(['text', 'report-card']),
  source: z.string(),
  message_text: z.string(),
  report_reference: z.string().nullable(),
  actor_id: z.string().nullable(),
  recorded_at: z.string(),
})

const imagingStudyRowSchema = z.object({
  study_id: z.string(),
  request_id: z.string(),
  case_id: z.string(),
  exam_code: z.string(),
  study_instance_uid: z.string(),
  asset_id: z.string(),
  asset_output_json: z.string(),
  performed_at: z.string(),
  encounter_id: z.string().nullable(),
  patient_id: z.string().nullable(),
})

const pathologyStudyRowSchema = z.object({
  study_id: z.string(),
  request_id: z.string(),
  case_id: z.string(),
  exam_code: z.string(),
  study_instance_uid: z.string(),
  asset_id: z.string(),
  asset_output_json: z.string(),
  received_at: z.string(),
  encounter_id: z.string().nullable(),
  patient_id: z.string().nullable(),
})

const actionTraceRowSchema = z.object({
  scenario_run_id: z.string(),
  trace_id: z.string(),
  sequence: z.number(),
  actor_id: z.string(),
  operation: z.string(),
  outcome: z.string(),
  effect_json: z.string(),
  virtual_timestamp: z.string(),
  request_id: z.string().nullable(),
})

const auditLogRowSchema = z.object({
  audit_id: z.string(),
  sequence: z.number(),
  real_timestamp: z.string(),
  actor_id: z.string(),
  practitioner_id: z.string().nullable(),
  practitioner_role_id: z.string().nullable(),
  role_code: z.string(),
  scenario_run_id: z.string(),
  operation: z.string(),
  outcome: z.string(),
  request_hash: z.string(),
})

const agentToolCallRowSchema = z.object({
  dsh_session_id: z.string(),
  call_id: z.string(),
  context_id: z.string(),
  scenario_run_id: z.string(),
  operation_id: z.string(),
  request_id: z.string().nullable(),
  audit_id: z.string().nullable(),
  trace_id: z.string().nullable(),
  proposal_id: z.string().nullable(),
  status: z.string(),
  result_json: z.string().nullable(),
  started_at: z.string(),
  completed_at: z.string().nullable(),
  actor_id: z.string().nullable(),
  role_code: z.string().nullable(),
})

const agentProposalRowSchema = z.object({
  proposal_id: z.string(),
  context_id: z.string(),
  dsh_session_id: z.string(),
  call_id: z.string(),
  operation_id: z.string(),
  plan_hash: z.string(),
  proposal_json: z.string(),
  status: z.string(),
  created_at: z.string(),
  actor_id: z.string().nullable(),
})

const agentApprovalRowSchema = z.object({
  decision_id: z.string(),
  proposal_id: z.string(),
  human_actor_id: z.string(),
  decision: z.enum(['approved', 'rejected']),
  command_request_id: z.string().nullable(),
  decided_at: z.string(),
  dsh_session_id: z.string().nullable(),
  call_id: z.string().nullable(),
})

const modelUsageRowSchema = z.object({
  attempt_id: z.string(),
  workspace_id: z.string(),
  epoch: z.string(),
  case_id: z.string().nullable(),
  feature: z.string(),
  provider: z.string(),
  requested_model: z.string(),
  actual_model: z.string().nullable(),
  status: z.string(),
  started_at: z.string(),
  record_json: z.string(),
})

const piDocRevisionRowSchema = z.object({
  owner_id: z.number(),
  content: z.string(),
})

const piEntryRowSchema = z.object({
  id: z.number(),
  conversation_id: z.number(),
  record: z.string(),
})

const pageContextScopeRowSchema = z.object({
  scope_key: z.string(),
  claim_json: z.string(),
})

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function escapeSqlLike(value: string): string {
  return value.replaceAll(/[\\%_]/g, ch => `\\${ch}`)
}

function safeParseJsonRecord(raw: string | null | undefined): Record<string, unknown> {
  if (raw === null || raw === undefined || raw.trim().length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function extractRefId(ref: unknown): string | undefined {
  const rec = asRecord(ref)
  const raw = asString(rec?.reference)
  if (raw === undefined) return undefined
  const slash = raw.lastIndexOf('/')
  return slash >= 0 ? raw.slice(slash + 1) : raw
}

function extractPatientIdFromFhir(
  resourceType: string,
  resourceId: string,
  content: Record<string, unknown>,
): string | undefined {
  if (resourceType === 'Patient') return resourceId
  return extractRefId(content.subject) ?? extractRefId(content.patient)
}

function extractEncounterIdFromFhir(
  resourceType: string,
  resourceId: string,
  content: Record<string, unknown>,
): string | undefined {
  if (resourceType === 'Encounter') return resourceId
  return extractRefId(content.encounter)
}

function computeMetadataSha256(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex')
}

function extractStudySha256(
  assetOutput: Record<string, unknown>,
  fallbackSeed: string,
): string {
  const candidate = asString(assetOutput.sha256)
    ?? asString(assetOutput.manifestSha256)
    ?? asString(assetOutput.contentSha256)
  if (candidate !== undefined && /^[a-f0-9]{64}$/i.test(candidate)) {
    return candidate.toLowerCase()
  }
  return computeMetadataSha256(fallbackSeed)
}

function extractStudyByteLength(
  assetOutput: Record<string, unknown>,
  rawJson: string,
): number {
  const n = asFiniteNumber(assetOutput.byteLength) ?? asFiniteNumber(assetOutput.sizeBytes)
  if (n !== undefined && Number.isInteger(n) && n >= 0) return n
  return Buffer.byteLength(rawJson, 'utf8')
}

export function inferImagingModality(examCode: string): string {
  const upper = examCode.trim().toUpperCase()
  if (/(?:^|[^A-Z0-9])CT(?:$|[^A-Z0-9])/.test(upper) || upper.startsWith('CT') || upper.endsWith('CT')) {
    return 'CT'
  }
  if (/(?:^|[^A-Z0-9])MRI?(?:$|[^A-Z0-9])/.test(upper) || upper.includes('MRI')) {
    return 'MR'
  }
  if (/(?:^|[^A-Z0-9])US(?:$|[^A-Z0-9])/.test(upper) || upper.includes('ULTRASOUND')) {
    return 'US'
  }
  if (/(?:^|[^A-Z0-9])XA(?:$|[^A-Z0-9])/.test(upper) || upper.includes('ANGIO')) {
    return 'XA'
  }
  if (/(?:^|[^A-Z0-9])DX(?:$|[^A-Z0-9])/.test(upper)) {
    return 'DX'
  }
  if (
    /(?:^|[^A-Z0-9])CR(?:$|[^A-Z0-9])/.test(upper)
    || upper.includes('XRAY')
    || upper.includes('X-RAY')
    || upper.includes('RADIOGRAPH')
  ) {
    return 'CR'
  }
  return 'CR'
}

interface ExtractedPiText {
  readonly text: string | undefined
  readonly cotBlocksStripped: number
}

/**
 * Strict allowlist extraction for pi-durable message content blocks.
 * Only untyped text blocks or explicit `text` / `output_text` / `input_text` blocks are retained.
 * All other non-tool-call blocks (thinking, reasoning, redacted_thinking, redacted-thinking,
 * thought, chain_of_thought, internal_monologue, scratchpad, etc.) are dropped and counted.
 */
function extractPiTextContent(content: unknown): ExtractedPiText {
  if (typeof content === 'string') {
    return { text: content.trim() || undefined, cotBlocksStripped: 0 }
  }
  if (!Array.isArray(content)) {
    return { text: undefined, cotBlocksStripped: 0 }
  }

  const parts: string[] = []
  let cotBlocksStripped = 0

  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim().length > 0) parts.push(block.trim())
      continue
    }
    const rec = asRecord(block)
    if (rec === undefined) continue
    const blockType = asString(rec.type)?.toLowerCase()

    if (blockType !== undefined && PI_TOOL_CALL_BLOCK_TYPES.has(blockType)) {
      continue
    }

    if (blockType !== undefined && !ALLOWED_PI_TEXT_BLOCK_TYPES.has(blockType)) {
      cotBlocksStripped += 1
      continue
    }

    if (
      blockType === undefined
      && (
        rec.thinking !== undefined
        || rec.reasoning !== undefined
        || rec.thought !== undefined
        || rec.chain_of_thought !== undefined
        || rec.internal_monologue !== undefined
        || rec.scratchpad !== undefined
      )
    ) {
      cotBlocksStripped += 1
      continue
    }

    const text = asString(rec.text) ?? asString(rec.content)
    if (text !== undefined) parts.push(text)
  }

  return {
    text: parts.length > 0 ? parts.join('\n') : undefined,
    cotBlocksStripped,
  }
}

function collectStringsFromEffect(effect: unknown, out: Set<string>): void {
  if (typeof effect === 'string') {
    const trimmed = effect.trim()
    if (trimmed.length > 0) out.add(trimmed)
    return
  }
  if (Array.isArray(effect)) {
    for (const item of effect) collectStringsFromEffect(item, out)
    return
  }
  if (isPlainObject(effect)) {
    for (const value of Object.values(effect)) {
      collectStringsFromEffect(value, out)
    }
  }
}

interface PiSessionMetaRecord {
  readonly ownerId: number
  readonly sessionId: string
  readonly actorId: string
  readonly roleCode?: string | undefined
  readonly encounterId?: string | undefined
  readonly patientId?: string | undefined
  readonly createdAt: string
}

/**
 * Strictly read-only composition adapter supplying clinical FHIR resources,
 * Consultation turns, read-only media metadata hash refs, Action Traces,
 * Audit Logs, Agent Tool Calls/Proposals/Approvals, Model Usage attempts, and
 * `pi-durable` session projections into the L3 `clinical-data` module.
 *
 * Hard isolation invariants:
 * - Zero SQL writes or DDL.
 * - Never accesses hidden-fact, synthetic truth, private media binding tables, or pixel files.
 */
export function createClinicalDataReadAdapter(options: {
  readonly database: ClinMeshDatabase
}): ClinicalDataReadPort {
  const { database } = options

  function tableExists(tableName: string): boolean {
    const row = presentRowSchema.optional().parse(
      database.driver
        .prepare("SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = ?")
        .get(tableName),
    )
    return row !== undefined
  }

  function listPiSessionMetas(scope: ClinicalScopeRef): readonly PiSessionMetaRecord[] {
    if (!tableExists('pi_documents') || !tableExists('pi_document_revisions')) {
      return []
    }
    const metaRows = z.array(piDocRevisionRowSchema).parse(
      database.driver
        .prepare(
          `SELECT d.owner_id, r.content
           FROM pi_documents AS d
           JOIN pi_document_revisions AS r
             ON r.document_id = d.id
           WHERE d.kind = 'clinmesh.session_meta'
             AND d.scope_kind = 'conversation'
             AND d.retired_at IS NULL
             AND r.seq = (
               SELECT MAX(r2.seq) FROM pi_document_revisions AS r2 WHERE r2.document_id = d.id
             )`,
        )
        .all(),
    )

    const metas: PiSessionMetaRecord[] = []
    for (const row of metaRows) {
      const content = safeParseJsonRecord(row.content)
      const value = asRecord(content.value) ?? content
      if (asString(value.workspaceId) !== scope.workspaceId) continue
      if (asString(value.epoch) !== scope.epoch) continue
      metas.push({
        ownerId: row.owner_id,
        sessionId: asString(value.sessionId) ?? String(row.owner_id),
        actorId: asString(value.actorId) ?? 'clinician',
        roleCode: asString(value.roleCode),
        encounterId: asString(value.encounterId),
        patientId: asString(value.patientId),
        createdAt: asString(value.createdAt) ?? new Date(0).toISOString(),
      })
    }
    return metas
  }

  function buildEncounterContextCondition(alias: string, encounterId: string): {
    readonly sql: string
    readonly params: readonly string[]
  } {
    const escaped = escapeSqlLike(encounterId)
    return {
      sql: `(${alias}.scope_key = ? OR ${alias}.scope_key LIKE ? ESCAPE '\\' OR ${alias}.scope_key LIKE ? ESCAPE '\\' OR json_extract(${alias}.claim_json, '$.encounterId') = ? OR json_extract(${alias}.claim_json, '$.admissionId') = ?)`,
      params: [encounterId, `%:${escaped}`, `%:${escaped}:%`, encounterId, encounterId],
    }
  }

  function resolveSessionDerivedScope(
    scope: ClinicalScopeRef,
    sessionId: string,
  ): {
    readonly encounterIds: readonly string[]
    readonly patientIds: readonly string[]
    readonly caseIds: readonly string[]
  } {
    const encounterIds = new Set<string>()
    const patientIds = new Set<string>()
    const caseIds = new Set<string>()

    for (const meta of listPiSessionMetas(scope)) {
      if (meta.sessionId !== sessionId) continue
      if (meta.encounterId !== undefined) encounterIds.add(meta.encounterId)
      if (meta.patientId !== undefined) patientIds.add(meta.patientId)
    }

    const ctxRows = z.array(pageContextScopeRowSchema).parse(
      database.driver
        .prepare(
          `SELECT scope_key, claim_json
           FROM agent_page_context
           WHERE workspace_id = ? AND epoch = ? AND dsh_session_id = ?`,
        )
        .all(scope.workspaceId, scope.epoch, sessionId),
    )

    for (const row of ctxRows) {
      const claim = safeParseJsonRecord(row.claim_json)
      const enc = asString(claim.encounterId) ?? asString(claim.admissionId)
      const pat = asString(claim.patientId)
      const cid = asString(claim.caseId)
      if (enc !== undefined) encounterIds.add(enc)
      if (pat !== undefined) patientIds.add(pat)
      if (cid !== undefined) caseIds.add(cid)

      const parts = row.scope_key.split(':').filter(part => part.length > 0)
      if (parts.length >= 2) {
        const candidate = parts[1]
        if (candidate !== undefined) encounterIds.add(candidate)
      }
    }

    for (const encId of encounterIds) {
      const ocRows = z.array(z.object({ case_id: z.string(), patient_id: z.string() })).parse(
        database.driver
          .prepare(
            `SELECT case_id, patient_id
             FROM outpatient_case
             WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?`,
          )
          .all(scope.workspaceId, scope.epoch, encId),
      )
      for (const row of ocRows) {
        caseIds.add(row.case_id)
        patientIds.add(row.patient_id)
      }

      const iaRows = z.array(z.object({ source_case_id: z.string().nullable(), patient_id: z.string() })).parse(
        database.driver
          .prepare(
            `SELECT source_case_id, patient_id
             FROM inpatient_admission
             WHERE workspace_id = ? AND epoch = ? AND admission_id = ?`,
          )
          .all(scope.workspaceId, scope.epoch, encId),
      )
      for (const row of iaRows) {
        if (row.source_case_id !== null) caseIds.add(row.source_case_id)
        patientIds.add(row.patient_id)
      }
    }

    return {
      encounterIds: [...encounterIds],
      patientIds: [...patientIds],
      caseIds: [...caseIds],
    }
  }

  function resolveCaseIdsForFilter(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
      readonly sessionId?: string | undefined
      readonly caseIds?: readonly string[] | undefined
    },
  ): readonly string[] {
    if (filter.caseIds !== undefined && filter.caseIds.length > 0) {
      return [...new Set(filter.caseIds)]
    }

    const found = new Set<string>()

    if (filter.encounterId !== undefined) {
      const ocClauses = ['workspace_id = ?', 'epoch = ?', 'encounter_id = ?']
      const ocParams: unknown[] = [scope.workspaceId, scope.epoch, filter.encounterId]
      if (filter.patientId !== undefined) {
        ocClauses.push('patient_id = ?')
        ocParams.push(filter.patientId)
      }
      if (filter.runId !== undefined) {
        ocClauses.push('scenario_run_id = ?')
        ocParams.push(filter.runId)
      }
      const ocRows = z.array(singleIdRowSchema).parse(
        database.driver
          .prepare(`SELECT case_id AS id FROM outpatient_case WHERE ${ocClauses.join(' AND ')}`)
          .all(...ocParams),
      )
      for (const row of ocRows) found.add(row.id)

      const iaClauses = ['a.workspace_id = ?', 'a.epoch = ?', 'a.admission_id = ?', 'a.source_case_id IS NOT NULL']
      const iaParams: unknown[] = [scope.workspaceId, scope.epoch, filter.encounterId]
      if (filter.patientId !== undefined) {
        iaClauses.push('a.patient_id = ?')
        iaParams.push(filter.patientId)
      }
      const iaRows = z.array(singleIdRowSchema).parse(
        database.driver
          .prepare(`SELECT a.source_case_id AS id FROM inpatient_admission AS a WHERE ${iaClauses.join(' AND ')}`)
          .all(...iaParams),
      )
      for (const row of iaRows) found.add(row.id)
    } else if (filter.patientId !== undefined) {
      const ocClauses = ['workspace_id = ?', 'epoch = ?', 'patient_id = ?']
      const ocParams: unknown[] = [scope.workspaceId, scope.epoch, filter.patientId]
      if (filter.runId !== undefined) {
        ocClauses.push('scenario_run_id = ?')
        ocParams.push(filter.runId)
      }
      const ocRows = z.array(singleIdRowSchema).parse(
        database.driver
          .prepare(`SELECT case_id AS id FROM outpatient_case WHERE ${ocClauses.join(' AND ')}`)
          .all(...ocParams),
      )
      for (const row of ocRows) found.add(row.id)

      const iaRows = z.array(singleIdRowSchema).parse(
        database.driver
          .prepare(
            `SELECT source_case_id AS id
             FROM inpatient_admission
             WHERE workspace_id = ? AND epoch = ? AND patient_id = ? AND source_case_id IS NOT NULL`,
          )
          .all(scope.workspaceId, scope.epoch, filter.patientId),
      )
      for (const row of iaRows) found.add(row.id)
    } else if (filter.sessionId !== undefined) {
      const derived = resolveSessionDerivedScope(scope, filter.sessionId)
      for (const cid of derived.caseIds) found.add(cid)
    } else if (filter.runId !== undefined) {
      const ocRows = z.array(singleIdRowSchema).parse(
        database.driver
          .prepare(
            `SELECT case_id AS id
             FROM outpatient_case
             WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?`,
          )
          .all(scope.workspaceId, scope.epoch, filter.runId),
      )
      for (const row of ocRows) found.add(row.id)
    }

    return [...found]
  }

  function verifyClinicalScopeOwnership(
    scope: ClinicalScopeRef,
    filter: {
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
    },
  ): ClinicalScopeOwnershipResult {
    let patientExists = false
    let encounterExists = false
    let encounterPatientId: string | undefined

    if (filter.patientId !== undefined) {
      const oc = presentRowSchema.optional().parse(
        database.driver
          .prepare(
            `SELECT 1 AS present
             FROM outpatient_case
             WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
             LIMIT 1`,
          )
          .get(scope.workspaceId, scope.epoch, filter.patientId),
      )
      const ia = oc === undefined
        ? presentRowSchema.optional().parse(
            database.driver
              .prepare(
                `SELECT 1 AS present
                 FROM inpatient_admission
                 WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
                 LIMIT 1`,
              )
              .get(scope.workspaceId, scope.epoch, filter.patientId),
          )
        : undefined
      const crc = oc === undefined && ia === undefined && tableExists('clinical_request_context')
        ? presentRowSchema.optional().parse(
            database.driver
              .prepare(
                `SELECT 1 AS present
                 FROM clinical_request_context
                 WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
                 LIMIT 1`,
              )
              .get(scope.workspaceId, scope.epoch, filter.patientId),
          )
        : undefined
      const fhirPatient = oc === undefined && ia === undefined && crc === undefined
        ? presentRowSchema.optional().parse(
            database.driver
              .prepare(
                `SELECT 1 AS present
                 FROM fhir_resource
                 WHERE workspace_id = ? AND epoch = ? AND deleted = 0
                   AND resource_type = 'Patient' AND resource_id = ?
                 LIMIT 1`,
              )
              .get(scope.workspaceId, scope.epoch, filter.patientId),
          )
        : undefined
      patientExists = oc !== undefined || ia !== undefined || crc !== undefined || fhirPatient !== undefined
    }

    if (filter.encounterId !== undefined) {
      const oc = nullablePatientIdRowSchema.optional().parse(
        database.driver
          .prepare(
            `SELECT patient_id
             FROM outpatient_case
             WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?
             LIMIT 1`,
          )
          .get(scope.workspaceId, scope.epoch, filter.encounterId),
      )
      if (oc !== undefined) {
        encounterExists = true
        encounterPatientId = oc.patient_id ?? undefined
      }

      if (!encounterExists) {
        const ia = nullablePatientIdRowSchema.optional().parse(
          database.driver
            .prepare(
              `SELECT patient_id
               FROM inpatient_admission
               WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
               LIMIT 1`,
            )
            .get(scope.workspaceId, scope.epoch, filter.encounterId),
        )
        if (ia !== undefined) {
          encounterExists = true
          encounterPatientId = ia.patient_id ?? undefined
        }
      }

      if (!encounterExists && tableExists('clinical_request_context')) {
        const crc = nullablePatientIdRowSchema.optional().parse(
          database.driver
            .prepare(
              `SELECT patient_id
               FROM clinical_request_context
               WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?
               LIMIT 1`,
            )
            .get(scope.workspaceId, scope.epoch, filter.encounterId),
        )
        if (crc !== undefined) {
          encounterExists = true
          encounterPatientId = crc.patient_id ?? undefined
        }
      }

      if (!encounterExists) {
        const fhirEnc = z.object({ content_json: z.string() }).optional().parse(
          database.driver
            .prepare(
              `SELECT content_json
               FROM fhir_resource
               WHERE workspace_id = ? AND epoch = ? AND deleted = 0
                 AND resource_type = 'Encounter' AND resource_id = ?
               LIMIT 1`,
            )
            .get(scope.workspaceId, scope.epoch, filter.encounterId),
        )
        if (fhirEnc !== undefined) {
          encounterExists = true
          const content = safeParseJsonRecord(fhirEnc.content_json)
          encounterPatientId = extractPatientIdFromFhir('Encounter', filter.encounterId, content)
        }
      }
    }

    return {
      patientExists,
      encounterExists,
      ...(encounterPatientId !== undefined ? { encounterPatientId } : {}),
    }
  }

  function resolvePatientScope(
    scope: ClinicalScopeRef,
    patientId: string,
    encounterId?: string,
  ): ClinicalPatientScopeRecord | undefined {
    const encounterIds = new Set<string>()
    const caseIds = new Set<string>()
    const scenarioRunIds = new Set<string>()
    const admissionIds = new Set<string>()

    const outpatientRows = z.array(outpatientScopeRowSchema).parse(
      database.driver
        .prepare(
          `SELECT case_id, encounter_id, scenario_run_id
           FROM outpatient_case
           WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
             ${encounterId !== undefined ? 'AND encounter_id = ?' : ''}`,
        )
        .all(
          ...(encounterId !== undefined
            ? [scope.workspaceId, scope.epoch, patientId, encounterId]
            : [scope.workspaceId, scope.epoch, patientId]),
        ),
    )

    for (const row of outpatientRows) {
      caseIds.add(row.case_id)
      encounterIds.add(row.encounter_id)
      scenarioRunIds.add(row.scenario_run_id)
    }

    const admissionClauses = ['a.workspace_id = ?', 'a.epoch = ?', 'a.patient_id = ?']
    const admissionParams: unknown[] = [scope.workspaceId, scope.epoch, patientId]
    if (encounterId !== undefined) {
      admissionClauses.push('(a.admission_id = ? OR r.encounter_id = ?)')
      admissionParams.push(encounterId, encounterId)
    }

    const admissionRows = z.array(inpatientScopeRowSchema).parse(
      database.driver
        .prepare(
          `SELECT
            a.admission_id,
            a.source_case_id,
            r.encounter_id AS referral_encounter_id,
            oc.scenario_run_id AS source_scenario_run_id
           FROM inpatient_admission AS a
           LEFT JOIN inpatient_referral AS r
             ON r.workspace_id = a.workspace_id
            AND r.epoch = a.epoch
            AND r.referral_id = a.referral_id
           LEFT JOIN outpatient_case AS oc
             ON oc.workspace_id = a.workspace_id
            AND oc.epoch = a.epoch
            AND oc.case_id = a.source_case_id
           WHERE ${admissionClauses.join(' AND ')}`,
        )
        .all(...admissionParams),
    )

    for (const row of admissionRows) {
      admissionIds.add(row.admission_id)
      if (encounterId === undefined || row.admission_id === encounterId) {
        encounterIds.add(row.admission_id)
      }
      if (row.referral_encounter_id !== null && (encounterId === undefined || row.referral_encounter_id === encounterId)) {
        encounterIds.add(row.referral_encounter_id)
      }
      if (row.source_case_id !== null) {
        caseIds.add(row.source_case_id)
      }
      if (row.source_scenario_run_id !== null) {
        scenarioRunIds.add(row.source_scenario_run_id)
      }
    }

    if (encounterId !== undefined && !encounterIds.has(encounterId)) {
      const fhirEnc = z.object({ content_json: z.string() }).optional().parse(
        database.driver
          .prepare(
            `SELECT content_json
             FROM fhir_resource
             WHERE workspace_id = ? AND epoch = ? AND deleted = 0
               AND resource_type = 'Encounter' AND resource_id = ?
             LIMIT 1`,
          )
          .get(scope.workspaceId, scope.epoch, encounterId),
      )
      if (fhirEnc !== undefined) {
        const content = safeParseJsonRecord(fhirEnc.content_json)
        if (extractPatientIdFromFhir('Encounter', encounterId, content) === patientId) {
          encounterIds.add(encounterId)
        }
      }
    }

    if (
      encounterIds.size === 0
      && caseIds.size === 0
      && scenarioRunIds.size === 0
      && admissionIds.size === 0
    ) {
      return undefined
    }

    return {
      patientId,
      encounterIds: [...encounterIds].toSorted(),
      caseIds: [...caseIds].toSorted(),
      scenarioRunIds: [...scenarioRunIds].toSorted(),
      admissionIds: [...admissionIds].toSorted(),
    }
  }

  function resolveRunIdForScope(
    scope: ClinicalScopeRef,
    filter: {
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
      readonly sessionId?: string | undefined
    },
  ): string | undefined {
    const hasExplicitFilter =
      filter.encounterId !== undefined
      || filter.patientId !== undefined
      || filter.sessionId !== undefined

    if (filter.encounterId !== undefined) {
      const oc = scenarioRunRowSchema.optional().parse(
        database.driver
          .prepare(
            `SELECT scenario_run_id
             FROM outpatient_case
             WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?
             LIMIT 1`,
          )
          .get(scope.workspaceId, scope.epoch, filter.encounterId),
      )
      if (oc !== undefined) return oc.scenario_run_id

      const ia = scenarioRunRowSchema.optional().parse(
        database.driver
          .prepare(
            `SELECT oc.scenario_run_id
             FROM inpatient_admission AS a
             JOIN outpatient_case AS oc
               ON oc.workspace_id = a.workspace_id
              AND oc.epoch = a.epoch
              AND oc.case_id = a.source_case_id
             WHERE a.workspace_id = ? AND a.epoch = ? AND a.admission_id = ?
             LIMIT 1`,
          )
          .get(scope.workspaceId, scope.epoch, filter.encounterId),
      )
      if (ia !== undefined) return ia.scenario_run_id

      const cond = buildEncounterContextCondition('c', filter.encounterId)
      const ctx = scenarioRunRowSchema.optional().parse(
        database.driver
          .prepare(
            `SELECT c.scenario_run_id
             FROM agent_page_context AS c
             WHERE c.workspace_id = ? AND c.epoch = ? AND ${cond.sql}
             ORDER BY c.issued_at DESC
             LIMIT 1`,
          )
          .get(scope.workspaceId, scope.epoch, ...cond.params),
      )
      if (ctx !== undefined) return ctx.scenario_run_id
    }

    if (filter.sessionId !== undefined) {
      const ctx = scenarioRunRowSchema.optional().parse(
        database.driver
          .prepare(
            `SELECT scenario_run_id
             FROM agent_page_context
             WHERE workspace_id = ? AND epoch = ? AND dsh_session_id = ?
             ORDER BY issued_at DESC
             LIMIT 1`,
          )
          .get(scope.workspaceId, scope.epoch, filter.sessionId),
      )
      if (ctx !== undefined) return ctx.scenario_run_id

      const call = scenarioRunRowSchema.optional().parse(
        database.driver
          .prepare(
            `SELECT scenario_run_id
             FROM agent_tool_call
             WHERE workspace_id = ? AND epoch = ? AND dsh_session_id = ?
             ORDER BY started_at DESC
             LIMIT 1`,
          )
          .get(scope.workspaceId, scope.epoch, filter.sessionId),
      )
      if (call !== undefined) return call.scenario_run_id

      const derived = resolveSessionDerivedScope(scope, filter.sessionId)
      for (const encId of derived.encounterIds) {
        const fromEnc = resolveRunIdForScope(scope, { encounterId: encId })
        if (fromEnc !== undefined) return fromEnc
      }
      for (const patId of derived.patientIds) {
        const fromPat = resolveRunIdForScope(scope, { patientId: patId })
        if (fromPat !== undefined) return fromPat
      }
    }

    if (filter.patientId !== undefined) {
      const oc = scenarioRunRowSchema.optional().parse(
        database.driver
          .prepare(
            `SELECT scenario_run_id
             FROM outpatient_case
             WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
             ORDER BY arrived_at DESC
             LIMIT 1`,
          )
          .get(scope.workspaceId, scope.epoch, filter.patientId),
      )
      if (oc !== undefined) return oc.scenario_run_id

      const ia = scenarioRunRowSchema.optional().parse(
        database.driver
          .prepare(
            `SELECT oc.scenario_run_id
             FROM inpatient_admission AS a
             JOIN outpatient_case AS oc
               ON oc.workspace_id = a.workspace_id
              AND oc.epoch = a.epoch
              AND oc.case_id = a.source_case_id
             WHERE a.workspace_id = ? AND a.epoch = ? AND a.patient_id = ?
             ORDER BY a.registered_at DESC
             LIMIT 1`,
          )
          .get(scope.workspaceId, scope.epoch, filter.patientId),
      )
      if (ia !== undefined) return ia.scenario_run_id

      const ctx = scenarioRunRowSchema.optional().parse(
        database.driver
          .prepare(
            `SELECT scenario_run_id
             FROM agent_page_context
             WHERE workspace_id = ? AND epoch = ?
               AND json_extract(claim_json, '$.patientId') = ?
             ORDER BY issued_at DESC
             LIMIT 1`,
          )
          .get(scope.workspaceId, scope.epoch, filter.patientId),
      )
      if (ctx !== undefined) return ctx.scenario_run_id
    }

    // Never fall back to an arbitrary workspace scenario_run when a specific scope filter was provided
    if (hasExplicitFilter) return undefined

    const latestRun = scenarioRunRowSchema.optional().parse(
      database.driver
        .prepare(
          `SELECT scenario_run_id
           FROM scenario_run
           WHERE workspace_id = ? AND epoch = ?
           ORDER BY started_at DESC
           LIMIT 1`,
        )
        .get(scope.workspaceId, scope.epoch),
    )
    return latestRun?.scenario_run_id
  }

  function buildAgentContextScopeFilter(
    scope: ClinicalScopeRef,
    contextAlias: string,
    sessionColumnSql: string,
    filter: {
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
    },
  ): { readonly clauses: readonly string[]; readonly params: readonly unknown[] } {
    const clauses: string[] = []
    const params: unknown[] = []

    const piMetas = (filter.encounterId !== undefined || filter.patientId !== undefined)
      ? listPiSessionMetas(scope)
      : []

    if (filter.encounterId !== undefined) {
      const encCond = buildEncounterContextCondition(contextAlias, filter.encounterId)
      const piSessionsForEnc = [...new Set(
        piMetas
          .filter(meta => meta.encounterId === filter.encounterId)
          .map(meta => meta.sessionId),
      )]
      if (piSessionsForEnc.length > 0) {
        const placeholders = piSessionsForEnc.map(() => '?').join(', ')
        clauses.push(`(${encCond.sql} OR ${sessionColumnSql} IN (${placeholders}))`)
        params.push(...encCond.params, ...piSessionsForEnc)
      } else {
        clauses.push(encCond.sql)
        params.push(...encCond.params)
      }
    }

    if (filter.patientId !== undefined) {
      const patientScope = resolvePatientScope(scope, filter.patientId, filter.encounterId)
      const escapedPat = escapeSqlLike(filter.patientId)
      const orParts: string[] = [
        `json_extract(${contextAlias}.claim_json, '$.patientId') = ?`,
        `${contextAlias}.scope_key = ?`,
        `${contextAlias}.scope_key LIKE ? ESCAPE '\\'`,
      ]
      const orParams: unknown[] = [filter.patientId, filter.patientId, `%:${escapedPat}`]

      if (patientScope !== undefined) {
        for (const encId of patientScope.encounterIds) {
          const encCond = buildEncounterContextCondition(contextAlias, encId)
          orParts.push(encCond.sql)
          orParams.push(...encCond.params)
        }
        for (const caseId of patientScope.caseIds) {
          orParts.push(`json_extract(${contextAlias}.claim_json, '$.caseId') = ?`)
          orParams.push(caseId)
        }
      }

      const piSessionsForPat = [...new Set(
        piMetas
          .filter(meta => meta.patientId === filter.patientId)
          .map(meta => meta.sessionId),
      )]
      if (piSessionsForPat.length > 0) {
        const placeholders = piSessionsForPat.map(() => '?').join(', ')
        orParts.push(`${sessionColumnSql} IN (${placeholders})`)
        orParams.push(...piSessionsForPat)
      }

      clauses.push(`(${orParts.join(' OR ')})`)
      params.push(...orParams)
    }

    return { clauses, params }
  }

  function readPatientFhirResources(
    scope: ClinicalScopeRef,
    patientId: string,
    encounterId?: string,
  ): readonly ClinicalFhirResourceRecord[] {
    const rows = z.array(fhirRowSchema).parse(
      database.driver
        .prepare(
          `SELECT resource_type, resource_id, version_id, last_updated, content_json
           FROM fhir_resource
           WHERE workspace_id = ? AND epoch = ? AND deleted = 0
           ORDER BY resource_type ASC, resource_id ASC`,
        )
        .all(scope.workspaceId, scope.epoch),
    )

    const patientScope = resolvePatientScope(scope, patientId, encounterId)
    const allowedEncounterIds = new Set<string>(patientScope?.encounterIds ?? [])
    if (encounterId !== undefined) allowedEncounterIds.add(encounterId)

    const matched: ClinicalFhirResourceRecord[] = []
    for (const row of rows) {
      const content = safeParseJsonRecord(row.content_json)
      const resPatientId = extractPatientIdFromFhir(row.resource_type, row.resource_id, content)
      const resEncounterId = extractEncounterIdFromFhir(row.resource_type, row.resource_id, content)

      const matchesPatient = resPatientId === patientId
        || (resPatientId === undefined && resEncounterId !== undefined && allowedEncounterIds.has(resEncounterId))
      if (!matchesPatient) continue

      if (
        encounterId !== undefined
        && row.resource_type !== 'Patient'
        && resEncounterId !== undefined
        && resEncounterId !== encounterId
      ) {
        continue
      }

      matched.push({
        resourceType: row.resource_type,
        resourceId: row.resource_id,
        versionId: row.version_id,
        lastUpdated: row.last_updated,
        content,
      })
    }

    return matched
  }

  function readEncounterScopedFhirRefs(
    scope: ClinicalScopeRef,
    filter: { readonly encounterId?: string | undefined; readonly patientId?: string | undefined },
  ): ReadonlySet<string> {
    const refs = new Set<string>()
    if (filter.encounterId !== undefined) {
      refs.add(filter.encounterId)
      refs.add(`Encounter/${filter.encounterId}`)
    }
    if (filter.patientId !== undefined) {
      refs.add(filter.patientId)
      refs.add(`Patient/${filter.patientId}`)
    }

    const rows = z.array(fhirRowSchema).parse(
      database.driver
        .prepare(
          `SELECT resource_type, resource_id, version_id, last_updated, content_json
           FROM fhir_resource
           WHERE workspace_id = ? AND epoch = ? AND deleted = 0`,
        )
        .all(scope.workspaceId, scope.epoch),
    )

    const patientScope = filter.patientId !== undefined
      ? resolvePatientScope(scope, filter.patientId, filter.encounterId)
      : undefined
    const allowedEncounters = new Set<string>(patientScope?.encounterIds ?? [])
    if (filter.encounterId !== undefined) allowedEncounters.add(filter.encounterId)

    for (const row of rows) {
      const content = safeParseJsonRecord(row.content_json)
      const resPatientId = extractPatientIdFromFhir(row.resource_type, row.resource_id, content)
      const resEncounterId = extractEncounterIdFromFhir(row.resource_type, row.resource_id, content)

      if (filter.encounterId !== undefined) {
        const matchesEnc = resEncounterId === filter.encounterId
        const matchesPat = filter.patientId === undefined
          || resPatientId === undefined
          || resPatientId === filter.patientId
        if (matchesEnc && matchesPat) {
          refs.add(`${row.resource_type}/${row.resource_id}`)
        }
      } else if (filter.patientId !== undefined) {
        const matchesPat = resPatientId === filter.patientId
          || (resPatientId === undefined && resEncounterId !== undefined && allowedEncounters.has(resEncounterId))
        if (matchesPat) {
          refs.add(`${row.resource_type}/${row.resource_id}`)
        }
      }
    }

    return refs
  }

  function readConsultationTurns(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
      readonly sessionId?: string | undefined
      readonly caseIds?: readonly string[] | undefined
    },
  ): readonly ClinicalConsultationTurnRecord[] {
    const hasAnyFilter =
      filter.runId !== undefined
      || filter.patientId !== undefined
      || filter.encounterId !== undefined
      || filter.sessionId !== undefined
      || filter.caseIds !== undefined

    if (!hasAnyFilter) return []
    if (filter.caseIds !== undefined && filter.caseIds.length === 0 && filter.encounterId === undefined && filter.patientId === undefined) {
      return []
    }

    const clauses = ['t.workspace_id = ?', 't.epoch = ?']
    const params: unknown[] = [scope.workspaceId, scope.epoch]

    if (filter.caseIds !== undefined && filter.caseIds.length > 0) {
      clauses.push(`t.case_id IN (${filter.caseIds.map(() => '?').join(', ')})`)
      params.push(...filter.caseIds)
    }

    if (filter.patientId !== undefined) {
      clauses.push('(c.patient_id = ? OR ia.patient_id = ?)')
      params.push(filter.patientId, filter.patientId)
    }

    if (filter.encounterId !== undefined) {
      clauses.push('(c.encounter_id = ? OR ia.admission_id = ?)')
      params.push(filter.encounterId, filter.encounterId)
    }

    if (filter.runId !== undefined) {
      clauses.push('c.scenario_run_id = ?')
      params.push(filter.runId)
    }

    if (
      filter.sessionId !== undefined
      && filter.encounterId === undefined
      && filter.patientId === undefined
      && (filter.caseIds === undefined || filter.caseIds.length === 0)
    ) {
      const derived = resolveSessionDerivedScope(scope, filter.sessionId)
      const orParts: string[] = []
      if (derived.caseIds.length > 0) {
        orParts.push(`t.case_id IN (${derived.caseIds.map(() => '?').join(', ')})`)
        params.push(...derived.caseIds)
      }
      if (derived.encounterIds.length > 0) {
        const ph = derived.encounterIds.map(() => '?').join(', ')
        orParts.push(`c.encounter_id IN (${ph}) OR ia.admission_id IN (${ph})`)
        params.push(...derived.encounterIds, ...derived.encounterIds)
      }
      if (orParts.length === 0) {
        return []
      }
      clauses.push(`(${orParts.join(' OR ')})`)
    }

    const rows = z.array(consultationTurnRowSchema).parse(
      database.driver
        .prepare(
          `SELECT DISTINCT
            t.turn_id, t.case_id,
            COALESCE(c.encounter_id, ia.admission_id) AS encounter_id,
            COALESCE(c.patient_id, ia.patient_id) AS patient_id,
            t.sequence, t.speaker, t.kind, t.source, t.message_text,
            t.report_reference, t.actor_id, t.recorded_at
           FROM consultation_turn AS t
           LEFT JOIN outpatient_case AS c
             ON c.workspace_id = t.workspace_id
            AND c.epoch = t.epoch
            AND c.case_id = t.case_id
           LEFT JOIN inpatient_admission AS ia
             ON ia.workspace_id = t.workspace_id
            AND ia.epoch = t.epoch
            AND ia.source_case_id = t.case_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY t.recorded_at ASC, t.case_id ASC, t.sequence ASC`,
        )
        .all(...params),
    )

    return rows.map(row => ({
      turnId: row.turn_id,
      caseId: row.case_id,
      ...(row.encounter_id !== null ? { encounterId: row.encounter_id } : {}),
      ...(row.patient_id !== null ? { patientId: row.patient_id } : {}),
      sequence: row.sequence,
      speaker: row.speaker,
      kind: row.kind,
      source: row.source,
      messageText: row.message_text,
      ...(row.report_reference !== null ? { reportReference: row.report_reference } : {}),
      ...(row.actor_id !== null ? { actorId: row.actor_id } : {}),
      recordedAt: row.recorded_at,
    }))
  }

  function readMediaStudyRefs(
    scope: ClinicalScopeRef,
    filter: {
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
      readonly caseIds?: readonly string[] | undefined
    },
  ): readonly ClinicalMediaStudyRefRecord[] {
    if (
      filter.patientId === undefined
      && filter.encounterId === undefined
      && (filter.caseIds === undefined || filter.caseIds.length === 0)
    ) {
      return []
    }

    const refs: ClinicalMediaStudyRefRecord[] = []

    const buildScopeClause = (alias: string): { clause: string; params: unknown[] } => {
      const clauses = [`${alias}.workspace_id = ?`, `${alias}.epoch = ?`]
      const params: unknown[] = [scope.workspaceId, scope.epoch]
      if (filter.caseIds !== undefined && filter.caseIds.length > 0) {
        clauses.push(`${alias}.case_id IN (${filter.caseIds.map(() => '?').join(', ')})`)
        params.push(...filter.caseIds)
      }
      if (filter.patientId !== undefined) {
        clauses.push('(oc.patient_id = ? OR ia.patient_id = ?)')
        params.push(filter.patientId, filter.patientId)
      }
      if (filter.encounterId !== undefined) {
        clauses.push('(oc.encounter_id = ? OR ia.admission_id = ?)')
        params.push(filter.encounterId, filter.encounterId)
      }
      return { clause: clauses.join(' AND '), params }
    }

    const imagingScope = buildScopeClause('s')
    const imagingRows = z.array(imagingStudyRowSchema).parse(
      database.driver
        .prepare(
          `SELECT DISTINCT
            s.study_id, s.request_id, s.case_id, s.exam_code,
            s.study_instance_uid, s.asset_id, s.asset_output_json, s.performed_at,
            COALESCE(oc.encounter_id, ia.admission_id) AS encounter_id,
            COALESCE(oc.patient_id, ia.patient_id) AS patient_id
           FROM imaging_study AS s
           LEFT JOIN outpatient_case AS oc
             ON oc.workspace_id = s.workspace_id
            AND oc.epoch = s.epoch
            AND oc.case_id = s.case_id
           LEFT JOIN inpatient_admission AS ia
             ON ia.workspace_id = s.workspace_id
            AND ia.epoch = s.epoch
            AND ia.source_case_id = s.case_id
           WHERE ${imagingScope.clause}
           ORDER BY s.performed_at ASC, s.study_id ASC`,
        )
        .all(...imagingScope.params),
    )

    for (const row of imagingRows) {
      const assetOutput = safeParseJsonRecord(row.asset_output_json)
      refs.push({
        mediaId: `imaging:${row.study_id}`,
        studyId: row.study_id,
        requestId: row.request_id,
        caseId: row.case_id,
        ...(row.encounter_id !== null ? { encounterId: row.encounter_id } : {}),
        ...(row.patient_id !== null ? { patientId: row.patient_id } : {}),
        modality: inferImagingModality(row.exam_code),
        examCode: row.exam_code,
        sha256: extractStudySha256(assetOutput, `${row.study_instance_uid}:${row.asset_id}`),
        byteLength: extractStudyByteLength(assetOutput, row.asset_output_json),
        performedAt: row.performed_at,
      })
    }

    const pathologyScope = buildScopeClause('p')
    const pathologyRows = z.array(pathologyStudyRowSchema).parse(
      database.driver
        .prepare(
          `SELECT DISTINCT
            p.study_id, p.request_id, p.case_id, p.exam_code,
            p.study_instance_uid, p.asset_id, p.asset_output_json, p.received_at,
            COALESCE(oc.encounter_id, ia.admission_id) AS encounter_id,
            COALESCE(oc.patient_id, ia.patient_id) AS patient_id
           FROM pathology_study AS p
           LEFT JOIN outpatient_case AS oc
             ON oc.workspace_id = p.workspace_id
            AND oc.epoch = p.epoch
            AND oc.case_id = p.case_id
           LEFT JOIN inpatient_admission AS ia
             ON ia.workspace_id = p.workspace_id
            AND ia.epoch = p.epoch
            AND ia.source_case_id = p.case_id
           WHERE ${pathologyScope.clause}
           ORDER BY p.received_at ASC, p.study_id ASC`,
        )
        .all(...pathologyScope.params),
    )

    for (const row of pathologyRows) {
      const assetOutput = safeParseJsonRecord(row.asset_output_json)
      refs.push({
        mediaId: `pathology:${row.study_id}`,
        studyId: row.study_id,
        requestId: row.request_id,
        caseId: row.case_id,
        ...(row.encounter_id !== null ? { encounterId: row.encounter_id } : {}),
        ...(row.patient_id !== null ? { patientId: row.patient_id } : {}),
        modality: 'WSI',
        examCode: row.exam_code,
        sha256: extractStudySha256(assetOutput, `${row.study_instance_uid}:${row.asset_id}`),
        byteLength: extractStudyByteLength(assetOutput, row.asset_output_json),
        performedAt: row.received_at,
      })
    }

    return refs
  }

  function readActionTraces(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
      readonly sessionId?: string | undefined
    },
  ): readonly ClinicalActionTraceRecord[] {
    if (
      filter.runId === undefined
      && filter.encounterId === undefined
      && filter.patientId === undefined
      && filter.sessionId === undefined
    ) {
      return []
    }

    const clauses = ['at.workspace_id = ?', 'at.epoch = ?']
    const params: unknown[] = [scope.workspaceId, scope.epoch]
    if (filter.runId !== undefined) {
      clauses.push('at.scenario_run_id = ?')
      params.push(filter.runId)
    }

    if (filter.sessionId !== undefined) {
      clauses.push(
        `(
          EXISTS (
            SELECT 1 FROM agent_tool_call AS atc
            WHERE atc.workspace_id = at.workspace_id
              AND atc.epoch = at.epoch
              AND atc.dsh_session_id = ?
              AND (
                (atc.scenario_run_id = at.scenario_run_id AND atc.trace_id = at.trace_id)
                OR (atc.request_id IS NOT NULL AND atc.request_id = at.request_id)
              )
          )
          OR EXISTS (
            SELECT 1 FROM agent_review_decision AS ard
            JOIN agent_proposal AS ap
              ON ap.workspace_id = ard.workspace_id
             AND ap.epoch = ard.epoch
             AND ap.proposal_id = ard.proposal_id
            WHERE ard.workspace_id = at.workspace_id
              AND ard.epoch = at.epoch
              AND ap.dsh_session_id = ?
              AND ard.command_request_id IS NOT NULL
              AND ard.command_request_id = at.request_id
          )
        )`,
      )
      params.push(filter.sessionId, filter.sessionId)
    }

    const needsEntityScope = filter.encounterId !== undefined || filter.patientId !== undefined
    let scopedRefs: ReadonlySet<string> | undefined
    let scopedToolCallTraceIds: ReadonlySet<string> | undefined
    let scopedRequestIds: ReadonlySet<string> | undefined

    if (needsEntityScope) {
      const ctxScope = buildAgentContextScopeFilter(scope, 'c', 'atc.dsh_session_id', {
        encounterId: filter.encounterId,
        patientId: filter.patientId,
      })
      const propCtxScope = buildAgentContextScopeFilter(scope, 'c', 'ap.dsh_session_id', {
        encounterId: filter.encounterId,
        patientId: filter.patientId,
      })
      scopedRefs = readEncounterScopedFhirRefs(scope, {
        encounterId: filter.encounterId,
        patientId: filter.patientId,
      })
      const scopedCases = resolveCaseIdsForFilter(scope, filter)
      const allRefNeedles = new Set<string>(scopedRefs)
      for (const cid of scopedCases) allRefNeedles.add(cid)

      const orParts: string[] = [
        `EXISTS (
          SELECT 1 FROM agent_tool_call AS atc
          JOIN agent_page_context AS c
            ON c.workspace_id = atc.workspace_id
           AND c.epoch = atc.epoch
           AND c.context_id = atc.context_id
          WHERE atc.workspace_id = at.workspace_id
            AND atc.epoch = at.epoch
            AND (
              (atc.scenario_run_id = at.scenario_run_id AND atc.trace_id = at.trace_id)
              OR (atc.request_id IS NOT NULL AND atc.request_id = at.request_id)
            )
            AND ${ctxScope.clauses.join(' AND ')}
        )`,
        `EXISTS (
          SELECT 1 FROM agent_review_decision AS ard
          JOIN agent_proposal AS ap
            ON ap.workspace_id = ard.workspace_id
           AND ap.epoch = ard.epoch
           AND ap.proposal_id = ard.proposal_id
          JOIN agent_page_context AS c
            ON c.workspace_id = ap.workspace_id
           AND c.epoch = ap.epoch
           AND c.context_id = ap.context_id
          WHERE ard.workspace_id = at.workspace_id
            AND ard.epoch = at.epoch
            AND ard.command_request_id IS NOT NULL
            AND ard.command_request_id = at.request_id
            AND ${propCtxScope.clauses.join(' AND ')}
        )`,
      ]
      params.push(...ctxScope.params, ...propCtxScope.params)

      for (const needle of allRefNeedles) {
        orParts.push('INSTR(at.effect_json, ?) > 0')
        params.push(needle)
      }

      clauses.push(`(${orParts.join(' OR ')})`)

      // Collect exact scoped tool-call trace/request links to verify exact match (avoiding substring collisions like enc-1 vs enc-10)
      const matchedCalls = readAgentToolCalls(scope, filter)
      const matchedApprovals = readAgentApprovals(scope, filter)
      scopedToolCallTraceIds = new Set(
        matchedCalls
          .map(call => call.traceId)
          .filter((id): id is string => id !== undefined),
      )
      scopedRequestIds = new Set([
        ...matchedCalls.map(call => call.requestId).filter((id): id is string => id !== undefined),
        ...matchedApprovals.map(app => app.commandRequestId).filter((id): id is string => id !== undefined),
      ])
    }

    const rows = z.array(actionTraceRowSchema).parse(
      database.driver
        .prepare(
          `SELECT
            at.scenario_run_id, at.trace_id, at.sequence, at.actor_id,
            at.operation, at.outcome, at.effect_json, at.virtual_timestamp, at.request_id
           FROM action_trace AS at
           WHERE ${clauses.join(' AND ')}
           ORDER BY at.virtual_timestamp ASC, at.sequence ASC, at.trace_id ASC`,
        )
        .all(...params),
    )

    const results: ClinicalActionTraceRecord[] = []
    for (const row of rows) {
      const effect = safeParseJsonRecord(row.effect_json)
      if (needsEntityScope) {
        const linkedByAgent =
          (scopedToolCallTraceIds?.has(row.trace_id) ?? false)
          || (row.request_id !== null && (scopedRequestIds?.has(row.request_id) ?? false))
        if (!linkedByAgent) {
          const effectStrings = new Set<string>()
          collectStringsFromEffect(effect, effectStrings)
          const matchesExactRef = [...effectStrings].some(val => scopedRefs?.has(val) ?? false)
          if (!matchesExactRef) continue
        }
      }
      results.push({
        scenarioRunId: row.scenario_run_id,
        traceId: row.trace_id,
        sequence: row.sequence,
        actorId: row.actor_id,
        operation: row.operation,
        outcome: row.outcome,
        effect,
        virtualTimestamp: row.virtual_timestamp,
        ...(row.request_id !== null ? { requestId: row.request_id } : {}),
      })
    }

    return results
  }

  function readAuditEvents(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly scenarioRunIds?: readonly string[] | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
      readonly sessionId?: string | undefined
    },
  ): readonly ClinicalAuditEventRecord[] {
    const hasRunFilter =
      filter.runId !== undefined
      || (filter.scenarioRunIds !== undefined && filter.scenarioRunIds.length > 0)
    const hasEntityFilter =
      filter.encounterId !== undefined
      || filter.patientId !== undefined
      || filter.sessionId !== undefined

    if (!hasRunFilter && !hasEntityFilter) return []

    const clauses = ['a.workspace_id = ?', 'a.epoch = ?']
    const params: unknown[] = [scope.workspaceId, scope.epoch]

    if (filter.runId !== undefined) {
      clauses.push('a.scenario_run_id = ?')
      params.push(filter.runId)
    } else if (filter.scenarioRunIds !== undefined && filter.scenarioRunIds.length > 0) {
      clauses.push(`a.scenario_run_id IN (${filter.scenarioRunIds.map(() => '?').join(', ')})`)
      params.push(...filter.scenarioRunIds)
    }

    if (hasEntityFilter) {
      const toolCallSubClauses = [
        'atc.workspace_id = a.workspace_id',
        'atc.epoch = a.epoch',
        'atc.audit_id = a.audit_id',
      ]
      const toolCallSubParams: unknown[] = []
      if (filter.sessionId !== undefined) {
        toolCallSubClauses.push('atc.dsh_session_id = ?')
        toolCallSubParams.push(filter.sessionId)
      }
      if (filter.encounterId !== undefined || filter.patientId !== undefined) {
        const ctxScope = buildAgentContextScopeFilter(scope, 'c', 'atc.dsh_session_id', {
          encounterId: filter.encounterId,
          patientId: filter.patientId,
        })
        toolCallSubClauses.push(...ctxScope.clauses)
        toolCallSubParams.push(...ctxScope.params)
      }

      const orParts: string[] = [
        `EXISTS (
          SELECT 1 FROM agent_tool_call AS atc
          JOIN agent_page_context AS c
            ON c.workspace_id = atc.workspace_id
           AND c.epoch = atc.epoch
           AND c.context_id = atc.context_id
          WHERE ${toolCallSubClauses.join(' AND ')}
        )`,
      ]
      params.push(...toolCallSubParams)

      if (tableExists('command_receipt')) {
        const scopedTraces = readActionTraces(scope, {
          runId: filter.runId,
          encounterId: filter.encounterId,
          patientId: filter.patientId,
          sessionId: filter.sessionId,
        })
        const traceIds = [...new Set(scopedTraces.map(t => t.traceId))]
        const requestIds = [
          ...new Set(
            scopedTraces
              .map(t => t.requestId)
              .filter((id): id is string => id !== undefined),
          ),
        ]
        if (traceIds.length > 0 || requestIds.length > 0) {
          const receiptLinks: string[] = []
          const receiptParams: unknown[] = []
          if (traceIds.length > 0) {
            receiptLinks.push(`cr.trace_id IN (${traceIds.map(() => '?').join(', ')})`)
            receiptParams.push(...traceIds)
          }
          if (requestIds.length > 0) {
            receiptLinks.push(`cr.request_id IN (${requestIds.map(() => '?').join(', ')})`)
            receiptParams.push(...requestIds)
          }
          orParts.push(
            `EXISTS (
              SELECT 1 FROM command_receipt AS cr
              WHERE cr.workspace_id = a.workspace_id
                AND cr.epoch = a.epoch
                AND cr.audit_id = a.audit_id
                AND (${receiptLinks.join(' OR ')})
            )`,
          )
          params.push(...receiptParams)
        }
      }

      clauses.push(`(${orParts.join(' OR ')})`)
    }

    const rows = z.array(auditLogRowSchema).parse(
      database.driver
        .prepare(
          `SELECT
            a.audit_id, a.sequence, a.real_timestamp, a.actor_id,
            a.practitioner_id, a.practitioner_role_id, a.role_code,
            a.scenario_run_id, a.operation, a.outcome, a.request_hash
           FROM audit_log AS a
           WHERE ${clauses.join(' AND ')}
           ORDER BY a.sequence ASC, a.audit_id ASC`,
        )
        .all(...params),
    )

    return rows.map(row => ({
      auditId: row.audit_id,
      sequence: row.sequence,
      realTimestamp: row.real_timestamp,
      actorId: row.actor_id,
      ...(row.practitioner_id !== null ? { practitionerId: row.practitioner_id } : {}),
      ...(row.practitioner_role_id !== null ? { practitionerRoleId: row.practitioner_role_id } : {}),
      roleCode: row.role_code,
      scenarioRunId: row.scenario_run_id,
      operation: row.operation,
      outcome: row.outcome,
      requestHash: row.request_hash,
    }))
  }

  function readAgentToolCalls(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly sessionId?: string | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
    },
  ): readonly ClinicalAgentToolCallRecord[] {
    if (
      filter.runId === undefined
      && filter.sessionId === undefined
      && filter.encounterId === undefined
      && filter.patientId === undefined
    ) {
      return []
    }

    const clauses = ['t.workspace_id = ?', 't.epoch = ?']
    const params: unknown[] = [scope.workspaceId, scope.epoch]
    if (filter.runId !== undefined) {
      clauses.push('t.scenario_run_id = ?')
      params.push(filter.runId)
    }
    if (filter.sessionId !== undefined) {
      clauses.push('t.dsh_session_id = ?')
      params.push(filter.sessionId)
    }
    if (filter.encounterId !== undefined || filter.patientId !== undefined) {
      const ctxScope = buildAgentContextScopeFilter(scope, 'c', 't.dsh_session_id', {
        encounterId: filter.encounterId,
        patientId: filter.patientId,
      })
      clauses.push(...ctxScope.clauses)
      params.push(...ctxScope.params)
    }

    const rows = z.array(agentToolCallRowSchema).parse(
      database.driver
        .prepare(
          `SELECT
            t.dsh_session_id, t.call_id, t.context_id, t.scenario_run_id,
            t.operation_id, t.request_id, t.audit_id, t.trace_id, t.proposal_id,
            t.status, t.result_json, t.started_at, t.completed_at,
            c.actor_id, c.role_code
           FROM agent_tool_call AS t
           LEFT JOIN agent_page_context AS c
             ON c.workspace_id = t.workspace_id
            AND c.epoch = t.epoch
            AND c.context_id = t.context_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY t.started_at ASC, t.call_id ASC`,
        )
        .all(...params),
    )

    return rows.map(row => ({
      sessionId: row.dsh_session_id,
      callId: row.call_id,
      contextId: row.context_id,
      scenarioRunId: row.scenario_run_id,
      operationId: row.operation_id,
      ...(row.request_id !== null ? { requestId: row.request_id } : {}),
      ...(row.audit_id !== null ? { auditId: row.audit_id } : {}),
      ...(row.trace_id !== null ? { traceId: row.trace_id } : {}),
      ...(row.proposal_id !== null ? { proposalId: row.proposal_id } : {}),
      status: row.status,
      ...(row.actor_id !== null ? { actorId: row.actor_id } : {}),
      ...(row.role_code !== null ? { roleCode: row.role_code } : {}),
      startedAt: row.started_at,
      ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
      ...(row.result_json !== null ? { result: safeParseJsonRecord(row.result_json) } : {}),
    }))
  }

  function readAgentProposals(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly sessionId?: string | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
    },
  ): readonly ClinicalAgentProposalRecord[] {
    if (
      filter.runId === undefined
      && filter.sessionId === undefined
      && filter.encounterId === undefined
      && filter.patientId === undefined
    ) {
      return []
    }

    const clauses = ['p.workspace_id = ?', 'p.epoch = ?']
    const params: unknown[] = [scope.workspaceId, scope.epoch]
    if (filter.runId !== undefined) {
      clauses.push('c.scenario_run_id = ?')
      params.push(filter.runId)
    }
    if (filter.sessionId !== undefined) {
      clauses.push('p.dsh_session_id = ?')
      params.push(filter.sessionId)
    }
    if (filter.encounterId !== undefined || filter.patientId !== undefined) {
      const ctxScope = buildAgentContextScopeFilter(scope, 'c', 'p.dsh_session_id', {
        encounterId: filter.encounterId,
        patientId: filter.patientId,
      })
      clauses.push(...ctxScope.clauses)
      params.push(...ctxScope.params)
    }

    const rows = z.array(agentProposalRowSchema).parse(
      database.driver
        .prepare(
          `SELECT
            p.proposal_id, p.context_id, p.dsh_session_id, p.call_id,
            p.operation_id, p.plan_hash, p.proposal_json, p.status, p.created_at,
            c.actor_id
           FROM agent_proposal AS p
           LEFT JOIN agent_page_context AS c
             ON c.workspace_id = p.workspace_id
            AND c.epoch = p.epoch
            AND c.context_id = p.context_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY p.created_at ASC, p.proposal_id ASC`,
        )
        .all(...params),
    )

    return rows.map(row => ({
      proposalId: row.proposal_id,
      contextId: row.context_id,
      sessionId: row.dsh_session_id,
      callId: row.call_id,
      operationId: row.operation_id,
      planHash: row.plan_hash,
      proposal: safeParseJsonRecord(row.proposal_json),
      status: row.status,
      ...(row.actor_id !== null ? { actorId: row.actor_id } : {}),
      createdAt: row.created_at,
    }))
  }

  function readAgentApprovals(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly sessionId?: string | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
    },
  ): readonly ClinicalAgentApprovalRecord[] {
    if (
      filter.runId === undefined
      && filter.sessionId === undefined
      && filter.encounterId === undefined
      && filter.patientId === undefined
    ) {
      return []
    }

    const clauses = ['d.workspace_id = ?', 'd.epoch = ?']
    const params: unknown[] = [scope.workspaceId, scope.epoch]
    if (filter.runId !== undefined) {
      clauses.push('c.scenario_run_id = ?')
      params.push(filter.runId)
    }
    if (filter.sessionId !== undefined) {
      clauses.push('p.dsh_session_id = ?')
      params.push(filter.sessionId)
    }
    if (filter.encounterId !== undefined || filter.patientId !== undefined) {
      const ctxScope = buildAgentContextScopeFilter(scope, 'c', 'p.dsh_session_id', {
        encounterId: filter.encounterId,
        patientId: filter.patientId,
      })
      clauses.push(...ctxScope.clauses)
      params.push(...ctxScope.params)
    }

    const rows = z.array(agentApprovalRowSchema).parse(
      database.driver
        .prepare(
          `SELECT
            d.decision_id, d.proposal_id, d.human_actor_id, d.decision,
            d.command_request_id, d.decided_at,
            p.dsh_session_id, p.call_id
           FROM agent_review_decision AS d
           LEFT JOIN agent_proposal AS p
             ON p.workspace_id = d.workspace_id
            AND p.epoch = d.epoch
            AND p.proposal_id = d.proposal_id
           LEFT JOIN agent_page_context AS c
             ON c.workspace_id = p.workspace_id
            AND c.epoch = p.epoch
            AND c.context_id = p.context_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY d.decided_at ASC, d.decision_id ASC`,
        )
        .all(...params),
    )

    return rows.map(row => ({
      decisionId: row.decision_id,
      proposalId: row.proposal_id,
      ...(row.dsh_session_id !== null ? { sessionId: row.dsh_session_id } : {}),
      ...(row.call_id !== null ? { callId: row.call_id } : {}),
      humanActorId: row.human_actor_id,
      decision: row.decision,
      ...(row.command_request_id !== null ? { commandRequestId: row.command_request_id } : {}),
      decidedAt: row.decided_at,
    }))
  }

  function readModelUsageAttempts(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly caseIds?: readonly string[] | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
      readonly sessionId?: string | undefined
    },
  ): readonly ClinicalModelUsageRecord[] {
    const hasAnyFilter =
      filter.runId !== undefined
      || (filter.caseIds !== undefined && filter.caseIds.length > 0)
      || filter.encounterId !== undefined
      || filter.patientId !== undefined
      || filter.sessionId !== undefined

    if (!hasAnyFilter) return []

    const clauses = ['workspace_id = ?', 'epoch = ?']
    const params: unknown[] = [scope.workspaceId, scope.epoch]
    const scopedCaseIds = resolveCaseIdsForFilter(scope, filter)

    if (filter.encounterId !== undefined) {
      const orParts = ["json_extract(record_json, '$.context.encounterId') = ?"]
      params.push(filter.encounterId)
      if (scopedCaseIds.length > 0) {
        const ph = scopedCaseIds.map(() => '?').join(', ')
        orParts.push(
          `(case_id IN (${ph}) AND (json_extract(record_json, '$.context.encounterId') IS NULL OR json_extract(record_json, '$.context.encounterId') = ?))`,
        )
        params.push(...scopedCaseIds, filter.encounterId)
      }
      clauses.push(`(${orParts.join(' OR ')})`)
    } else if (filter.patientId !== undefined) {
      const orParts = ["json_extract(record_json, '$.context.patientId') = ?"]
      params.push(filter.patientId)
      if (scopedCaseIds.length > 0) {
        const ph = scopedCaseIds.map(() => '?').join(', ')
        orParts.push(`case_id IN (${ph})`)
        params.push(...scopedCaseIds)
      }
      clauses.push(`(${orParts.join(' OR ')})`)
    } else if (filter.sessionId !== undefined) {
      const derived = resolveSessionDerivedScope(scope, filter.sessionId)
      const orParts = [
        "json_extract(record_json, '$.context.sessionId') = ?",
        "json_extract(record_json, '$.sessionId') = ?",
      ]
      params.push(filter.sessionId, filter.sessionId)
      if (derived.encounterIds.length > 0) {
        const ph = derived.encounterIds.map(() => '?').join(', ')
        orParts.push(`json_extract(record_json, '$.context.encounterId') IN (${ph})`)
        params.push(...derived.encounterIds)
      }
      if (derived.caseIds.length > 0) {
        const ph = derived.caseIds.map(() => '?').join(', ')
        orParts.push(`case_id IN (${ph})`)
        params.push(...derived.caseIds)
      }
      clauses.push(`(${orParts.join(' OR ')})`)
    } else if (scopedCaseIds.length > 0) {
      const ph = scopedCaseIds.map(() => '?').join(', ')
      if (filter.runId !== undefined) {
        clauses.push(`(case_id IN (${ph}) OR json_extract(record_json, '$.context.runId') = ?)`)
        params.push(...scopedCaseIds, filter.runId)
      } else {
        clauses.push(`case_id IN (${ph})`)
        params.push(...scopedCaseIds)
      }
    } else if (filter.runId !== undefined) {
      clauses.push("json_extract(record_json, '$.context.runId') = ?")
      params.push(filter.runId)
    }

    if (filter.sessionId !== undefined && (filter.encounterId !== undefined || filter.patientId !== undefined)) {
      // Exclude rows explicitly tagged with a different sessionId
      clauses.push(
        "(json_extract(record_json, '$.context.sessionId') IS NULL OR json_extract(record_json, '$.context.sessionId') = ?)",
      )
      params.push(filter.sessionId)
    }

    const rows = z.array(modelUsageRowSchema).parse(
      database.driver
        .prepare(
          `SELECT
            attempt_id, workspace_id, epoch, case_id, feature,
            provider, requested_model, actual_model, status, started_at, record_json
           FROM model_usage_attempt
           WHERE ${clauses.join(' AND ')}
           ORDER BY started_at ASC, attempt_id ASC`,
        )
        .all(...params),
    )

    const results: ClinicalModelUsageRecord[] = []
    for (const row of rows) {
      const rec = safeParseJsonRecord(row.record_json)
      const usage = asRecord(rec.usage)
      const promptTokens = asFiniteNumber(usage?.inputTokens) ?? asFiniteNumber(usage?.promptTokens)
      const completionTokens = asFiniteNumber(usage?.outputTokens) ?? asFiniteNumber(usage?.completionTokens)

      let latencyMs = asFiniteNumber(rec.latencyMs) ?? asFiniteNumber(rec.durationMs)
      if (latencyMs === undefined) {
        const started = Date.parse(row.started_at)
        const ended = Date.parse(asString(rec.endedAt) ?? asString(rec.completedAt) ?? '')
        if (!Number.isNaN(started) && !Number.isNaN(ended) && ended >= started) {
          latencyMs = ended - started
        }
      }
      const ttftMs = asFiniteNumber(rec.ttftMs)

      results.push({
        attemptId: row.attempt_id,
        workspaceId: row.workspace_id,
        epoch: row.epoch,
        ...(row.case_id !== null ? { caseId: row.case_id } : {}),
        feature: row.feature,
        provider: row.provider,
        requestedModel: row.requested_model,
        ...(row.actual_model !== null ? { actualModel: row.actual_model } : {}),
        status: row.status,
        startedAt: row.started_at,
        ...(promptTokens !== undefined ? { promptTokens: Math.round(promptTokens) } : {}),
        ...(completionTokens !== undefined ? { completionTokens: Math.round(completionTokens) } : {}),
        ...(latencyMs !== undefined ? { latencyMs } : {}),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
      })
    }

    return results
  }

  function readPiSessionEntries(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly sessionId?: string | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
    },
  ): ClinicalPiSessionReadResult {
    if (
      filter.runId === undefined
      && filter.sessionId === undefined
      && filter.encounterId === undefined
      && filter.patientId === undefined
    ) {
      return { entries: [], cotBlocksStripped: 0 }
    }

    if (
      !tableExists('pi_documents')
      || !tableExists('pi_document_revisions')
      || !tableExists('pi_entries')
    ) {
      return { entries: [], cotBlocksStripped: 0 }
    }

    let allowedRunSessions: ReadonlySet<string> | undefined
    let allowedRunEncounters: ReadonlySet<string> | undefined
    if (filter.runId !== undefined) {
      const sessRows = z.array(singleIdRowSchema).parse(
        database.driver
          .prepare(
            `SELECT DISTINCT dsh_session_id AS id
             FROM agent_page_context
             WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?`,
          )
          .all(scope.workspaceId, scope.epoch, filter.runId),
      )
      const encRows = z.array(singleIdRowSchema).parse(
        database.driver
          .prepare(
            `SELECT DISTINCT encounter_id AS id
             FROM outpatient_case
             WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?`,
          )
          .all(scope.workspaceId, scope.epoch, filter.runId),
      )
      allowedRunSessions = new Set(sessRows.map(r => r.id))
      allowedRunEncounters = new Set(encRows.map(r => r.id))
    }

    const matchedConversations = new Map<number, PiSessionMetaRecord>()
    for (const meta of listPiSessionMetas(scope)) {
      if (filter.sessionId !== undefined && meta.sessionId !== filter.sessionId) continue
      if (filter.encounterId !== undefined && meta.encounterId !== filter.encounterId) continue
      if (filter.patientId !== undefined && meta.patientId !== filter.patientId) continue
      if (filter.runId !== undefined) {
        const matchesRunSession = allowedRunSessions?.has(meta.sessionId) ?? false
        const matchesRunEnc = meta.encounterId !== undefined && (allowedRunEncounters?.has(meta.encounterId) ?? false)
        if (!matchesRunSession && !matchesRunEnc) continue
      }
      matchedConversations.set(meta.ownerId, meta)
    }

    if (matchedConversations.size === 0) {
      return { entries: [], cotBlocksStripped: 0 }
    }

    const ownerIds = [...matchedConversations.keys()]
    const placeholders = ownerIds.map(() => '?').join(', ')

    const runtimeByConvAndEntry = new Map<string, ClinicalPiSessionEntryRecord['runtime']>()
    const ctxRows = z.array(piDocRevisionRowSchema).parse(
      database.driver
        .prepare(
          `SELECT d.owner_id, r.content
           FROM pi_documents AS d
           JOIN pi_document_revisions AS r
             ON r.document_id = d.id
           WHERE d.kind = 'clinmesh.context_snapshots'
             AND d.scope_kind = 'conversation'
             AND d.owner_id IN (${placeholders})
             AND d.retired_at IS NULL
             AND r.seq = (
               SELECT MAX(r2.seq) FROM pi_document_revisions AS r2 WHERE r2.document_id = d.id
             )`,
        )
        .all(...ownerIds),
    )

    for (const row of ctxRows) {
      const content = safeParseJsonRecord(row.content)
      const value = asRecord(content.value) ?? content
      const calls = Array.isArray(value.calls) ? value.calls : []
      for (const rawCall of calls) {
        const callRec = asRecord(rawCall)
        const summary = asRecord(callRec?.summary)
        const assistantEntryId = asFiniteNumber(summary?.assistantEntryId)
        if (summary === undefined || assistantEntryId === undefined) continue
        const usage = asRecord(summary.usage)
        const promptTokens = asFiniteNumber(usage?.promptTokens) ?? asFiniteNumber(usage?.inputTokens)
        const completionTokens = asFiniteNumber(usage?.outputTokens)
        const latencyMs = asFiniteNumber(summary.durationMs)
        const ttftMs = asFiniteNumber(summary.ttftMs)
        runtimeByConvAndEntry.set(`${row.owner_id}:${assistantEntryId}`, {
          ...(asString(summary.model) !== undefined ? { modelVersion: asString(summary.model) } : {}),
          ...(asString(summary.provider) !== undefined ? { provider: asString(summary.provider) } : {}),
          ...(promptTokens !== undefined ? { promptTokens: Math.round(promptTokens) } : {}),
          ...(completionTokens !== undefined ? { completionTokens: Math.round(completionTokens) } : {}),
          ...(latencyMs !== undefined ? { latencyMs } : {}),
          ...(ttftMs !== undefined ? { ttftMs } : {}),
        })
      }
    }

    const entryRows = z.array(piEntryRowSchema).parse(
      database.driver
        .prepare(
          `SELECT id, conversation_id, record
           FROM pi_entries
           WHERE conversation_id IN (${placeholders})
           ORDER BY conversation_id ASC, id ASC`,
        )
        .all(...ownerIds),
    )

    const entries: ClinicalPiSessionEntryRecord[] = []
    let totalCotBlocksStripped = 0

    for (const row of entryRows) {
      const meta = matchedConversations.get(row.conversation_id)
      if (meta === undefined) continue
      const rec = safeParseJsonRecord(row.record)
      const kind = asString(rec.kind) ?? asString(rec.type) ?? ''
      const data = asRecord(rec.data) ?? asRecord(rec.message) ?? rec
      const rawTs = rec.createdAt ?? rec.timestamp ?? data.timestamp
      const timestamp = typeof rawTs === 'number'
        ? new Date(rawTs).toISOString()
        : (asString(rawTs) ?? meta.createdAt)
      const runtime = runtimeByConvAndEntry.get(`${row.conversation_id}:${row.id}`)

      if (kind.toLowerCase().includes('user')) {
        const extracted = extractPiTextContent(data.content)
        totalCotBlocksStripped += extracted.cotBlocksStripped
        const text = extracted.text ?? asString(data.text)
        if (text === undefined) continue
        entries.push({
          sessionId: meta.sessionId,
          entryId: String(row.id),
          kind: 'communication',
          timestamp,
          actorType: 'human',
          actorId: meta.actorId,
          roleCode: meta.roleCode,
          encounterId: meta.encounterId,
          patientId: meta.patientId,
          summary: text.slice(0, 240),
          payload: { role: 'user', text },
        })
      } else if (kind.toLowerCase().includes('assistant')) {
        const contentBlocks = Array.isArray(data.content) ? data.content : []
        const extracted = extractPiTextContent(data.content)
        totalCotBlocksStripped += extracted.cotBlocksStripped
        const text = extracted.text ?? asString(data.text)
        if (text !== undefined) {
          entries.push({
            sessionId: meta.sessionId,
            entryId: String(row.id),
            kind: 'communication',
            timestamp,
            actorType: 'agent',
            actorId: `agent-session:${meta.sessionId}`,
            roleCode: meta.roleCode,
            encounterId: meta.encounterId,
            patientId: meta.patientId,
            summary: text.slice(0, 240),
            payload: { role: 'assistant', text },
            ...(runtime !== undefined ? { runtime } : {}),
          })
        }
        for (let idx = 0; idx < contentBlocks.length; idx += 1) {
          const block = asRecord(contentBlocks[idx])
          if (block === undefined) continue
          const blockType = asString(block.type)?.toLowerCase()
          if (blockType !== undefined && PI_TOOL_CALL_BLOCK_TYPES.has(blockType)) {
            const callId = asString(block.id) ?? `${row.id}-${idx}`
            const toolName = asString(block.name) ?? 'unknown-tool'
            entries.push({
              sessionId: meta.sessionId,
              entryId: `${row.id}:call:${idx}`,
              kind: 'tool-call',
              timestamp,
              actorType: 'agent',
              actorId: `agent-session:${meta.sessionId}`,
              roleCode: meta.roleCode,
              encounterId: meta.encounterId,
              patientId: meta.patientId,
              callId,
              toolName,
              summary: `Assistant invoked tool ${toolName}`,
              payload: {
                toolName,
                ...(block.arguments !== undefined ? { arguments: block.arguments } : {}),
              },
              ...(runtime !== undefined ? { runtime } : {}),
            })
          }
        }
      } else if (kind.toLowerCase().includes('tool')) {
        const callId = asString(data.toolCallId) ?? asString(data.callId)
        const toolName = asString(data.toolName) ?? asString(data.name)
        const extracted = extractPiTextContent(data.content)
        totalCotBlocksStripped += extracted.cotBlocksStripped
        const text = extracted.text ?? asString(data.text)
        entries.push({
          sessionId: meta.sessionId,
          entryId: String(row.id),
          kind: 'tool-result',
          timestamp,
          actorType: 'system',
          actorId: 'clinmesh-tool-runtime',
          roleCode: meta.roleCode,
          encounterId: meta.encounterId,
          patientId: meta.patientId,
          callId,
          toolName,
          summary: toolName !== undefined
            ? `Tool ${toolName} returned${data.isError === true ? ' error' : ' result'}`
            : 'Tool result recorded',
          payload: {
            ...(toolName !== undefined ? { toolName } : {}),
            ...(data.isError !== undefined ? { isError: Boolean(data.isError) } : {}),
            ...(text !== undefined ? { text } : {}),
          },
        })
      }
    }

    return {
      entries,
      cotBlocksStripped: totalCotBlocksStripped,
    }
  }

  return {
    verifyClinicalScopeOwnership,
    resolvePatientScope,
    resolveRunIdForScope,
    readPatientFhirResources,
    readConsultationTurns,
    readMediaStudyRefs,
    readActionTraces,
    readAuditEvents,
    readAgentToolCalls,
    readAgentProposals,
    readAgentApprovals,
    readModelUsageAttempts,
    readPiSessionEntries,
  }
}
