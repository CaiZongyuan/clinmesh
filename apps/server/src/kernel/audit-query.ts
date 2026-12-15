import { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { RepositoryContext } from '../infrastructure/sqlite/fhir-repository.ts'
import { computeAuditEntryHash, hashJson } from './command-executor.ts'

export interface AuditEventView {
  actorId: string
  agentGrantId?: string
  auditId: string
  currentHash: string
  delegatedSessionId?: string
  delegatingActorId?: string
  operation: string
  outcome: string
  previousHash: string
  roleCode: string
  sequence: number
}

export type AuditChainVerificationResult =
  | { readonly count: number; readonly headHash: string; readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly sequence?: number }

const auditLogRowSchema = z.object({
  actor_id: z.string(),
  agent_grant_id: z.string().min(1).nullable(),
  audit_id: z.string(),
  current_hash: z.string(),
  delegated_session_id: z.string().min(1).nullable(),
  delegating_actor_id: z.string().min(1).nullable(),
  operation: z.string(),
  outcome: z.string(),
  previous_hash: z.string(),
  role_code: z.string(),
  sequence: z.number().int(),
})

const auditChainRowSchema = auditLogRowSchema.extend({
  practitioner_id: z.string().nullable(),
  practitioner_role_id: z.string().nullable(),
  real_timestamp: z.string(),
  request_hash: z.string(),
})

const auditHeadRowSchema = z.object({
  hash: z.string(),
  sequence: z.number().int().nonnegative(),
})

function isMissingDelegationColumnError(error: unknown): boolean {
  return error instanceof Error
    && (
      error.message.includes('no such column: delegating_actor_id')
      || error.message.includes('no such column: delegated_session_id')
    )
}

export class AuditQuery {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  verifiedRead(context: RepositoryContext, auditId: string, operation: string, input: unknown) {
    return z.object({ actorId: z.string().min(1), sequence: z.number().int() }).optional().parse(this.#database.driver.prepare(`
      SELECT actor_id AS actorId, sequence FROM audit_log WHERE workspace_id=? AND epoch=? AND audit_id=? AND operation=?
        AND outcome='success' AND request_hash=?
    `).get(context.workspaceId, context.epoch, auditId, operation, hashJson(input)))
  }

  hasSuccessfulAudit(context: RepositoryContext, operation: string, actorId: string, input: unknown): boolean {
    const row = this.#database.driver.prepare(`
      SELECT 1 FROM audit_log
      WHERE workspace_id = ? AND epoch = ? AND actor_id = ? AND operation = ?
        AND outcome = 'success' AND request_hash = ?
      LIMIT 1
    `).get(context.workspaceId, context.epoch, actorId, operation, hashJson(input))
    return row !== undefined
  }

  completedReceiptsForEffect(context: RepositoryContext, operation: string, reference: string) {
    return this.#database.driver.prepare(`
      SELECT receipt.actor_id, receipt.response_json, audit.audit_id, audit.sequence, trace.virtual_timestamp, trace.effect_json FROM command_receipt receipt
      LEFT JOIN audit_log audit ON audit.workspace_id=receipt.workspace_id AND audit.epoch=receipt.epoch
        AND audit.audit_id=receipt.audit_id AND audit.actor_id=receipt.actor_id AND audit.operation=receipt.operation
        AND audit.request_hash=receipt.request_hash AND audit.outcome='success'
      LEFT JOIN action_trace trace ON trace.workspace_id=receipt.workspace_id AND trace.epoch=receipt.epoch
        AND trace.trace_id=receipt.trace_id AND trace.request_id=receipt.request_id AND trace.actor_id=receipt.actor_id
        AND trace.operation=receipt.operation AND trace.outcome='success'
      WHERE receipt.workspace_id=? AND receipt.epoch=? AND receipt.operation=? AND receipt.status='completed'
        AND (EXISTS (SELECT 1 FROM json_each(receipt.response_json,'$.effects') effect WHERE json_extract(effect.value,'$.reference')=? )
          OR EXISTS (SELECT 1 FROM json_each(trace.effect_json) effect WHERE json_extract(effect.value,'$.reference')=?))
      ORDER BY audit.sequence
    `).all(context.workspaceId, context.epoch, operation, reference, reference).map(raw => {
      const row = z.object({ actor_id: z.string().min(1), response_json: z.string(), audit_id: z.string().min(1),
        sequence: z.number().int(), virtual_timestamp: z.iso.datetime({ offset: true }), effect_json: z.string() }).parse(raw)
      const response: unknown = JSON.parse(row.response_json)
      const effects = z.object({ effects: z.array(z.unknown()) }).parse(response).effects
      if (hashJson(effects) !== hashJson(JSON.parse(row.effect_json))) throw new Error('回执与操作轨迹不一致')
      return { actorId: row.actor_id, auditId: row.audit_id, sequence: row.sequence, asOf: row.virtual_timestamp, response }
    })
  }

  list(context: RepositoryContext): AuditEventView[] {
    let rawRows: unknown
    try {
      rawRows = this.#database.driver.prepare(`
        SELECT audit_id, sequence, previous_hash, current_hash, actor_id, agent_grant_id,
          delegating_actor_id, delegated_session_id, role_code, operation, outcome
        FROM audit_log
        WHERE workspace_id = ? AND epoch = ?
        ORDER BY sequence
      `).all(context.workspaceId, context.epoch)
    } catch (error) {
      if (!isMissingDelegationColumnError(error)) throw error
      rawRows = this.#database.driver.prepare(`
        SELECT audit_id, sequence, previous_hash, current_hash, actor_id, agent_grant_id,
          NULL AS delegating_actor_id, NULL AS delegated_session_id, role_code, operation, outcome
        FROM audit_log
        WHERE workspace_id = ? AND epoch = ?
        ORDER BY sequence
      `).all(context.workspaceId, context.epoch)
    }
    const rows = z.array(auditLogRowSchema).parse(rawRows)
    return rows.map(row => ({
      actorId: row.actor_id,
      ...(row.agent_grant_id === null ? {} : { agentGrantId: row.agent_grant_id }),
      auditId: row.audit_id,
      currentHash: row.current_hash,
      ...(row.delegated_session_id === null ? {} : { delegatedSessionId: row.delegated_session_id }),
      ...(row.delegating_actor_id === null ? {} : { delegatingActorId: row.delegating_actor_id }),
      operation: row.operation,
      outcome: row.outcome,
      previousHash: row.previous_hash,
      roleCode: row.role_code,
      sequence: row.sequence,
    }))
  }

  /**
   * 校验指定 `(workspaceId, epoch)` 的全量审计哈希链（兼容无委托列的既有历史行与含委托列的新行）。
   */
  verifyChain(context: RepositoryContext): AuditChainVerificationResult {
    const rawHead = this.#database.driver.prepare(`
      SELECT sequence, hash FROM audit_head WHERE workspace_id = ? AND epoch = ?
    `).get(context.workspaceId, context.epoch)
    const head = auditHeadRowSchema.optional().parse(rawHead)
    if (head === undefined) {
      return { ok: false, reason: 'audit_head row is missing' }
    }
    let rawRows: unknown
    try {
      rawRows = this.#database.driver.prepare(`
        SELECT audit_id, sequence, previous_hash, current_hash, real_timestamp,
          actor_id, practitioner_id, practitioner_role_id, role_code, operation,
          outcome, request_hash, agent_grant_id, delegating_actor_id, delegated_session_id
        FROM audit_log
        WHERE workspace_id = ? AND epoch = ?
        ORDER BY sequence
      `).all(context.workspaceId, context.epoch)
    } catch (error) {
      if (!isMissingDelegationColumnError(error)) throw error
      rawRows = this.#database.driver.prepare(`
        SELECT audit_id, sequence, previous_hash, current_hash, real_timestamp,
          actor_id, practitioner_id, practitioner_role_id, role_code, operation,
          outcome, request_hash, agent_grant_id,
          NULL AS delegating_actor_id, NULL AS delegated_session_id
        FROM audit_log
        WHERE workspace_id = ? AND epoch = ?
        ORDER BY sequence
      `).all(context.workspaceId, context.epoch)
    }
    const rows = z.array(auditChainRowSchema).parse(rawRows)
    let previousHash = '0'.repeat(64)
    for (const [index, row] of rows.entries()) {
      const expectedSequence = index + 1
      if (row.sequence !== expectedSequence) {
        return {
          ok: false,
          reason: `Expected sequence ${expectedSequence}, found ${row.sequence}`,
          sequence: row.sequence,
        }
      }
      if (row.previous_hash !== previousHash) {
        return {
          ok: false,
          reason: `previous_hash mismatch at sequence ${row.sequence}`,
          sequence: row.sequence,
        }
      }
      const computedHash = computeAuditEntryHash({
        actorId: row.actor_id,
        agentGrantId: row.agent_grant_id,
        auditId: row.audit_id,
        delegatedSessionId: row.delegated_session_id,
        delegatingActorId: row.delegating_actor_id,
        operation: row.operation,
        practitionerId: row.practitioner_id,
        practitionerRoleId: row.practitioner_role_id,
        previousHash,
        requestHash: row.request_hash,
        roleCode: row.role_code,
        sequence: row.sequence,
        timestamp: row.real_timestamp,
      })
      if (computedHash !== row.current_hash) {
        return {
          ok: false,
          reason: `current_hash mismatch at sequence ${row.sequence}`,
          sequence: row.sequence,
        }
      }
      previousHash = computedHash
    }
    if (head.sequence !== rows.length || head.hash !== previousHash) {
      return {
        ok: false,
        reason: `audit_head (${head.sequence}, ${head.hash}) does not match chain tail (${rows.length}, ${previousHash})`,
      }
    }
    return { count: rows.length, headHash: previousHash, ok: true }
  }

  findLatestAuditIdByOperation(context: RepositoryContext, operation: string): string | undefined {
    const row = z.object({ audit_id: z.string().min(1) }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT audit_id FROM audit_log
        WHERE workspace_id = ? AND epoch = ? AND operation = ?
        ORDER BY sequence DESC LIMIT 1
      `).get(context.workspaceId, context.epoch, operation),
    )
    return row?.audit_id
  }

  listAuditIdsByOperation(context: RepositoryContext, operation: string): string[] {
    const rows = z.array(z.object({ audit_id: z.string().min(1) }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT audit_id FROM audit_log
        WHERE workspace_id = ? AND epoch = ? AND operation = ?
        ORDER BY sequence ASC
      `).all(context.workspaceId, context.epoch, operation),
    )
    return rows.map(row => row.audit_id)
  }

  listDraftDeletionTraceRows(context: RepositoryContext & { readonly scenarioRunId: string }): Array<{
    effect_json: string
    operation:
      | 'encounter.delete-prescription-draft'
      | 'examination-request.delete-draft'
      | 'imaging-request.delete-draft'
      | 'laboratory-request.delete-draft'
      | 'pathology-request.delete-draft'
    trace_id: string
    virtual_timestamp: string
  }> {
    return z.array(z.object({
      effect_json: z.string(),
      operation: z.enum([
        'encounter.delete-prescription-draft',
        'examination-request.delete-draft',
        'imaging-request.delete-draft',
        'laboratory-request.delete-draft',
        'pathology-request.delete-draft',
      ]),
      trace_id: z.string().min(1),
      virtual_timestamp: z.iso.datetime({ offset: true }),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT trace_id, operation, effect_json, virtual_timestamp
        FROM action_trace
        WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
          AND outcome = 'success'
          AND operation IN (
            'encounter.delete-prescription-draft',
            'examination-request.delete-draft',
            'imaging-request.delete-draft',
            'laboratory-request.delete-draft',
            'pathology-request.delete-draft'
          )
        ORDER BY virtual_timestamp, trace_id
      `).all(context.workspaceId, context.epoch, context.scenarioRunId),
    )
  }

  findLatestSuccessTraceSequence(
    context: RepositoryContext,
    operations: readonly string[],
    effectNeedle: string,
  ): number | null {
    if (operations.length === 0) return null
    const placeholders = operations.map(() => '?').join(', ')
    return z.object({ seq: z.number().nullable() }).parse(
      this.#database.driver.prepare(`
        SELECT MAX(sequence) AS seq FROM action_trace
        WHERE workspace_id = ? AND epoch = ?
          AND operation IN (${placeholders})
          AND outcome = 'success'
          AND instr(effect_json, ?) > 0
      `).get(context.workspaceId, context.epoch, ...operations, effectNeedle),
    ).seq
  }
}
