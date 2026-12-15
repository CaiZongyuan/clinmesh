import { z } from 'zod'
import { patientChannelScopeKindSchema } from '@clinmesh/contracts/patient-channel'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const storedSessionSchema = z.strictObject({
  workspaceId: z.string(),
  epoch: z.string(),
  sessionId: z.string(),
  patientId: z.string(),
  scopeKind: patientChannelScopeKindSchema,
  scopeId: z.string(),
  expiresAt: z.string(),
})

export type StoredPatientChannelSession = z.infer<typeof storedSessionSchema>

export interface PatientChannelBinding {
  readonly workspaceId: string
  readonly epoch: string
  readonly patientId: string
  readonly scopeKind: z.infer<typeof patientChannelScopeKindSchema>
  readonly scopeId: string
}

/**
 * Patient channel session repository.
 * Queries ONLY `'identity'`-owned table `patient_channel_session`.
 */
export class PatientChannelRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  replace(
    binding: PatientChannelBinding,
    sessionId: string,
    entryHash: string,
    now: string,
    expiresAt: string,
  ): void {
    const db = this.#database.driver
    db.prepare(`
      UPDATE patient_channel_session
      SET revoked_at = ?
      WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
        AND scope_kind = ? AND scope_id = ? AND revoked_at IS NULL
    `).run(
      now,
      binding.workspaceId,
      binding.epoch,
      binding.patientId,
      binding.scopeKind,
      binding.scopeId,
    )
    db.prepare(`
      INSERT INTO patient_channel_session (
        workspace_id, epoch, session_id, patient_id, scope_kind, scope_id,
        entry_hash, issued_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      binding.workspaceId,
      binding.epoch,
      sessionId,
      binding.patientId,
      binding.scopeKind,
      binding.scopeId,
      entryHash,
      now,
      expiresAt,
    )
  }

  find(digest: string, kind: 'entry' | 'cookie'): StoredPatientChannelSession | undefined {
    const predicate = kind === 'entry' ? 'entry_hash = ? AND exchanged_at IS NULL' : 'cookie_hash = ?'
    return storedSessionSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT workspace_id AS workspaceId, epoch, session_id AS sessionId,
          patient_id AS patientId, scope_kind AS scopeKind, scope_id AS scopeId,
          expires_at AS expiresAt
        FROM patient_channel_session
        WHERE revoked_at IS NULL AND ${predicate}
      `).get(digest),
    )
  }

  exchange(entryHash: string, cookieHash: string, now: string): boolean {
    return this.#database.driver.prepare(`
      UPDATE patient_channel_session
      SET exchanged_at = ?, cookie_hash = ?
      WHERE entry_hash = ? AND exchanged_at IS NULL AND revoked_at IS NULL
    `).run(now, cookieHash, entryHash).changes === 1
  }

  consumeWrite(session: Pick<StoredPatientChannelSession, 'workspaceId' | 'epoch' | 'sessionId'>): boolean {
    return this.#database.driver.prepare(`
      UPDATE patient_channel_session
      SET write_count = write_count + 1
      WHERE workspace_id = ? AND epoch = ? AND session_id = ?
        AND revoked_at IS NULL AND write_count < 300
    `).run(session.workspaceId, session.epoch, session.sessionId).changes === 1
  }
}
