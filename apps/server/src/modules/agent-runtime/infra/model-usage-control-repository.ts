import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { ModelUsageControlError } from '../ports.ts'

const persistedCount = z.number().int().nonnegative().safe()

export const policyRowSchema = z.object({
  scope_id: z.string(),
  enabled: z.union([z.literal(0), z.literal(1)]),
  request_limit: persistedCount.nullable(),
  automatic_retries: z.union([z.literal(0), z.literal(1)]),
  version: z.number().int().positive().safe(),
  requests_started_at: z.iso.datetime().nullable(),
  used: persistedCount,
  reserved: persistedCount,
})
export type PolicyRow = z.infer<typeof policyRowSchema>

export const dimensionSchema = z.enum(['tokens', 'cny'])
export type UsageDimension = z.infer<typeof dimensionSchema>

export const dimensionRowSchema = z.object({
  scope_id: z.string(),
  dimension: dimensionSchema,
  limit_value: persistedCount.nullable(),
  started_at: z.iso.datetime().nullable(),
  used: persistedCount,
})
export type DimensionRow = z.infer<typeof dimensionRowSchema>

export const dimensionReservationRowSchema = z.object({
  attempt_id: z.string(),
  scope_id: z.string(),
  dimension: dimensionSchema,
  amount: persistedCount.nullable(),
  state: z.enum(['reserved', 'used', 'released']),
})
export type DimensionReservationRow = z.infer<typeof dimensionReservationRowSchema>

export const rejectionRowSchema = z.object({
  code: z.string(),
  scope: z.string(),
  rejected_at: z.string(),
  dimension: z.enum(['requests', 'tokens', 'cny']).nullable(),
  remaining: z.number().finite().nonnegative().nullable(),
  required: z.number().finite().nonnegative().nullable(),
})
export type RejectionRow = z.infer<typeof rejectionRowSchema>

const DIMENSIONS: readonly UsageDimension[] = ['tokens', 'cny'] as const

