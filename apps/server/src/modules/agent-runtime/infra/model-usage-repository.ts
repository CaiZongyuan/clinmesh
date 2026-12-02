import {
  modelUsageOverviewSchema,
  type ModelUsageAttempt,
} from '@clinmesh/contracts/model-usage'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import {
  combinedModelUsageSql,
  modelUsageTokenTotalsSql,
  modelUsageTotalsSql,
} from './model-usage-summary.ts'

const rowSchema = z.object({ record_json: z.string() })

export const usageSummaryRowSchema = z.object({
  requests: z.number(),
  inFlight: z.number(),
  unknownRequests: z.number(),
  knownTokens: z.number(),
  unknownTokenRequests: z.number(),
  knownInputTokens: z.number(),
  knownOutputTokens: z.number(),
  unknownInputTokenRequests: z.number(),
  unknownOutputTokenRequests: z.number(),
  cnyMicro: z.number().int().nonnegative().safe().nullable(),
  unpricedRequests: z.number(),
})

export interface ModelUsageWhereClause {
  readonly sql: string
  readonly args: ReadonlyArray<string | number>
}

export class ModelUsageRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  runTransaction<T>(work: () => T): T {
    return this.#database.driver.transaction(work)()
  }

  insertAttempt(record: ModelUsageAttempt): void {
    this.#database.driver.prepare(`
      INSERT INTO model_usage_attempt
        (attempt_id, workspace_id, epoch, case_id, feature, provider, requested_model, actual_model, status, started_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'in-flight', ?, ?)
    `).run(
      record.id,
      record.context.workspaceId,
      record.context.epoch,
      record.context.caseId ?? null,
      record.feature,
      record.provider,
      record.requestedModel,
      record.startedAt,
      JSON.stringify(record),
    )
  }

  getAttemptJson(attemptId: string): string {
    return rowSchema.parse(
      this.#database.driver.prepare('SELECT record_json FROM model_usage_attempt WHERE attempt_id = ?').get(attemptId),
    ).record_json
  }

  saveAttempt(record: ModelUsageAttempt): void {
    this.#database.driver.prepare(
      'UPDATE model_usage_attempt SET actual_model = ?, status = ?, record_json = ? WHERE attempt_id = ?',
    ).run(record.actualModel, record.status, JSON.stringify(record), record.id)
  }

  listAttemptsPendingRecovery(): string[] {
    return z.array(rowSchema).parse(
      this.#database.driver.prepare(`
        SELECT record_json FROM model_usage_attempt a
        WHERE status = 'in-flight' OR (status = 'unknown' AND (
          EXISTS (SELECT 1 FROM model_usage_request_reservation r WHERE r.attempt_id = a.attempt_id AND r.state = 'reserved')
          OR EXISTS (SELECT 1 FROM model_usage_dimension_reservation r WHERE r.attempt_id = a.attempt_id AND r.state = 'reserved')
        ))
      `).all(),
    ).map(row => row.record_json)
  }

  listExpiredHostDelegationAttempts(cutoffIso: string): string[] {
    return z.array(rowSchema).parse(
      this.#database.driver.prepare(`
        SELECT record_json FROM model_usage_attempt a
        WHERE feature = 'doctor_delegation' AND status = 'in-flight' AND started_at <= ?
      `).all(cutoffIso),
    ).map(row => row.record_json)
  }

  hasHostDelegationAttempt(workspaceId: string, epoch: string, taskId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM model_usage_attempt
      WHERE workspace_id = ? AND epoch = ? AND feature = 'doctor_delegation'
        AND json_extract(record_json, '$.context.taskId') = ?
    `).get(workspaceId, epoch, taskId) !== undefined
  }

  hasHostDelegationAttemptById(attemptId: string): boolean {
    return this.#database.driver.prepare(
      "SELECT 1 FROM model_usage_attempt WHERE attempt_id = ? AND feature = 'doctor_delegation'",
    ).get(attemptId) !== undefined
  }

  getHostDelegationAttemptJson(attemptId: string): string {
    return rowSchema.parse(
      this.#database.driver.prepare(
        "SELECT record_json FROM model_usage_attempt WHERE attempt_id = ? AND feature = 'doctor_delegation'",
      ).get(attemptId),
    ).record_json
  }

  queryOverview(where: ModelUsageWhereClause, includeStages: boolean) {
    const totals = usageSummaryRowSchema.parse(
      this.#database.driver.prepare(
        `${combinedModelUsageSql} SELECT ${modelUsageTotalsSql} FROM usage a WHERE ${where.sql}`,
      ).get(...where.args),
    )
    const trend = z.array(modelUsageOverviewSchema.shape.trend.element).parse(
      this.#database.driver.prepare(`
        ${combinedModelUsageSql} SELECT date, SUM(requests) AS requests, ${modelUsageTokenTotalsSql}
        FROM usage a WHERE ${where.sql} GROUP BY date ORDER BY date
      `).all(...where.args),
    )
    const features = z.array(modelUsageOverviewSchema.shape.features.element).parse(
      this.#database.driver.prepare(`
        ${combinedModelUsageSql} SELECT feature, SUM(requests) AS requests, ${modelUsageTokenTotalsSql}
        FROM usage a WHERE ${where.sql} GROUP BY feature ORDER BY requests DESC, feature
      `).all(...where.args),
    )
    const stages = !includeStages
      ? undefined
      : z.array(usageSummaryRowSchema.extend({ stage: z.string() })).parse(
          this.#database.driver.prepare(`
            ${combinedModelUsageSql} SELECT stage, ${modelUsageTotalsSql}
            FROM usage a WHERE ${where.sql} AND stage IS NOT NULL AND stage != '' GROUP BY stage ORDER BY stage
          `).all(...where.args),
        ).map(({ cnyMicro, ...stage }) => ({
          ...stage,
          cny: cnyMicro === null ? null : cnyMicro / 1_000_000,
        }))

    return { totals, trend, features, stages }
  }

  listAttemptsPage(where: ModelUsageWhereClause, limit: number, offset: number): { total: number; items: unknown[] } {
    const total = z.object({ count: z.number() }).parse(
      this.#database.driver.prepare(
        `SELECT COUNT(*) AS count FROM model_usage_attempt a WHERE ${where.sql}`,
      ).get(...where.args),
    ).count
    const rows = z.array(rowSchema).parse(
      this.#database.driver.prepare(`
        SELECT record_json FROM model_usage_attempt a WHERE ${where.sql}
        ORDER BY started_at DESC, attempt_id DESC LIMIT ? OFFSET ?
      `).all(...where.args, limit, offset),
    )
    return { total, items: rows.map(row => JSON.parse(row.record_json)) }
  }

  findAttemptJson(where: ModelUsageWhereClause, attemptId: string): string | undefined {
    const row = rowSchema.optional().parse(
      this.#database.driver.prepare(
        `SELECT record_json FROM model_usage_attempt a WHERE ${where.sql} AND attempt_id = ?`,
      ).get(...where.args, attemptId),
    )
    return row?.record_json
  }
}
