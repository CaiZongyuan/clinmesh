import { modelPricingDecimalMicro } from '@clinmesh/contracts/model-pricing'
import {
  modelUsageControlSchema,
  modelUsagePolicyConfigSchema,
  type ModelUsageControlUpdate,
  type ModelUsageOutcome,
  type ModelUsagePolicyConfig,
} from '@clinmesh/contracts/model-usage'
import { z } from 'zod'
import type { ActorContext, ClinMeshDatabase, CommandExecutor } from '../../../kernel/index.ts'
import {
  ModelUsageControlRepository,
  type DimensionRow,
  type PolicyRow,
  type UsageDimension,
} from '../infra/model-usage-control-repository.ts'
import {
  ModelUsageControlError,
  ModelUsagePolicyError,
  modelUsageControlFailure,
} from '../ports.ts'

export { ModelUsageControlError, ModelUsagePolicyError, modelUsageControlFailure }

const persistedCount = z.number().int().nonnegative().safe()
const internalControlSchema = modelUsageControlSchema.extend({ deployment: modelUsageControlSchema.shape.workspace })
type DimensionValues = { tokens: number | null; cny: number | null }
const dimensionValues = z.object({ tokens: persistedCount.nullable(), cny: persistedCount.nullable() }).strict()
const dimensions: readonly UsageDimension[] = ['tokens', 'cny'] as const
const maximumCount = BigInt(Number.MAX_SAFE_INTEGER)
const externalValue = (dimension: UsageDimension, value: number | null) =>
  value === null ? null : dimension === 'cny' ? value / 1_000_000 : value

/** Persistent budgets have a lifecycle independent of attempt retention and Epochs. */
export class ModelUsageControl {
  readonly #repo: ModelUsageControlRepository
  readonly #commands: CommandExecutor
  readonly #active = new Map<AbortController, string>()
  readonly #listeners = new Set<() => void>()
  #waitingCount: (workspaceId: string) => number = () => 0

  constructor(
    database: ClinMeshDatabase,
    commands: CommandExecutor,
    deployment: ModelUsagePolicyConfig = { enabled: true, requests: null, automaticRetries: true },
  ) {
    this.#repo = new ModelUsageControlRepository(database)
    this.#commands = commands
    const config = modelUsagePolicyConfigSchema.parse(deployment)
    this.#atomic('deployment', () => this.#writePolicy('deployment', { ...config, tokens: config.tokens ?? null, cny: config.cny ?? null }, false))
  }

