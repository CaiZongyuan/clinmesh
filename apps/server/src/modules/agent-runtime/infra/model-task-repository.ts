import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const stepRowSchema = z.object({
  status: z.enum(['pending', 'dispatching', 'blocked', 'succeeded', 'unknown']),
  request_count: z.number(),
  repair_count: z.number(),
  rate_limit_count: z.number(),
  blocked_kind: z.enum(['initial', 'format-repair', 'rate-limit-retry']).nullable(),
  blocked_code: z.string().nullable(),
  invalid_code: z.string().nullable(),
  result_json: z.string().nullable(),
})

export type ModelTaskStepRow = z.infer<typeof stepRowSchema>

const taskWaitRowSchema = z.object({
  position: z.number(),
  workspace_id: z.string(),
  epoch: z.string(),
  event_id: z.string(),
  reason: z.string(),
})

export type ModelTaskWaitRow = z.infer<typeof taskWaitRowSchema>

export class ModelTaskRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  markDispatchingUnknown(): void {
    this.#database.driver.prepare(
      "UPDATE model_task_step SET status = 'unknown' WHERE status = 'dispatching'",
    ).run()
  }

  hasBlockedStep(workspaceId: string, taskId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM model_task_step
      WHERE workspace_id = ? AND task_id = ? AND status = 'blocked'
      LIMIT 1
    `).get(workspaceId, taskId) !== undefined
  }

  hasPendingStep(workspaceId: string, taskId: string, epoch?: string): boolean {
    if (epoch !== undefined) {
      return this.#database.driver.prepare(`
        SELECT 1 FROM model_task_step
        WHERE workspace_id = ? AND epoch = ? AND task_id = ?
          AND status IN ('unknown', 'dispatching')
        LIMIT 1
      `).get(workspaceId, epoch, taskId) !== undefined
    }
    return this.#database.driver.prepare(`
      SELECT 1 FROM model_task_step
      WHERE workspace_id = ? AND task_id = ?
        AND status IN ('unknown', 'dispatching')
      LIMIT 1
    `).get(workspaceId, taskId) !== undefined
  }

  hasRetryDisabledBlockedStep(workspaceId: string, taskId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM model_task_step
      WHERE workspace_id = ? AND task_id = ?
        AND status = 'blocked' AND blocked_code = 'MODEL_RETRY_DISABLED'
    `).get(workspaceId, taskId) !== undefined
  }

  ensureStepPending(workspaceId: string, epoch: string, taskId: string, stepKey: string): void {
    this.#database.driver.prepare(`
      INSERT OR IGNORE INTO model_task_step(workspace_id, epoch, task_id, step_key, status)
      VALUES (?, ?, ?, ?, 'pending')
    `).run(workspaceId, epoch, taskId, stepKey)
  }

  getStep(workspaceId: string, epoch: string, taskId: string, stepKey: string): ModelTaskStepRow {
    return stepRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT * FROM model_task_step
        WHERE workspace_id = ? AND epoch = ? AND task_id = ? AND step_key = ?
      `).get(workspaceId, epoch, taskId, stepKey),
    )
  }

  markStepDispatching(
    workspaceId: string,
    epoch: string,
    taskId: string,
    stepKey: string,
    repairDelta: number,
    rateLimitDelta: number,
  ): void {
    this.#database.driver.prepare(`
      UPDATE model_task_step
      SET status = 'dispatching',
          request_count = request_count + 1,
          repair_count = repair_count + ?,
          rate_limit_count = rate_limit_count + ?,
          blocked_code = NULL
      WHERE workspace_id = ? AND epoch = ? AND task_id = ? AND step_key = ?
    `).run(repairDelta, rateLimitDelta, workspaceId, epoch, taskId, stepKey)
  }

  releaseSchemaAttempt(
    workspaceId: string, epoch: string, taskId: string, stepKey: string,
    kind: 'initial' | 'format-repair' | 'rate-limit-retry',
  ): void {
    const result = this.#database.driver.prepare(`
      UPDATE model_task_step
      SET request_count = request_count - 1,
          repair_count = repair_count - ?,
          rate_limit_count = rate_limit_count - ?
      WHERE workspace_id = ? AND epoch = ? AND task_id = ? AND step_key = ? AND status = 'dispatching'
    `).run(kind === 'format-repair' ? 1 : 0, kind === 'rate-limit-retry' ? 1 : 0, workspaceId, epoch, taskId, stepKey)
    if (result.changes !== 1) throw new Error('模型任务派发状态不一致')
  }

  markStepSucceeded(
    workspaceId: string,
    epoch: string,
    taskId: string,
    stepKey: string,
    resultJson: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE model_task_step
      SET status = 'succeeded', result_json = ?, blocked_code = NULL
      WHERE workspace_id = ? AND epoch = ? AND task_id = ? AND step_key = ?
    `).run(resultJson, workspaceId, epoch, taskId, stepKey)
  }

  markStepUnknown(workspaceId: string, epoch: string, taskId: string, stepKey: string): void {
    this.#database.driver.prepare(`
      UPDATE model_task_step
      SET status = 'unknown'
      WHERE workspace_id = ? AND epoch = ? AND task_id = ? AND step_key = ?
    `).run(workspaceId, epoch, taskId, stepKey)
  }

  markStepRetryOrBlocked(
    workspaceId: string,
    epoch: string,
    taskId: string,
    stepKey: string,
    input: {
      status: 'pending' | 'blocked'
      blockedKind: 'initial' | 'format-repair' | 'rate-limit-retry'
      blockedCode: string | null
      invalidCode: string | null
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE model_task_step
      SET status = ?, blocked_kind = ?, blocked_code = ?,
          invalid_code = COALESCE(?, invalid_code)
      WHERE workspace_id = ? AND epoch = ? AND task_id = ? AND step_key = ?
    `).run(
      input.status,
      input.blockedKind,
      input.blockedCode,
      input.invalidCode,
      workspaceId,
      epoch,
      taskId,
      stepKey,
    )
  }

  upsertTaskWait(workspaceId: string, epoch: string, eventId: string, reason: string): void {
    this.#database.driver.prepare(`
      INSERT INTO model_task_wait(workspace_id, epoch, event_id, reason)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace_id, epoch, event_id) DO UPDATE SET reason = excluded.reason
    `).run(workspaceId, epoch, eventId, reason)
  }

  maxTaskWaitPosition(): number {
    return z.object({ position: z.number().nullable() }).parse(
      this.#database.driver.prepare('SELECT MAX(rowid) AS position FROM model_task_wait').get(),
    ).position ?? 0
  }

  listTaskWaitPage(afterPosition: number, maxPosition: number, limit = 100): ModelTaskWaitRow[] {
    return z.array(taskWaitRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT rowid AS position, * FROM model_task_wait WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?',
      ).all(afterPosition, maxPosition, limit),
    )
  }

  deleteTaskWait(workspaceId: string, epoch: string, eventId: string): void {
    this.#database.driver.prepare(
      'DELETE FROM model_task_wait WHERE workspace_id = ? AND epoch = ? AND event_id = ?',
    ).run(workspaceId, epoch, eventId)
  }

  listBlockedTaskIds(workspaceId: string, epoch: string): string[] {
    return z.array(z.object({ task_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT DISTINCT task_id FROM model_task_step
        WHERE workspace_id = ? AND epoch = ? AND status = 'blocked'
      `).all(workspaceId, epoch),
    ).map(row => row.task_id)
  }

  listWaitingEventIds(workspaceId: string, epoch: string): string[] {
    return z.array(z.object({ event_id: z.string() })).parse(
      this.#database.driver.prepare(
        'SELECT event_id FROM model_task_wait WHERE workspace_id = ? AND epoch = ?',
      ).all(workspaceId, epoch),
    ).map(row => row.event_id)
  }

  listActiveReplyWaitIds(workspaceId: string, epoch: string, nowIso: string): string[] {
    return z.array(z.object({ attempt_id: z.string() })).parse(
      this.#database.driver.prepare(
        'SELECT attempt_id FROM model_reply_wait WHERE workspace_id = ? AND epoch = ? AND deadline_at > ?',
      ).all(workspaceId, epoch, nowIso),
    ).map(row => row.attempt_id)
  }
}
