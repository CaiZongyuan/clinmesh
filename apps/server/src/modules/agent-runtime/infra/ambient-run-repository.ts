import {
  ambientTriggerKindSchema,
  ambientTriggerRunSchema,
  type AmbientTriggerKind,
  type AmbientTriggerRun,
} from '@clinmesh/contracts/encounter-review'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const MAX_RUNS_PER_CASE = 40

export interface AmbientScope {
  readonly workspaceId: string
  readonly epoch: string
}

export const ambientFactTurnStatusSchema = z.enum(['pending', 'completed', 'failed', 'needs-reconciliation'])
export type AmbientFactTurnStatus = z.infer<typeof ambientFactTurnStatusSchema>

export interface AmbientFactTurnState {
  readonly workspaceId: string
  readonly epoch: string
  readonly caseId: string
  readonly visitId: string
  readonly turnId: string
  readonly turnSequence: number
  readonly status: AmbientFactTurnStatus
  readonly attemptCount: number
  readonly factVersion: number | null
  readonly errorCode: string | null
  readonly errorSummary: string | null
  readonly dependsOnTurnId: string | null
  readonly updatedAt: string
}

export interface AmbientCasePauseState {
  readonly paused: boolean
  readonly pausedDirty: boolean
  readonly pausedTriggerKinds: AmbientTriggerKind[]
}

const turnStateRowSchema = z.strictObject({
  workspace_id: z.string(),
  epoch: z.string(),
  case_id: z.string(),
  visit_id: z.string(),
  turn_id: z.string(),
  turn_sequence: z.number().int().positive(),
  status: ambientFactTurnStatusSchema,
  attempt_count: z.number().int().nonnegative(),
  fact_version: z.number().int().nonnegative().nullable(),
  error_code: z.string().nullable(),
  error_summary: z.string().nullable(),
  depends_on_turn_id: z.string().nullable(),
  updated_at: z.string(),
})

const caseStateRowSchema = z.strictObject({
  paused: z.number().int().min(0).max(1),
  paused_dirty: z.number().int().min(0).max(1),
  paused_trigger_kinds_json: z.string(),
})

function mapTurnStateRow(row: z.infer<typeof turnStateRowSchema>): AmbientFactTurnState {
  return {
    workspaceId: row.workspace_id,
    epoch: row.epoch,
    caseId: row.case_id,
    visitId: row.visit_id,
    turnId: row.turn_id,
    turnSequence: row.turn_sequence,
    status: row.status,
    attemptCount: row.attempt_count,
    factVersion: row.fact_version,
    errorCode: row.error_code,
    errorSummary: row.error_summary,
    dependsOnTurnId: row.depends_on_turn_id,
    updatedAt: row.updated_at,
  }
}

function nonEmpty(value: string | undefined, fallback: string, max: number): string {
  const trimmed = (value ?? '').trim()
  return (trimmed.length > 0 ? trimmed : fallback).slice(0, max)
}