  setWaitingCount(read: (workspaceId: string) => number): void {
    this.#waitingCount = read
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  read(workspaceId: string) {
    return this.#atomic('workspace', () => {
      const workspace = this.#scope(this.#repo.ensureWorkspacePolicyRow(workspaceId))
      const deployment = this.#scope(this.#repo.getPolicyRow('deployment'))
      const last = this.#repo.getLastRejection(workspaceId)
      const inFlight = this.#repo.countInFlightAttempts(workspaceId)
      return internalControlSchema.parse({
        workspace,
        deployment,
        effective: {
          enabled: workspace.enabled && deployment.enabled,
          automaticRetries: workspace.automaticRetries && deployment.automaticRetries,
        },
        waiting: this.#waitingCount(workspaceId),
        inFlight,
        lastRejection: last === undefined
          ? null
          : {
              code: last.code,
              scope: last.scope,
              at: last.rejected_at,
              dimension: last.dimension,
              remaining: last.remaining,
              required: last.required,
            },
      })
    })
  }

  update(context: ActorContext, input: ModelUsageControlUpdate, idempotencyKey: string) {
    if (context.roleCode !== 'administrator') throw new ModelUsagePolicyError('ROLE_NOT_ALLOWED', 403)
    const result = this.#commands.execute({
      context,
      contextRequirement: 'current',
      idempotencyScope: 'workspace',
      dataSchema: modelUsageControlSchema,
      expectedVersions: {},
      idempotencyKey,
      input,
      operation: 'model-usage.control.update',
    }, () => {
      const current = this.#repo.ensureWorkspacePolicyRow(context.workspaceId)
      if (current.version !== input.expectedVersion) throw new ModelUsagePolicyError('EXPECTED_VERSION_CONFLICT', 409)
      this.#writePolicy(current.scope_id, input, true)
      return { data: this.read(context.workspaceId), effects: [] }
    }).data
    this.#cancelDisabled()
    for (const listener of this.#listeners) {
      try {
        listener()
      } catch {
        // Durable waiters are also polled.
      }
    }
    return result
  }

  #checkAdmission(
    rows: readonly PolicyRow[],
    workspaceId: string,
    kind: string,
    bounds: DimensionValues,
    manualRetry: boolean,
  ): void {
    dimensionValues.parse(bounds)
    for (const [index, row] of rows.entries()) {
      const scope = index === 0 ? 'deployment' : 'workspace'
      if (!row.enabled) throw new ModelUsageControlError('MODEL_DISABLED', scope)
      if (kind !== 'initial' && !manualRetry && !row.automatic_retries) {
        throw new ModelUsageControlError('MODEL_RETRY_DISABLED', scope)
      }
      const occupied = this.#sum(row.used, row.reserved)
      if (row.request_limit !== null && occupied >= row.request_limit) {
        throw new ModelUsageControlError('MODEL_REQUEST_LIMIT', scope, 'requests', Math.max(0, row.request_limit - occupied), 1)
      }
      for (const dimension of this.#repo.listDimensions(row.scope_id)) {
        const summary = this.#dimensionSummary(dimension)
        const bound = bounds[dimension.dimension]
        if (dimension.limit_value !== null) {
          const remaining = Math.max(0, dimension.limit_value - this.#sum(dimension.used, summary.reserved))
          if (bound === null || summary.unknown > 0) {
            throw new ModelUsageControlError(
              'MODEL_METERING_UNAVAILABLE',
              scope,
              dimension.dimension,
              externalValue(dimension.dimension, remaining),
              externalValue(dimension.dimension, bound),
              this.recoveryState(workspaceId),
            )
          }
          if (bound > remaining) {
            throw new ModelUsageControlError(
              dimension.dimension === 'tokens' ? 'MODEL_TOKEN_LIMIT' : 'MODEL_CNY_LIMIT',
              scope,
              dimension.dimension,
              externalValue(dimension.dimension, remaining),
              externalValue(dimension.dimension, bound),
              this.recoveryState(workspaceId),
            )
          }
        }
        if (dimension.started_at !== null && bound !== null) this.#sum(dimension.used, summary.reserved, bound)
      }
    }
  }

  assertAdmissible(
    workspaceId: string,
    kind: string,
    bounds: DimensionValues = { tokens: null, cny: null },
    manualRetry = false,
  ): void {
    this.#atomic('workspace', () => {
      const rows = [this.#repo.getPolicyRow('deployment'), this.#repo.ensureWorkspacePolicyRow(workspaceId)]
      this.#checkAdmission(rows, workspaceId, kind, bounds, manualRetry)
    })
  }

  reserve(
    workspaceId: string,
    attemptId: string,
    kind: string,
    bounds: DimensionValues = { tokens: null, cny: null },
    manualRetry = false,
  ): void {
    this.#atomic('workspace', () => {
      const rows = [this.#repo.getPolicyRow('deployment'), this.#repo.ensureWorkspacePolicyRow(workspaceId)]
      this.#checkAdmission(rows, workspaceId, kind, bounds, manualRetry)
      for (const row of rows) {
        if (row.requests_started_at !== null) {
          this.#sum(row.used, row.reserved, 1)
          this.#repo.incrementReservedAndInsertRequestReservation(attemptId, row.scope_id)
        }
        for (const dimension of this.#repo.listDimensions(row.scope_id)) {
          if (dimension.started_at === null) continue
          this.#repo.insertDimensionReservation(attemptId, row.scope_id, dimension.dimension, bounds[dimension.dimension])
        }
      }
    })
  }

  settle(attemptId: string, dispatch: ModelUsageOutcome['dispatch']): void {
    if (dispatch !== 'dispatched' && dispatch !== 'not-dispatched') return
    this.#atomic('workspace', () => {
      const scopes = this.#repo.listReservedRequestScopes(attemptId)
      for (const scopeId of scopes) {
        const policy = this.#repo.getPolicyRow(scopeId)
        if (policy.reserved === 0) {
          throw new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', scopeId === 'deployment' ? 'deployment' : 'workspace')
        }
        this.#sum(policy.used, dispatch === 'dispatched' ? 1 : 0)
        this.#repo.settleRequestReservation(attemptId, scopeId, dispatch === 'dispatched')
      }
    })
  }

  settleDimensions(attemptId: string, values: DimensionValues, notDispatched: boolean, replaceKnown = false): void {
    this.#atomic('workspace', () => {
      dimensionValues.parse(values)
      const reservations = this.#repo.listDimensionReservationsForAttempt(attemptId)
      for (const reservation of reservations) {
        const value = values[reservation.dimension]
        if (reservation.state === 'used') {
          if (notDispatched) throw new ModelUsagePolicyError('MODEL_USAGE_CORRECTION_INVALID', 409)
          if (value === reservation.amount || (value === null && !replaceKnown)) continue
          if (!replaceKnown) throw new ModelUsagePolicyError('MODEL_USAGE_CORRECTION_INVALID', 409)
        }
        if (reservation.state === 'released') {
          if (!notDispatched && value !== null && value !== 0) {
            throw new ModelUsagePolicyError('MODEL_USAGE_CORRECTION_INVALID', 409)
          }
          continue
        }
        if (notDispatched) {
          this.#repo.releaseDimensionReservation(attemptId, reservation.scope_id, reservation.dimension)
        } else if (value !== null || reservation.state === 'used') {
          const dimension = this.#repo.listDimensions(reservation.scope_id).find(row => row.dimension === reservation.dimension)!
          const previous = reservation.state === 'used' ? persistedCount.parse(reservation.amount) : 0
          // Incomplete late evidence restores unknown occupancy instead of declaring zero consumption.
          const used = this.#sum(persistedCount.parse(dimension.used - previous), value ?? 0)
          this.#repo.settleDimensionUsage(attemptId, reservation.scope_id, reservation.dimension, used, value)
        }
      }
    })
  }

  reject(workspaceId: string, error: ModelUsageControlError): void {
    try {
      this.#repo.upsertRejection({
        workspaceId,
        code: error.code,
        scope: error.scope,
        rejectedAt: new Date().toISOString(),
        dimension: error.dimension,
        remaining: error.remaining,
        required: error.required,
      })
    } catch {
      // An unavailable ledger cannot persist its own failure.
    }
  }

  automaticRetries(workspaceId: string): boolean {
    return this.#atomic('workspace', () => Boolean(
      this.#repo.ensureWorkspacePolicyRow(workspaceId).automatic_retries
      && this.#repo.getPolicyRow('deployment').automatic_retries,
    ))
  }

  recoveryState(workspaceId: string): string {
    return this.#atomic('workspace', () => JSON.stringify([
      this.#scope(this.#repo.ensureWorkspacePolicyRow(workspaceId)),
      this.#scope(this.#repo.getPolicyRow('deployment')),
    ]))
  }

  canDispatch(workspaceId: string): boolean {
    try {
      return this.#repo.runTransaction(() => {
        this.#repo.touchDeploymentRow()
        return [this.#repo.ensureWorkspacePolicyRow(workspaceId), this.#repo.getPolicyRow('deployment')].every(row =>
          row.enabled && (row.request_limit === null || this.#sum(row.used, row.reserved) < row.request_limit),
        )
      })
    } catch {
      return false
    }
  }

  async run<T>(workspaceId: string, signal: AbortSignal | undefined, invoke: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    this.#active.set(controller, workspaceId)
    try {
      return await invoke(signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]))
    } finally {
      this.#active.delete(controller)
    }
  }

  #cancelDisabled(): void {
    for (const [controller, workspaceId] of this.#active) {
      if (!this.#repo.ensureWorkspacePolicyRow(workspaceId).enabled || !this.#repo.getPolicyRow('deployment').enabled) {
        controller.abort(new ModelUsageControlError('MODEL_DISABLED', 'workspace'))
      }
    }
  }

  #scope(row: PolicyRow) {
    const [tokens, cny] = dimensions.map(name => {
      const dimension = this.#repo.listDimensions(row.scope_id).find(entry => entry.dimension === name)!
      const summary = this.#dimensionSummary(dimension)
      return {
        limit: externalValue(name, dimension.limit_value),
        startedAt: dimension.started_at,
        used: externalValue(name, dimension.used)!,
        reserved: externalValue(name, summary.reserved)!,
        unknown: summary.unknown,
        remaining: dimension.limit_value === null || summary.unknown > 0
          ? null
          : externalValue(name, Math.max(0, dimension.limit_value - this.#sum(dimension.used, summary.reserved))),
      }
    })
    return {
      enabled: Boolean(row.enabled),
      requests: row.request_limit,
      automaticRetries: Boolean(row.automatic_retries),
      version: row.version,
      requestsStartedAt: row.requests_started_at,
      used: row.used,
      reserved: row.reserved,
      remaining: row.request_limit === null ? null : Math.max(0, row.request_limit - this.#sum(row.used, row.reserved)),
      tokens: tokens!.limit,
      tokensStartedAt: tokens!.startedAt,
      tokensUsed: tokens!.used,
      tokensReserved: tokens!.reserved,
      tokensRemaining: tokens!.remaining,
      tokensUnknownReservations: tokens!.unknown,
      cny: cny!.limit,
      cnyStartedAt: cny!.startedAt,
      cnyUsed: cny!.used,
      cnyReserved: cny!.reserved,
      cnyRemaining: cny!.remaining,
      cnyUnknownReservations: cny!.unknown,
    }
  }

  #writePolicy(scope: string, input: ModelUsagePolicyConfig, bump: boolean): void {
    const current = this.#repo.getPolicyRow(scope)
    let changed = Boolean(current.enabled) !== input.enabled
      || current.request_limit !== input.requests
      || Boolean(current.automatic_retries) !== input.automaticRetries
    const nowIso = new Date().toISOString()
    for (const dimension of this.#repo.listDimensions(scope)) {
      const value = input[dimension.dimension]
      if (value === undefined) continue
      const limit = value === null ? null : dimension.dimension === 'cny' ? Number(modelPricingDecimalMicro(value)) : value
      persistedCount.nullable().parse(limit)
      changed ||= dimension.limit_value !== limit
      this.#repo.updateDimensionPolicy(scope, dimension.dimension, limit, nowIso)
    }
    const nextVersion = this.#sum(current.version, bump || changed ? 1 : 0)
    this.#repo.updateControlPolicy(scope, {
      enabled: input.enabled,
      requests: input.requests,
      automaticRetries: input.automaticRetries,
      nextVersion,
      nowIso,
    })
  }

  #dimensionSummary(row: DimensionRow): { reserved: number; unknown: number } {
    const reservations = this.#repo.listReservedDimensionRows(row.scope_id, row.dimension)
    return {
      reserved: reservations.reduce((reserved, reservation) => this.#sum(reserved, reservation.amount ?? 0), 0),
      unknown: reservations.filter(reservation => reservation.amount === null).length,
    }
  }

  #sum(...values: number[]): number {
    const sum = values.reduce((total, value) => total + BigInt(persistedCount.parse(value)), 0n)
    if (sum > maximumCount) throw new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', 'workspace')
    return Number(sum)
  }

  #atomic<T>(scope: 'workspace' | 'deployment', work: () => T): T {
    try {
      return this.#repo.runTransaction(work)
    } catch (error) {
      if (error instanceof ModelUsageControlError || error instanceof ModelUsagePolicyError) throw error
      throw new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', scope)
    }
  }
}
