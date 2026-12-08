import { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { RepositoryContext } from '../infrastructure/sqlite/fhir-repository.ts'

export interface AuditEventView {
  actorId: string
  agentGrantId?: string
  auditId: string
  currentHash: string
  operation: string
  outcome: string
  previousHash: string
  roleCode: string
  sequence: number
}

const auditLogRowSchema = z.object({
  actor_id: z.string(),
  agent_grant_id: z.string().min(1).nullable(),
  audit_id: z.string(),
  current_hash: z.string(),
  operation: z.string(),
  outcome: z.string(),
  previous_hash: z.string(),
  role_code: z.string(),
  sequence: z.number().int(),
})

export class AuditQuery {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  list(context: RepositoryContext): AuditEventView[] {
    const rows = z.array(auditLogRowSchema).parse(this.#database.driver.prepare(`
      SELECT audit_id, sequence, previous_hash, current_hash, actor_id, agent_grant_id, role_code, operation, outcome
      FROM audit_log
      WHERE workspace_id = ? AND epoch = ?
      ORDER BY sequence
    `).all(context.workspaceId, context.epoch))
    return rows.map(row => ({
      actorId: row.actor_id,
      ...(row.agent_grant_id === null ? {} : { agentGrantId: row.agent_grant_id }),
      auditId: row.audit_id,
      currentHash: row.current_hash,
      operation: row.operation,
      outcome: row.outcome,
      previousHash: row.previous_hash,
      roleCode: row.role_code,
      sequence: row.sequence,
    }))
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
