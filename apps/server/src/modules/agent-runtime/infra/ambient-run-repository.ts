import { ambientTriggerRunSchema, type AmbientTriggerRun } from '@clinmesh/contracts/encounter-review'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const MAX_RUNS_PER_CASE = 40

export class AmbientRunRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  interrupt(key: string, runId: string, finishedAt: string) {
    this.update(key, runId, run => ({
      ...run, status: 'failed', finishedAt, canRetry: true,
      errorMessage: '后台整理服务已停止', summary: '后台整理未完成',
    }))
  }

  recoverInterrupted(finishedAt: string) {
    const rows = this.#database.driver.prepare(
      "SELECT scope_key, run_id FROM ambient_trigger_run WHERE json_extract(run_json, '$.status') = 'running'",
    ).all()
    for (const row of rows) {
      const { scope_key, run_id } = z.strictObject({ scope_key: z.string(), run_id: z.string() }).parse(row)
      this.interrupt(scope_key, run_id, finishedAt)
    }
  }

  insert(key: string, run: AmbientTriggerRun): void {
    this.#database.driver.prepare(
      'INSERT INTO ambient_trigger_run(scope_key, run_id, run_json) VALUES (?, ?, ?)',
    ).run(key, run.runId, JSON.stringify(ambientTriggerRunSchema.parse(run)))
  }

  update(key: string, runId: string, updater: (run: AmbientTriggerRun) => AmbientTriggerRun): void {
    const db = this.#database.driver
    if (!db.open) return
    const json = db.prepare('SELECT run_json FROM ambient_trigger_run WHERE scope_key = ? AND run_id = ?')
      .pluck().get(key, runId)
    if (typeof json !== 'string') return
    const existing = ambientTriggerRunSchema.parse(JSON.parse(json))
    if (existing.status !== 'running') return
    const run = ambientTriggerRunSchema.parse(updater(existing))
    db.prepare('UPDATE ambient_trigger_run SET run_json = ? WHERE scope_key = ? AND run_id = ?')
      .run(JSON.stringify(run), key, runId)
  }

  list(key: string): AmbientTriggerRun[] {
    return this.#database.driver.prepare(
      'SELECT run_json FROM ambient_trigger_run WHERE scope_key = ? ORDER BY seq DESC LIMIT ?',
    ).pluck().all(key, MAX_RUNS_PER_CASE).map(json => ambientTriggerRunSchema.parse(JSON.parse(z.string().parse(json))))
  }
}
