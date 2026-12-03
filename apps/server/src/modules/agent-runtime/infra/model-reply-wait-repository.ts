import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const replyWaitRowSchema = z.object({
  position: z.number(),
  workspace_id: z.string(),
  epoch: z.string(),
  attempt_id: z.string(),
  deadline_at: z.string(),
  input_json: z.string(),
})

export type ModelReplyWaitRow = z.infer<typeof replyWaitRowSchema>

export class ModelReplyWaitRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  maxPosition(): number {
    return z.object({ position: z.number().nullable() }).parse(
      this.#database.driver.prepare('SELECT MAX(rowid) AS position FROM model_reply_wait').get(),
    ).position ?? 0
  }

  listPage(afterPosition: number, maxPosition: number, limit = 100): ModelReplyWaitRow[] {
    return z.array(replyWaitRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT rowid AS position, * FROM model_reply_wait WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?',
      ).all(afterPosition, maxPosition, limit),
    )
  }

  insertIfAbsent(input: {
    workspaceId: string
    epoch: string
    attemptId: string
    deadlineAt: string
    inputJson: string
  }): void {
    this.#database.driver.prepare(`
      INSERT INTO model_reply_wait(workspace_id, epoch, attempt_id, deadline_at, input_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, epoch, attempt_id) DO NOTHING
    `).run(input.workspaceId, input.epoch, input.attemptId, input.deadlineAt, input.inputJson)
  }

  delete(workspaceId: string, epoch: string, attemptId: string): void {
    this.#database.driver.prepare(
      'DELETE FROM model_reply_wait WHERE workspace_id = ? AND epoch = ? AND attempt_id = ?',
    ).run(workspaceId, epoch, attemptId)
  }

  hasPending(workspaceId: string, epoch: string, attemptId: string): boolean {
    return this.#database.driver.prepare(
      'SELECT 1 FROM model_reply_wait WHERE workspace_id = ? AND epoch = ? AND attempt_id = ?',
    ).get(workspaceId, epoch, attemptId) !== undefined
  }

  listActiveAttemptIds(workspaceId: string, epoch: string, nowIso: string): string[] {
    return z.array(z.object({ attempt_id: z.string() })).parse(
      this.#database.driver.prepare(
        'SELECT attempt_id FROM model_reply_wait WHERE workspace_id = ? AND epoch = ? AND deadline_at > ?',
      ).all(workspaceId, epoch, nowIso),
    ).map(row => row.attempt_id)
  }
}