export class AmbientRunRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  interrupt(key: string, runId: string, finishedAt: string): AmbientTriggerRun | undefined {
    return this.markFailedSafe(key, runId, existing => ({
      ...existing,
      status: 'failed',
      stage: 'done',
      outcome: 'service-stopped',
      finishedAt,
      canRetry: true,
      errorCode: 'SERVICE_STOPPED',
      errorMessage: '后台整理服务已停止',
      summary: '后台整理未完成',
    }), {
      caseId: key.split('::').at(-1) ?? 'unknown',
      finishedAt,
      errorCode: 'SERVICE_STOPPED',
      errorMessage: '后台整理服务已停止',
      summary: '后台整理未完成',
      outcome: 'service-stopped',
    })
  }

  recoverInterrupted(finishedAt: string): number {
    const db = this.#database.driver
    if (!db.open) return 0
    const rows = db.prepare(
      "SELECT scope_key, run_id FROM ambient_trigger_run WHERE json_extract(run_json, '$.status') = 'running'",
    ).all()
    let recovered = 0
    for (const row of rows) {
      try {
        const { scope_key, run_id } = z.strictObject({ scope_key: z.string(), run_id: z.string() }).parse(row)
        const updated = this.interrupt(scope_key, run_id, finishedAt)
        if (updated) recovered += 1
      } catch (error) {
        console.warn('[ambient-trigger] failed to recover interrupted row:', error instanceof Error ? error.name : 'UNKNOWN')
      }
    }
    return recovered
  }

  insert(key: string, run: AmbientTriggerRun): void {
    this.#database.driver.prepare(
      'INSERT INTO ambient_trigger_run(scope_key, run_id, run_json) VALUES (?, ?, ?)',
    ).run(key, run.runId, JSON.stringify(ambientTriggerRunSchema.parse(run)))
  }

  update(key: string, runId: string, updater: (run: AmbientTriggerRun) => AmbientTriggerRun): AmbientTriggerRun | undefined {
    const db = this.#database.driver
    if (!db.open) return undefined
    const json = db.prepare('SELECT run_json FROM ambient_trigger_run WHERE scope_key = ? AND run_id = ?')
      .pluck().get(key, runId)
    if (typeof json !== 'string') return undefined
    const existing = ambientTriggerRunSchema.parse(JSON.parse(json))
    if (existing.status !== 'running') return undefined
    const run = ambientTriggerRunSchema.parse(updater(existing))
    db.prepare('UPDATE ambient_trigger_run SET run_json = ? WHERE scope_key = ? AND run_id = ?')
      .run(JSON.stringify(run), key, runId)
    return run
  }

  /**
   * 失败状态持久化兜底：即使 updater 抛错或旧记录损坏，也保证运行中的记录落为合法 failed，
   * 绝不遗留卡死在 running 的脏记录。已有终态记录绝不覆盖。
   */
  markFailedSafe(
    key: string,
    runId: string,
    updater: (run: AmbientTriggerRun) => AmbientTriggerRun,
    fallback: {
      readonly caseId: string
      readonly finishedAt: string
      readonly errorCode?: string
      readonly errorMessage?: string
      readonly summary?: string
      readonly outcome?: AmbientTriggerRun['outcome']
    },
  ): AmbientTriggerRun | undefined {
    try {
      return this.update(key, runId, updater)
    } catch (error) {
      const db = this.#database.driver
      if (!db.open) return undefined
      console.warn(
        '[ambient-trigger] fallback run failure persistence triggered:',
        error instanceof Error ? error.name : 'UNKNOWN',
      )
      let startedAt = fallback.finishedAt
      let triggerKind: AmbientTriggerKind = 'manual-retry'
      let triggerLabel = '后台病历整理'
      let caseId = nonEmpty(fallback.caseId, 'unknown', 128)
      let rawStatus: unknown
      try {
        const raw = db.prepare('SELECT run_json FROM ambient_trigger_run WHERE scope_key = ? AND run_id = ?')
          .pluck().get(key, runId)
        if (typeof raw !== 'string') return undefined
        const parsed = z.record(z.string(), z.unknown()).safeParse(JSON.parse(raw))
        if (parsed.success) {
          rawStatus = parsed.data.status
          if (typeof rawStatus === 'string' && rawStatus !== 'running') return undefined
          if (typeof parsed.data.startedAt === 'string' && parsed.data.startedAt.trim()) {
            startedAt = parsed.data.startedAt.slice(0, 64)
          }
          const kind = ambientTriggerKindSchema.safeParse(parsed.data.triggerKind)
          if (kind.success) triggerKind = kind.data
          if (typeof parsed.data.triggerLabel === 'string' && parsed.data.triggerLabel.trim()) {
            triggerLabel = parsed.data.triggerLabel.slice(0, 120)
          }
          if (typeof parsed.data.caseId === 'string' && parsed.data.caseId.trim()) {
            caseId = parsed.data.caseId.slice(0, 128)
          }
        }
      } catch {
        // 原记录已损坏，直接以最小合法失败记录覆盖。
      }
      const safeRun = ambientTriggerRunSchema.parse({
        runId: nonEmpty(runId, 'unknown', 128),
        caseId,
        source: 'ambient-trigger',
        triggerKind,
        triggerLabel,
        status: 'failed',
        stage: 'done',
        outcome: fallback.outcome ?? 'failed',
        startedAt,
        finishedAt: nonEmpty(fallback.finishedAt, startedAt, 64),
        toolCalls: [],
        affectedFields: [],
        summary: nonEmpty(fallback.summary, '后台病历整理未完成，可继续手动编辑或点击重试', 500),
        errorCode: nonEmpty(fallback.errorCode, 'AMBIENT_RUN_FAILED', 128),
        errorMessage: nonEmpty(fallback.errorMessage, '后台病历整理异常中断', 500),
        canRetry: true,
      })
      try {
        db.prepare('UPDATE ambient_trigger_run SET run_json = ? WHERE scope_key = ? AND run_id = ?')
          .run(JSON.stringify(safeRun), key, runId)
        return safeRun
      } catch (writeError) {
        console.warn('[ambient-trigger] fallback run write failed:', writeError instanceof Error ? writeError.name : 'UNKNOWN')
        return undefined
      }
    }
  }

  list(key: string): AmbientTriggerRun[] {
    const db = this.#database.driver
    if (!db.open) return []
    const rows = db.prepare(
      'SELECT run_json FROM ambient_trigger_run WHERE scope_key = ? ORDER BY seq DESC LIMIT ?',
    ).pluck().all(key, MAX_RUNS_PER_CASE)
    const runs: AmbientTriggerRun[] = []
    for (const json of rows) {
      if (typeof json !== 'string') continue
      try {
        const parsed = ambientTriggerRunSchema.safeParse(JSON.parse(json))
        if (parsed.success) runs.push(parsed.data)
      } catch {
        console.warn('[ambient-trigger] skipping corrupt persisted run_json row')
      }
    }
    return runs
  }

  listTurnStates(scope: AmbientScope, caseId: string): AmbientFactTurnState[] {
    const db = this.#database.driver
    if (!db.open) return []
    return db.prepare(`
      SELECT workspace_id, epoch, case_id, visit_id, turn_id, turn_sequence, status,
        attempt_count, fact_version, error_code, error_summary, depends_on_turn_id, updated_at
      FROM ambient_fact_turn_state
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      ORDER BY turn_sequence ASC
    `).all(scope.workspaceId, scope.epoch, caseId)
      .map(row => mapTurnStateRow(turnStateRowSchema.parse(row)))
  }

  getTurnState(scope: AmbientScope, caseId: string, turnId: string): AmbientFactTurnState | undefined {
    const db = this.#database.driver
    if (!db.open) return undefined
    const row = db.prepare(`
      SELECT workspace_id, epoch, case_id, visit_id, turn_id, turn_sequence, status,
        attempt_count, fact_version, error_code, error_summary, depends_on_turn_id, updated_at
      FROM ambient_fact_turn_state
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND turn_id = ?
    `).get(scope.workspaceId, scope.epoch, caseId, turnId)
    return row === undefined ? undefined : mapTurnStateRow(turnStateRowSchema.parse(row))
  }

  upsertTurnState(
    scope: AmbientScope,
    caseId: string,
    visitId: string,
    input: {
      readonly turnId: string
      readonly turnSequence: number
      readonly status: AmbientFactTurnStatus
      readonly attemptCount: number
      readonly factVersion?: number | null | undefined
      readonly errorCode?: string | null | undefined
      readonly errorSummary?: string | null | undefined
      readonly dependsOnTurnId?: string | null | undefined
      readonly updatedAt: string
    },
  ): void {
    const db = this.#database.driver
    if (!db.open) return
    db.prepare(`
      INSERT INTO ambient_fact_turn_state (
        workspace_id, epoch, case_id, visit_id, turn_id, turn_sequence, status,
        attempt_count, fact_version, error_code, error_summary, depends_on_turn_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, epoch, case_id, turn_id) DO UPDATE SET
        visit_id = excluded.visit_id,
        turn_sequence = excluded.turn_sequence,
        status = excluded.status,
        attempt_count = excluded.attempt_count,
        fact_version = COALESCE(excluded.fact_version, ambient_fact_turn_state.fact_version),
        error_code = excluded.error_code,
        error_summary = excluded.error_summary,
        depends_on_turn_id = excluded.depends_on_turn_id,
        updated_at = excluded.updated_at
    `).run(
      scope.workspaceId,
      scope.epoch,
      caseId,
      visitId,
      input.turnId,
      input.turnSequence,
      input.status,
      Math.max(0, Math.trunc(input.attemptCount)),
      input.factVersion ?? null,
      input.errorCode ? input.errorCode.slice(0, 128) : null,
      input.errorSummary ? input.errorSummary.slice(0, 400) : null,
      input.dependsOnTurnId ?? null,
      input.updatedAt,
    )
  }

  readCaseState(scope: AmbientScope, caseId: string): AmbientCasePauseState {
    const db = this.#database.driver
    if (!db.open) return { paused: false, pausedDirty: false, pausedTriggerKinds: [] }
    const row = db.prepare(`
      SELECT paused, paused_dirty, paused_trigger_kinds_json
      FROM ambient_case_state
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
    `).get(scope.workspaceId, scope.epoch, caseId)
    if (row === undefined) return { paused: false, pausedDirty: false, pausedTriggerKinds: [] }
    const parsed = caseStateRowSchema.parse(row)
    let kinds: AmbientTriggerKind[] = []
    try {
      const decoded = z.array(ambientTriggerKindSchema).safeParse(JSON.parse(parsed.paused_trigger_kinds_json))
      if (decoded.success) kinds = decoded.data
    } catch {
      kinds = []
    }
    return {
      paused: parsed.paused === 1,
      pausedDirty: parsed.paused_dirty === 1,
      pausedTriggerKinds: kinds,
    }
  }

  writeCaseState(scope: AmbientScope, caseId: string, state: AmbientCasePauseState, updatedAt: string): void {
    const db = this.#database.driver
    if (!db.open) return
    const kinds = [...new Set(state.pausedTriggerKinds)]
    db.prepare(`
      INSERT INTO ambient_case_state (
        workspace_id, epoch, case_id, paused, paused_dirty, paused_trigger_kinds_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, epoch, case_id) DO UPDATE SET
        paused = excluded.paused,
        paused_dirty = excluded.paused_dirty,
        paused_trigger_kinds_json = excluded.paused_trigger_kinds_json,
        updated_at = excluded.updated_at
    `).run(
      scope.workspaceId,
      scope.epoch,
      caseId,
      state.paused ? 1 : 0,
      state.pausedDirty ? 1 : 0,
      JSON.stringify(kinds),
      updatedAt,
    )
  }
}
