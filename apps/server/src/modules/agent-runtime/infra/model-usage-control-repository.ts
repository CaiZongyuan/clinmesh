import {
  DEFAULT_BACKGROUND_SHARE_PERCENT,
  modelUsageBackgroundSharePercentSchema,
  modelUsageConcurrencyLimitSchema,
  modelUsageControlScopeSchema,
  modelUsageFeatureSchema,
  modelUsagePrioritySchema,
  modelUsageRejectionDimensionSchema,
  type ModelUsageControlScope,
  type ModelUsageFeature,
  type ModelUsagePriority,
  type ModelUsageRejectionDimension,
} from '@clinmesh/contracts/model-usage'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { ModelUsageControlError } from '../ports.ts'

const persistedCount = z.number().int().nonnegative().safe()
const tableInfoColumnSchema = z.array(z.object({ name: z.string() }))
const databasesWithFeatureQuotaSchema = new WeakSet<ClinMeshDatabase>()

const legacyPolicyRowSchema = z.object({
  scope_id: z.string(),
  enabled: z.union([z.literal(0), z.literal(1)]),
  request_limit: persistedCount.nullable(),
  automatic_retries: z.union([z.literal(0), z.literal(1)]),
  version: z.number().int().positive().safe(),
  requests_started_at: z.iso.datetime().nullable(),
  used: persistedCount,
  reserved: persistedCount,
})

const legacyRejectionRowSchema = z.object({
  code: z.string(),
  scope: modelUsageControlScopeSchema,
  rejected_at: z.string(),
  dimension: modelUsageRejectionDimensionSchema.nullable(),
  remaining: z.number().finite().nonnegative().nullable(),
  required: z.number().finite().nonnegative().nullable(),
})

export const policyRowSchema = z.object({
  scope_id: z.string(),
  scope_kind: modelUsageControlScopeSchema,
  workspace_id: z.string().nullable(),
  feature: modelUsageFeatureSchema.nullable(),
  priority: modelUsagePrioritySchema.nullable(),
  concurrency_limit: modelUsageConcurrencyLimitSchema,
  background_share_percent: modelUsageBackgroundSharePercentSchema.nullable(),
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
  scope: modelUsageControlScopeSchema,
  feature: modelUsageFeatureSchema.nullable(),
  rejected_at: z.string(),
  dimension: modelUsageRejectionDimensionSchema.nullable(),
  remaining: z.number().finite().nonnegative().nullable(),
  required: z.number().finite().nonnegative().nullable(),
})
export type RejectionRow = z.infer<typeof rejectionRowSchema>

const DIMENSIONS: readonly UsageDimension[] = ['tokens', 'cny'] as const

export function scopeKindFromScopeId(scopeId: string): ModelUsageControlScope {
  if (scopeId === 'deployment') return 'deployment'
  if (scopeId.startsWith('feature:')) return 'feature'
  return 'workspace'
}

export function featureFromScopeId(scopeId: string): ModelUsageFeature | null {
  if (!scopeId.startsWith('feature:')) return null
  const lastColon = scopeId.lastIndexOf(':')
  if (lastColon <= 'feature:'.length) return null
  const parsed = modelUsageFeatureSchema.safeParse(scopeId.slice(lastColon + 1))
  return parsed.success ? parsed.data : null
}

export function featureScopeId(workspaceId: string, feature: ModelUsageFeature): string {
  return `feature:${workspaceId}:${feature}`
}

