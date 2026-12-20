import { z } from 'zod'
import {
  dutyRosterEntrySchema, dutyKindSchema, type DutyRosterEntry, type ListDutyRosterQuery,
  type ListDutyRosterResponse,
} from '@clinmesh/contracts/duty-roster'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>
const rowSchema = z.object({
  workspace_id: z.string(), epoch: z.string(), roster_entry_id: z.string(),
  practitioner_role_id: z.string(), organization_id: z.string(), duty_kind: dutyKindSchema,
  starts_at: z.string(), ends_at: z.string(), status: z.enum(['active', 'revoked']),
  note: z.string().nullable(), set_by_actor_id: z.string(), set_at: z.string(),
  revoked_by_actor_id: z.string().nullable(), revoked_at: z.string().nullable(), revoke_reason: z.string().nullable(),
}).strict()
function toEntry(raw: unknown): DutyRosterEntry {
  const row = rowSchema.parse(raw)
  return dutyRosterEntrySchema.parse({
    rosterEntryId: row.roster_entry_id, practitionerRoleId: row.practitioner_role_id,
    organizationId: row.organization_id, dutyKind: row.duty_kind, startsAt: row.starts_at, endsAt: row.ends_at,
    status: row.status, note: row.note, setByActorId: row.set_by_actor_id, setAt: row.set_at,
    revokedByActorId: row.revoked_by_actor_id, revokedAt: row.revoked_at, revokeReason: row.revoke_reason,
  })
}

export class DutyRosterRepository {
  constructor(readonly database: ClinMeshDatabase) {}

  insert(scope: Scope, entry: DutyRosterEntry): DutyRosterEntry {
    this.database.driver.prepare(`INSERT INTO duty_roster_entry (
      workspace_id, epoch, roster_entry_id, practitioner_role_id, organization_id, duty_kind,
      starts_at, ends_at, status, note, set_by_actor_id, set_at, revoked_by_actor_id, revoked_at, revoke_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      scope.workspaceId, scope.epoch, entry.rosterEntryId, entry.practitionerRoleId, entry.organizationId,
      entry.dutyKind, entry.startsAt, entry.endsAt, entry.status, entry.note, entry.setByActorId, entry.setAt,
      entry.revokedByActorId, entry.revokedAt, entry.revokeReason,
    )
    return entry
  }

  find(scope: Scope, id: string): DutyRosterEntry | undefined {
    const raw = this.database.driver.prepare(`SELECT * FROM duty_roster_entry
      WHERE workspace_id = ? AND epoch = ? AND roster_entry_id = ?`).get(scope.workspaceId, scope.epoch, id)
    return raw === undefined ? undefined : toEntry(raw)
  }

  list(scope: Scope, query: ListDutyRosterQuery): ListDutyRosterResponse {
    const clauses = ['workspace_id = ?', 'epoch = ?']
    const params: Array<string | number> = [scope.workspaceId, scope.epoch]
    for (const [column, value] of [
      ['organization_id', query.organizationId], ['practitioner_role_id', query.practitionerRoleId], ['duty_kind', query.dutyKind],
    ] as const) {
      if (value !== undefined) { clauses.push(`${column} = ?`); params.push(value) }
    }
    if (query.from !== undefined) { clauses.push('ends_at > ?'); params.push(query.from) }
    if (query.to !== undefined) { clauses.push('starts_at < ?'); params.push(query.to) }
    const where = clauses.join(' AND ')
    const total = z.object({ total: z.number().int() }).parse(this.database.driver.prepare(
      `SELECT count(*) AS total FROM duty_roster_entry WHERE ${where}`,
    ).get(...params)).total
    const items = this.database.driver.prepare(`SELECT * FROM duty_roster_entry WHERE ${where}
      ORDER BY starts_at ASC, set_at ASC, roster_entry_id ASC LIMIT ? OFFSET ?`)
      .all(...params, query.limit, query.offset).map(toEntry)
    return { items, total, limit: query.limit, offset: query.offset }
  }

  revoke(scope: Scope, entry: DutyRosterEntry, actorId: string, at: string, reason: string): DutyRosterEntry {
    this.database.driver.prepare(`UPDATE duty_roster_entry
      SET status = 'revoked', revoked_by_actor_id = ?, revoked_at = ?, revoke_reason = ?
      WHERE workspace_id = ? AND epoch = ? AND roster_entry_id = ? AND status = 'active'`)
      .run(actorId, at, reason, scope.workspaceId, scope.epoch, entry.rosterEntryId)
    return this.find(scope, entry.rosterEntryId)!
  }

  triageRoles(workspaceId: string, departmentId: string) {
    return z.array(z.string().min(1)).parse(this.database.driver.prepare(`SELECT DISTINCT role.practitioner_role_id
      FROM practitioner_role_binding role JOIN membership_practitioner_role grant_role USING(workspace_id,practitioner_role_id)
      JOIN workspace_membership member USING(workspace_id,membership_id)
      JOIN workspace_actor actor ON actor.workspace_id=member.workspace_id AND actor.actor_id=member.actor_id
      WHERE role.workspace_id=? AND role.organization_id=? AND role.role_code='triage-nurse' AND role.active=1
        AND actor.status='active' AND actor.kind='human' AND member.status='active' ORDER BY role.practitioner_role_id`)
      .pluck().all(workspaceId, departmentId))
  }

  listOnDuty(scope: Scope, organizationId: string, at: string): DutyRosterEntry[] {
    return this.database.driver.prepare(`SELECT * FROM duty_roster_entry
      WHERE workspace_id = ? AND epoch = ? AND organization_id = ? AND duty_kind = 'on-duty'
        AND status = 'active' AND starts_at <= ? AND ends_at > ?
      ORDER BY starts_at ASC, set_at ASC, roster_entry_id ASC`)
      .all(scope.workspaceId, scope.epoch, organizationId, at, at).map(toEntry)
  }

  findBackup(scope: Scope, organizationId: string, at: string): DutyRosterEntry | undefined {
    const raw = this.database.driver.prepare(`SELECT * FROM duty_roster_entry
      WHERE workspace_id = ? AND epoch = ? AND organization_id = ? AND duty_kind = 'backup'
        AND status = 'active' AND starts_at <= ? AND ends_at > ?
      ORDER BY starts_at ASC, set_at ASC, roster_entry_id ASC LIMIT 1`)
      .get(scope.workspaceId, scope.epoch, organizationId, at, at)
    return raw === undefined ? undefined : toEntry(raw)
  }
}
