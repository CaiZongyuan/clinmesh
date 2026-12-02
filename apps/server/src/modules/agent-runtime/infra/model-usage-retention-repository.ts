import { modelUsageRetentionSchema } from '@clinmesh/contracts/model-usage'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { liveModelUsageSql } from './model-usage-summary.ts'

export class ModelUsageRetentionRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  runTransaction<T>(work: () => T): T {
    return this.#database.driver.transaction(work)()
  }

  readPolicy(workspaceId: string) {
    this.#database.driver.prepare(
      'INSERT OR IGNORE INTO model_usage_retention(workspace_id) VALUES (?)',
    ).run(workspaceId)
    return modelUsageRetentionSchema.parse(
      this.#database.driver.prepare(`
        SELECT days, version,
          compacted_requests AS compactedRequests,
          last_compacted_at AS lastCompactedAt
        FROM model_usage_retention
        WHERE workspace_id = ?
      `).get(workspaceId),
    )
  }

  updateDays(workspaceId: string, days: number | null): void {
    this.#database.driver.prepare(
      'UPDATE model_usage_retention SET days = ?, version = version + 1 WHERE workspace_id = ?',
    ).run(days, workspaceId)
  }

  /**
   * Compacts expired settled attempts into `model_usage_daily` & `model_usage_correction_audit`,
   * invokes `onBeforeDeleteExpired(expiredAttemptIds)` so the Kernel can redact retained
   * `command_receipt` rows in the same SQLite transaction without cross-module SQL, then
   * deletes expired attempt & reservation rows.
   */
  compactWorkspace(
    workspaceId: string,
    nowIso: string,
    onBeforeDeleteExpired: (expiredAttemptIds: readonly string[]) => void,
  ): void {
    this.runTransaction(() => {
      const policy = this.readPolicy(workspaceId)
      if (policy.days === null) return

      this.#database.driver.exec(`
        CREATE TEMP TABLE IF NOT EXISTS model_usage_expired_attempt (attempt_id TEXT PRIMARY KEY);
        DELETE FROM model_usage_expired_attempt
      `)

      const selected = this.#database.driver.prepare(`
        INSERT INTO model_usage_expired_attempt
        SELECT a.attempt_id FROM model_usage_attempt a WHERE a.workspace_id = ?
          AND a.started_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || ? || ' days')
          AND a.status != 'in-flight'
          AND (json_extract(a.record_json, '$.dispatch') = 'not-dispatched' OR (
            (json_extract(a.record_json, '$.dispatch') = 'dispatched' OR (
              json_extract(a.record_json, '$.dispatch') = 'unknown'
              AND json_extract(a.record_json, '$.effectiveCost.cnyMicro') IS NOT NULL
              AND EXISTS (SELECT 1 FROM json_each(a.record_json, '$.corrections') correction
                WHERE json_extract(correction.value, '$.kind') = 'reconcile')))
            AND COALESCE(json_extract(a.record_json, '$.accounting.totalTokens'), json_extract(a.record_json, '$.usage.totalTokens')) IS NOT NULL
            AND (COALESCE(json_extract(a.record_json, '$.effectiveCost.cnyMicro'), json_extract(a.record_json, '$.cost.cnyMicro')) IS NOT NULL
              OR COALESCE(json_extract(a.record_json, '$.effectiveCost.status'), json_extract(a.record_json, '$.cost.status'))
                IN ('price-not-configured', 'exchange-rate-not-configured'))))
          AND NOT EXISTS (SELECT 1 FROM model_usage_request_reservation r WHERE r.attempt_id = a.attempt_id AND r.state = 'reserved')
          AND NOT EXISTS (SELECT 1 FROM model_usage_dimension_reservation r WHERE r.attempt_id = a.attempt_id AND r.state = 'reserved')
      `).run(workspaceId, nowIso, policy.days).changes

      if (selected === 0) return

      this.#database.driver.prepare(`
        INSERT INTO model_usage_daily
          (workspace_id, epoch, date, case_id, task_id, stage, feature, provider, requested_model, actual_model, status,
            requests, unknown_requests, known_tokens, known_input_tokens, known_output_tokens,
            unknown_input_token_requests, unknown_output_token_requests, unknown_token_requests, cny_micro, unpriced_requests)
        SELECT workspace_id, epoch, date, COALESCE(case_id, ''), COALESCE(task_id, ''), COALESCE(stage, ''),
          feature, provider, requested_model, COALESCE(actual_model, ''), status,
          SUM(requests), SUM(unknownRequests), SUM(knownTokens), SUM(knownInputTokens), SUM(knownOutputTokens),
          SUM(unknownInputTokenRequests), SUM(unknownOutputTokenRequests), SUM(unknownTokenRequests), SUM(cnyMicro), SUM(unpricedRequests)
        FROM (${liveModelUsageSql}) WHERE attempt_id IN (SELECT attempt_id FROM model_usage_expired_attempt)
        GROUP BY workspace_id, epoch, date, COALESCE(case_id, ''), COALESCE(task_id, ''), COALESCE(stage, ''),
          feature, provider, requested_model, COALESCE(actual_model, ''), status
        ON CONFLICT DO UPDATE SET
          requests = requests + excluded.requests,
          unknown_requests = unknown_requests + excluded.unknown_requests,
          known_tokens = known_tokens + excluded.known_tokens,
          known_input_tokens = known_input_tokens + excluded.known_input_tokens,
          known_output_tokens = known_output_tokens + excluded.known_output_tokens,
          unknown_input_token_requests = unknown_input_token_requests + excluded.unknown_input_token_requests,
          unknown_output_token_requests = unknown_output_token_requests + excluded.unknown_output_token_requests,
          unknown_token_requests = unknown_token_requests + excluded.unknown_token_requests,
          cny_micro = CASE WHEN cny_micro IS NULL AND excluded.cny_micro IS NULL THEN NULL ELSE COALESCE(cny_micro, 0) + COALESCE(excluded.cny_micro, 0) END,
          unpriced_requests = unpriced_requests + excluded.unpriced_requests
      `).run()

      this.#database.driver.prepare(`
        INSERT INTO model_usage_correction_audit(attempt_id, workspace_id, evidence_json)
        SELECT attempt_id, workspace_id, json_object(
          'status', status,
          'dispatch', json_extract(record_json, '$.dispatch'),
          'usage', json_extract(record_json, '$.usage'),
          'cost', json_extract(record_json, '$.cost'),
          'priceSnapshot', json_extract(record_json, '$.priceSnapshot'),
          'corrections', json_extract(record_json, '$.corrections')
        )
        FROM model_usage_attempt
        WHERE attempt_id IN (SELECT attempt_id FROM model_usage_expired_attempt)
          AND json_array_length(record_json, '$.corrections') > 0
      `).run()

      const expiredIds = z.array(z.object({ attempt_id: z.string() })).parse(
        this.#database.driver.prepare('SELECT attempt_id FROM model_usage_expired_attempt').all(),
      ).map(row => row.attempt_id)

      onBeforeDeleteExpired(expiredIds)

      this.#database.driver.prepare(
        'DELETE FROM model_usage_request_reservation WHERE attempt_id IN (SELECT attempt_id FROM model_usage_expired_attempt)',
      ).run()
      this.#database.driver.prepare(
        'DELETE FROM model_usage_dimension_reservation WHERE attempt_id IN (SELECT attempt_id FROM model_usage_expired_attempt)',
      ).run()
      this.#database.driver.prepare(
        'DELETE FROM model_usage_attempt WHERE attempt_id IN (SELECT attempt_id FROM model_usage_expired_attempt)',
      ).run()

      this.#database.driver.prepare(`
        UPDATE model_usage_retention
        SET compacted_requests = compacted_requests + ?, last_compacted_at = ?
        WHERE workspace_id = ?
      `).run(selected, nowIso, workspaceId)

      this.#database.driver.exec('DELETE FROM model_usage_expired_attempt')
    })
  }

  listDistinctAttemptWorkspaceIds(): string[] {
    return z.array(z.object({ workspace_id: z.string() })).parse(
      this.#database.driver.prepare('SELECT DISTINCT workspace_id FROM model_usage_attempt').all(),
    ).map(row => row.workspace_id)
  }
}
