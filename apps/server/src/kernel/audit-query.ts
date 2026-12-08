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
}
