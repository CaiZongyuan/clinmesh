import { z } from 'zod'
import { channelConsentSchema, patientChannelScopeSchema } from '@clinmesh/contracts/patient-channel'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import type { PatientChannelBinding } from '../ports.ts'

const sessionSchema = z.object({
  ...patientChannelScopeSchema.shape,
  workspaceId: z.string(), epoch: z.string(), sessionId: z.string(), patientId: z.string(),
  revokedAt: z.string().nullable(), expiresAt: z.iso.datetime(), verifiedAt: z.string().nullable(), lockedAt: z.string().nullable(),
})
export type StoredSession = z.infer<typeof sessionSchema>

export class PatientChannelRepository {
  constructor(private readonly database: ClinMeshDatabase) {}

  consent({ workspaceId, epoch, patientId }: Pick<PatientChannelBinding, 'workspaceId' | 'epoch' | 'patientId'>) {
    return z.object({
      ...channelConsentSchema.shape, version: z.int().positive(), basis: z.string().trim().min(1).nullable(),
    }).optional().parse(this.database.driver.prepare(`
      SELECT status, version, basis FROM patient_channel_consent WHERE workspace_id=? AND epoch=? AND patient_id=?
    `).get(workspaceId, epoch, patientId)) ?? { status: 'pending' as const, version: 0, basis: null }
  }

  saveConsent({ workspaceId, epoch, patientId }: Pick<PatientChannelBinding, 'workspaceId' | 'epoch' | 'patientId'>,
    status: z.infer<typeof channelConsentSchema>['status'], basis: string | null, now: string) {
    this.database.driver.prepare(`
      INSERT INTO patient_channel_consent(workspace_id,epoch,patient_id,status,basis,version,updated_at)
      VALUES (?,?,?,?,?,1,?)
      ON CONFLICT(workspace_id,epoch,patient_id) DO UPDATE SET
        status=excluded.status,basis=excluded.basis,version=version+1,updated_at=excluded.updated_at
    `).run(workspaceId, epoch, patientId, status, basis, now)
  }

  replace(binding: PatientChannelBinding, sessionId: string, entryHash: string, now: string, expiresAt: string) {
    const db = this.database.driver
    const key = [binding.workspaceId, binding.epoch, binding.patientId, binding.scopeKind, binding.scopeId]
    const previous = z.object({ failures: z.number(), locked_at: z.string().nullable() }).optional().parse(db.prepare(`
      SELECT failures, locked_at FROM patient_channel_session WHERE workspace_id=? AND epoch=? AND patient_id=?
        AND scope_kind=? AND scope_id=?
      ORDER BY issued_at DESC, rowid DESC LIMIT 1
    `).get(...key))
    if (previous?.locked_at) return false
    db.prepare(`UPDATE patient_channel_session SET revoked_at=? WHERE workspace_id=? AND epoch=?
      AND patient_id=? AND scope_kind=? AND scope_id=? AND revoked_at IS NULL`).run(now, ...key)
    db.prepare(`INSERT INTO patient_channel_session
      (workspace_id,epoch,patient_id,scope_kind,scope_id,session_id,entry_hash,issued_at,expires_at,failures)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(...key, sessionId, entryHash, now, expiresAt, previous?.failures ?? 0)
    return true
  }

  findActiveSessionId(binding: PatientChannelBinding, now: string): string | undefined {
    const row = z.object({ sessionId: z.string() }).optional().parse(this.database.driver.prepare(`
      SELECT session_id AS sessionId FROM patient_channel_session
      WHERE workspace_id=? AND epoch=? AND patient_id=? AND scope_kind=? AND scope_id=?
        AND revoked_at IS NULL AND locked_at IS NULL AND expires_at > ?
      ORDER BY issued_at DESC, rowid DESC LIMIT 1
    `).get(binding.workspaceId, binding.epoch, binding.patientId, binding.scopeKind, binding.scopeId, now))
    return row?.sessionId
  }

  find(digest: string, kind: 'entry' | 'cookie') {
    const predicate = kind === 'entry' ? 'entry_hash=? AND exchanged_at IS NULL' : 'cookie_hash=?'
    return sessionSchema.optional().parse(this.database.driver.prepare(`
      SELECT workspace_id AS workspaceId, epoch, patient_id AS patientId, session_id AS sessionId,
        scope_kind AS scopeKind, scope_id AS scopeId, expires_at AS expiresAt,
        revoked_at AS revokedAt, verified_at AS verifiedAt, locked_at AS lockedAt
      FROM patient_channel_session WHERE ${predicate}
    `).get(digest))
  }

  recordFailure(session: StoredSession, now: string) {
    this.database.driver.prepare(`UPDATE patient_channel_session SET failures=failures+1,
      locked_at=CASE WHEN failures>=4 THEN ? END WHERE workspace_id=? AND epoch=? AND session_id=?
    `).run(now, session.workspaceId, session.epoch, session.sessionId)
  }

  consume(session: StoredSession, usage: 'write' | 'upload') {
    const increment = usage === 'upload' ? 'uploads=uploads+1' : 'writes=writes+1'
    const capacity = usage === 'upload' ? 'uploads<20' : 'writes<300'
    return this.database.driver.prepare(`UPDATE patient_channel_session SET ${increment}
      WHERE workspace_id=? AND epoch=? AND session_id=? AND revoked_at IS NULL AND ${capacity}`)
      .run(session.workspaceId, session.epoch, session.sessionId).changes === 1
  }

  revokeRoleplay(workspaceId: string, epoch: string, caseId: string, now: string) {
    this.database.driver.prepare(`UPDATE patient_channel_session SET revoked_at=?
      WHERE workspace_id=? AND epoch=? AND scope_kind='roleplay' AND scope_id=? AND revoked_at IS NULL`)
      .run(now, workspaceId, epoch, caseId)
  }

  revoke(target: Pick<PatientChannelBinding, 'workspaceId' | 'epoch' | 'patientId'>, now: string) {
    this.database.driver.prepare(`UPDATE patient_channel_session SET revoked_at=?
      WHERE workspace_id=? AND epoch=? AND patient_id=? AND revoked_at IS NULL`)
      .run(now, target.workspaceId, target.epoch, target.patientId)
  }

  verify(cookieHash: string, now: string) {
    this.database.driver.prepare(`UPDATE patient_channel_session SET verified_at=?, failures=0
      WHERE cookie_hash=?`).run(now, cookieHash)
  }

  exchange(entryHash: string, cookieHash: string, now: string, verified: boolean) {
    return this.database.driver.prepare(`UPDATE patient_channel_session SET exchanged_at=?, cookie_hash=?,
      verified_at=?, failures=CASE WHEN ? THEN 0 ELSE failures END WHERE entry_hash=? AND exchanged_at IS NULL
      AND revoked_at IS NULL AND locked_at IS NULL`).run(now, cookieHash, verified ? now : null, Number(verified), entryHash).changes === 1
  }
}