export class ModelUsageControlRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  runTransaction<T>(work: () => T): T {
    return this.#database.driver.transaction(work)()
  }

  getLastRejection(workspaceId: string): RejectionRow | undefined {
    return rejectionRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT code, scope, rejected_at, dimension, remaining, required FROM model_usage_control_rejection WHERE workspace_id = ?',
      ).get(workspaceId),
    )
  }

  countInFlightAttempts(workspaceId: string): number {
    return z.object({ count: z.number() }).parse(
      this.#database.driver.prepare(
        "SELECT COUNT(*) AS count FROM model_usage_attempt WHERE workspace_id = ? AND status = 'in-flight'",
      ).get(workspaceId),
    ).count
  }

  incrementReservedAndInsertRequestReservation(attemptId: string, scopeId: string): void {
    this.#database.driver.prepare(
      'UPDATE model_usage_control SET reserved = reserved + 1 WHERE scope_id = ?',
    ).run(scopeId)
    this.#database.driver.prepare(
      "INSERT INTO model_usage_request_reservation(attempt_id, scope_id, state) VALUES (?, ?, 'reserved')",
    ).run(attemptId, scopeId)
  }

  insertDimensionReservation(
    attemptId: string,
    scopeId: string,
    dimension: UsageDimension,
    amount: number | null,
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO model_usage_dimension_reservation(attempt_id, scope_id, dimension, amount, state)
      VALUES (?, ?, ?, ?, 'reserved')
    `).run(attemptId, scopeId, dimension, amount)
  }

  listReservedRequestScopes(attemptId: string): string[] {
    return z.array(z.object({ scope_id: z.string() })).parse(
      this.#database.driver.prepare(
        "SELECT scope_id FROM model_usage_request_reservation WHERE attempt_id = ? AND state = 'reserved'",
      ).all(attemptId),
    ).map(row => row.scope_id)
  }

  settleRequestReservation(attemptId: string, scopeId: string, dispatched: boolean): void {
    this.#database.driver.prepare(
      'UPDATE model_usage_control SET reserved = reserved - 1, used = used + ? WHERE scope_id = ?',
    ).run(dispatched ? 1 : 0, scopeId)
    this.#database.driver.prepare(
      'UPDATE model_usage_request_reservation SET state = ? WHERE attempt_id = ? AND scope_id = ?',
    ).run(dispatched ? 'used' : 'released', attemptId, scopeId)
  }

  listDimensionReservationsForAttempt(attemptId: string): DimensionReservationRow[] {
    return z.array(dimensionReservationRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT * FROM model_usage_dimension_reservation WHERE attempt_id = ?',
      ).all(attemptId),
    )
  }

  releaseDimensionReservation(attemptId: string, scopeId: string, dimension: UsageDimension): void {
    this.#database.driver.prepare(`
      UPDATE model_usage_dimension_reservation SET state = 'released'
      WHERE attempt_id = ? AND scope_id = ? AND dimension = ?
    `).run(attemptId, scopeId, dimension)
  }

  settleDimensionUsage(
    attemptId: string,
    scopeId: string,
    dimension: UsageDimension,
    nextUsed: number,
    value: number | null,
  ): void {
    this.#database.driver.prepare(
      'UPDATE model_usage_dimension SET used = ? WHERE scope_id = ? AND dimension = ?',
    ).run(nextUsed, scopeId, dimension)
    this.#database.driver.prepare(`
      UPDATE model_usage_dimension_reservation SET state = ?, amount = ?
      WHERE attempt_id = ? AND scope_id = ? AND dimension = ?
    `).run(value === null ? 'reserved' : 'used', value, attemptId, scopeId, dimension)
  }

  upsertRejection(input: {
    workspaceId: string
    code: string
    scope: 'workspace' | 'deployment'
    rejectedAt: string
    dimension: 'requests' | 'tokens' | 'cny' | null
    remaining: number | null
    required: number | null
  }): void {
    this.#database.driver.prepare(`
      INSERT INTO model_usage_control_rejection(workspace_id, code, scope, rejected_at, dimension, remaining, required)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET
        code = excluded.code,
        scope = excluded.scope,
        rejected_at = excluded.rejected_at,
        dimension = excluded.dimension,
        remaining = excluded.remaining,
        required = excluded.required
    `).run(
      input.workspaceId,
      input.code,
      input.scope,
      input.rejectedAt,
      input.dimension,
      input.remaining,
      input.required,
    )
  }

  touchDeploymentRow(): void {
    this.#database.driver.prepare(
      "UPDATE model_usage_control SET version = version WHERE scope_id = 'deployment'",
    ).run()
  }

  getPolicyRow(scope: string): PolicyRow {
    const parsed = policyRowSchema.safeParse(
      this.#database.driver.prepare('SELECT * FROM model_usage_control WHERE scope_id = ?').get(scope),
    )
    if (!parsed.success) {
      throw new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', scope === 'deployment' ? 'deployment' : 'workspace')
    }
    return parsed.data
  }

  ensureWorkspacePolicyRow(workspaceId: string): PolicyRow {
    const scope = `workspace:${workspaceId}`
    const created = this.#database.driver.prepare(
      'INSERT OR IGNORE INTO model_usage_control(scope_id) VALUES (?)',
    ).run(scope)
    if (created.changes > 0) {
      for (const dimension of DIMENSIONS) {
        this.#database.driver.prepare(
          'INSERT INTO model_usage_dimension(scope_id, dimension) VALUES (?, ?)',
        ).run(scope, dimension)
      }
    }
    return this.getPolicyRow(scope)
  }

  updateDimensionPolicy(scope: string, dimension: UsageDimension, limit: number | null, nowIso: string): void {
    this.#database.driver.prepare(`
      UPDATE model_usage_dimension
      SET limit_value = ?,
          started_at = CASE WHEN started_at IS NULL AND ? IS NOT NULL THEN ? ELSE started_at END
      WHERE scope_id = ? AND dimension = ?
    `).run(limit, limit, nowIso, scope, dimension)
  }

  updateControlPolicy(
    scope: string,
    input: {
      enabled: boolean
      requests: number | null
      automaticRetries: boolean
      nextVersion: number
      nowIso: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE model_usage_control
      SET enabled = ?,
          request_limit = ?,
          automatic_retries = ?,
          version = ?,
          requests_started_at = CASE WHEN requests_started_at IS NULL AND ? IS NOT NULL THEN ? ELSE requests_started_at END
      WHERE scope_id = ?
    `).run(
      input.enabled ? 1 : 0,
      input.requests,
      input.automaticRetries ? 1 : 0,
      input.nextVersion,
      input.requests,
      input.nowIso,
      scope,
    )
  }

  listDimensions(scope: string): DimensionRow[] {
    const rows = z.array(dimensionRowSchema).parse(
      this.#database.driver.prepare('SELECT * FROM model_usage_dimension WHERE scope_id = ?').all(scope),
    )
    if (
      rows.length !== 2
      || DIMENSIONS.some(name => !rows.some(row => row.dimension === name))
      || rows.some(row => row.started_at === null && (row.limit_value !== null || row.used !== 0))
    ) {
      throw new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', scope === 'deployment' ? 'deployment' : 'workspace')
    }
    return rows
  }

  listReservedDimensionRows(scopeId: string, dimension: UsageDimension): DimensionReservationRow[] {
    return z.array(dimensionReservationRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT * FROM model_usage_dimension_reservation
        WHERE scope_id = ? AND dimension = ? AND state = 'reserved'
      `).all(scopeId, dimension),
    )
  }
}