export class ModelUsageControlRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  runTransaction<T>(work: () => T): T {
    return this.#database.driver.transaction(work)()
  }

  #hasFeatureQuotaSchema(): boolean {
    if (databasesWithFeatureQuotaSchema.has(this.#database)) return true
    const columns = tableInfoColumnSchema.parse(
      this.#database.driver.prepare('PRAGMA table_info(model_usage_control)').all(),
    )
    if (columns.some(column => column.name === 'scope_kind')) {
      databasesWithFeatureQuotaSchema.add(this.#database)
      return true
    }
    return false
  }

  getLastRejection(workspaceId: string): RejectionRow | undefined {
    if (!this.#hasFeatureQuotaSchema()) {
      const legacy = legacyRejectionRowSchema.optional().parse(
        this.#database.driver.prepare(
          'SELECT code, scope, rejected_at, dimension, remaining, required FROM model_usage_control_rejection WHERE workspace_id = ?',
        ).get(workspaceId),
      )
      return legacy === undefined ? undefined : { ...legacy, feature: null }
    }
    return rejectionRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT code, scope, feature, rejected_at, dimension, remaining, required FROM model_usage_control_rejection WHERE workspace_id = ?',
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

  countInFlightAttemptsForFeature(
    workspaceId: string,
    feature: ModelUsageFeature,
    excludeAttemptId?: string,
  ): number {
    if (excludeAttemptId !== undefined) {
      return z.object({ count: z.number() }).parse(
        this.#database.driver.prepare(`
          SELECT COUNT(*) AS count
          FROM model_usage_attempt
          WHERE workspace_id = ? AND feature = ? AND status = 'in-flight' AND attempt_id <> ?
        `).get(workspaceId, feature, excludeAttemptId),
      ).count
    }
    return z.object({ count: z.number() }).parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count
        FROM model_usage_attempt
        WHERE workspace_id = ? AND feature = ? AND status = 'in-flight'
      `).get(workspaceId, feature),
    ).count
  }

  countInFlightAttemptsByFeature(workspaceId: string, excludeAttemptId?: string): Map<ModelUsageFeature, number> {
    const rows = z.array(z.object({
      feature: modelUsageFeatureSchema,
      count: z.number().int().nonnegative(),
    })).parse(
      excludeAttemptId === undefined
        ? this.#database.driver.prepare(`
            SELECT feature, COUNT(*) AS count
            FROM model_usage_attempt
            WHERE workspace_id = ? AND status = 'in-flight'
            GROUP BY feature
          `).all(workspaceId)
        : this.#database.driver.prepare(`
            SELECT feature, COUNT(*) AS count
            FROM model_usage_attempt
            WHERE workspace_id = ? AND status = 'in-flight' AND attempt_id <> ?
            GROUP BY feature
          `).all(workspaceId, excludeAttemptId),
    )
    return new Map(rows.map(row => [row.feature, row.count] as const))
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
    scope: ModelUsageControlScope
    feature: ModelUsageFeature | null
    rejectedAt: string
    dimension: ModelUsageRejectionDimension | null
    remaining: number | null
    required: number | null
  }): void {
    if (!this.#hasFeatureQuotaSchema()) {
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
      return
    }
    this.#database.driver.prepare(`
      INSERT INTO model_usage_control_rejection(workspace_id, code, scope, feature, rejected_at, dimension, remaining, required)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET
        code = excluded.code,
        scope = excluded.scope,
        feature = excluded.feature,
        rejected_at = excluded.rejected_at,
        dimension = excluded.dimension,
        remaining = excluded.remaining,
        required = excluded.required
    `).run(
      input.workspaceId,
      input.code,
      input.scope,
      input.feature,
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
    const raw = this.#database.driver.prepare('SELECT * FROM model_usage_control WHERE scope_id = ?').get(scope)
    if (!this.#hasFeatureQuotaSchema()) {
      const legacy = legacyPolicyRowSchema.safeParse(raw)
      if (!legacy.success) {
        throw new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', scopeKindFromScopeId(scope), {
          feature: featureFromScopeId(scope),
        })
      }
      return {
        ...legacy.data,
        scope_kind: scopeKindFromScopeId(scope),
        workspace_id: scope.startsWith('workspace:') ? scope.slice('workspace:'.length) : null,
        feature: null,
        priority: null,
        concurrency_limit: null,
        background_share_percent: DEFAULT_BACKGROUND_SHARE_PERCENT,
      }
    }
    const parsed = policyRowSchema.safeParse(raw)
    if (!parsed.success) {
      throw new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', scopeKindFromScopeId(scope), {
        feature: featureFromScopeId(scope),
      })
    }
    return parsed.data
  }

  findFeaturePolicyRow(workspaceId: string, feature: ModelUsageFeature): PolicyRow | undefined {
    if (!this.#hasFeatureQuotaSchema()) return undefined
    const scope = featureScopeId(workspaceId, feature)
    const raw = this.#database.driver.prepare('SELECT * FROM model_usage_control WHERE scope_id = ?').get(scope)
    if (raw === undefined) return undefined
    const parsed = policyRowSchema.safeParse(raw)
    if (!parsed.success) {
      throw new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', 'feature', { feature })
    }
    return parsed.data
  }

  listFeaturePolicyRows(workspaceId: string): PolicyRow[] {
    if (!this.#hasFeatureQuotaSchema()) return []
    const rows = this.#database.driver.prepare(`
      SELECT * FROM model_usage_control
      WHERE workspace_id = ? AND scope_kind = 'feature'
      ORDER BY feature
    `).all(workspaceId)
    return rows.map((raw) => {
      const parsed = policyRowSchema.safeParse(raw)
      if (!parsed.success) {
        throw new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', 'workspace')
      }
      return parsed.data
    })
  }

  ensureWorkspacePolicyRow(workspaceId: string): PolicyRow {
    const scope = `workspace:${workspaceId}`
    const created = this.#hasFeatureQuotaSchema()
      ? this.#database.driver.prepare(`
          INSERT OR IGNORE INTO model_usage_control(
            scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent
          ) VALUES (?, 'workspace', ?, NULL, NULL, NULL, ?)
        `).run(scope, workspaceId, DEFAULT_BACKGROUND_SHARE_PERCENT)
      : this.#database.driver.prepare(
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

  createFeaturePolicyRow(input: {
    workspaceId: string
    feature: ModelUsageFeature
    priority: ModelUsagePriority
    enabled: boolean
    requests: number | null
    concurrencyLimit: number | null
    nowIso: string
  }): PolicyRow {
    const scope = featureScopeId(input.workspaceId, input.feature)
    this.#database.driver.prepare(`
      INSERT INTO model_usage_control(
        scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent,
        enabled, request_limit, automatic_retries, version, requests_started_at, used, reserved
      ) VALUES (?, 'feature', ?, ?, ?, ?, NULL, ?, ?, 1, 1, ?, 0, 0)
    `).run(
      scope,
      input.workspaceId,
      input.feature,
      input.priority,
      input.concurrencyLimit,
      input.enabled ? 1 : 0,
      input.requests,
      input.requests === null ? null : input.nowIso,
    )
    for (const dimension of DIMENSIONS) {
      this.#database.driver.prepare(
        'INSERT INTO model_usage_dimension(scope_id, dimension) VALUES (?, ?)',
      ).run(scope, dimension)
    }
    return this.getPolicyRow(scope)
  }

  updateFeaturePolicy(
    scope: string,
    input: {
      priority: ModelUsagePriority
      enabled: boolean
      requests: number | null
      concurrencyLimit: number | null
      nextVersion: number
      nowIso: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE model_usage_control
      SET priority = ?,
          enabled = ?,
          request_limit = ?,
          concurrency_limit = ?,
          version = ?,
          requests_started_at = CASE WHEN requests_started_at IS NULL AND ? IS NOT NULL THEN ? ELSE requests_started_at END
      WHERE scope_id = ?
    `).run(
      input.priority,
      input.enabled ? 1 : 0,
      input.requests,
      input.concurrencyLimit,
      input.nextVersion,
      input.requests,
      input.nowIso,
      scope,
    )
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
      backgroundSharePercent: number
      nextVersion: number
      nowIso: string
    },
  ): void {
    if (!this.#hasFeatureQuotaSchema()) {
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
      return
    }
    this.#database.driver.prepare(`
      UPDATE model_usage_control
      SET enabled = ?,
          request_limit = ?,
          automatic_retries = ?,
          background_share_percent = ?,
          version = ?,
          requests_started_at = CASE WHEN requests_started_at IS NULL AND ? IS NOT NULL THEN ? ELSE requests_started_at END
      WHERE scope_id = ?
    `).run(
      input.enabled ? 1 : 0,
      input.requests,
      input.automaticRetries ? 1 : 0,
      input.backgroundSharePercent,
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
      throw new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', scopeKindFromScopeId(scope), {
        feature: featureFromScopeId(scope),
      })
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
