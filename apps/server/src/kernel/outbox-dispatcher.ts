import type { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import {
  type OutboxClaim,
  type OutboxCompletion,
  type OutboxEventView,
  OutboxRepository,
} from '../infrastructure/sqlite/outbox-repository.ts'
import type { ClinMeshTelemetry } from './telemetry.ts'

export interface OutboxHandlerInput {
  attempt: number
  correlationId: string
  epoch: string
  eventId: string
  payload: unknown
  scenarioRunId: string
  workspaceId: string
}

export interface OutboxHandlerResult {
  status: OutboxCompletion
  /**
   * Optional missing-consumer audit metadata emitted atomically inside
   * `OutboxRepository.complete()`'s `BEGIN IMMEDIATE` transaction when a
   * multi-purpose handler acknowledges an event whose optional downstream
   * consumer module is disabled.
   */
  readonly missingConsumerAudit?: {
    readonly strategy: OutboxMissingConsumerStrategy
    readonly consumerModuleId: string
    readonly externalPortKey?: string
    readonly outcome: 'routed-external' | 'acknowledged-ignored'
    readonly reason: string
  } | undefined
}

export type OutboxHandler = (input: OutboxHandlerInput) => Promise<OutboxHandlerResult>

export type OutboxMissingConsumerStrategy =
  | 'route-to-external-port'
  | 'ack-and-audit-ignored'

export interface OutboxMissingConsumerPolicy {
  readonly kind: string
  readonly ownerModuleId?: string
  readonly consumerModuleId: string
  readonly strategy: OutboxMissingConsumerStrategy
  readonly externalPortKey?: string
  readonly reason: string
}

export interface OutboxMissingConsumerAuditEvent {
  readonly eventId: string
  readonly kind: string
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
  readonly correlationId: string
  readonly strategy: OutboxMissingConsumerStrategy
  readonly consumerModuleId: string
  readonly externalPortKey?: string
  readonly outcome: 'routed-external' | 'acknowledged-ignored'
  readonly reason: string
}

export interface TypedOutboxHandlerInput<Payload> extends Omit<OutboxHandlerInput, 'payload'> {
  readonly payload: Payload
}

export type TypedOutboxHandler<Payload> = (
  input: TypedOutboxHandlerInput<Payload>,
) => Promise<OutboxHandlerResult>

export interface RegisterOutboxHandlerOptions<Payload> {
  readonly kind: string
  readonly schema: z.ZodType<Payload>
  readonly ownerModuleId?: string
  readonly handler: TypedOutboxHandler<Payload>
}

export class OutboxHandlerRegistryError extends Error {
  readonly code:
    | 'OUTBOX_HANDLER_ALREADY_REGISTERED'
    | 'OUTBOX_PAYLOAD_INVALID'
    | 'OUTBOX_POLICY_CONFLICT'
  readonly kind: string

  constructor(
    code:
      | 'OUTBOX_HANDLER_ALREADY_REGISTERED'
      | 'OUTBOX_PAYLOAD_INVALID'
      | 'OUTBOX_POLICY_CONFLICT',
    kind: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'OutboxHandlerRegistryError'
    this.code = code
    this.kind = kind
  }
}

interface StoredOutboxHandlerEntry {
  readonly kind: string
  readonly ownerModuleId?: string
  readonly handler: OutboxHandler
}

export interface CreateRegistryOutboxDispatcherOptions {
  readonly leaseDurationMs: number
  readonly leaseOwner: string
  readonly maxAttempts?: number
  readonly maxRetryDelayMs?: number
  readonly now?: () => Date
  readonly onMissingConsumerAudit?: (event: OutboxMissingConsumerAuditEvent) => void
  readonly retryDelayMs?: number
  readonly telemetry?: ClinMeshTelemetry
}

export class OutboxHandlerRegistry {
  readonly #entries = new Map<string, StoredOutboxHandlerEntry>()
  readonly #policies = new Map<string, OutboxMissingConsumerPolicy>()
  readonly #externalRouteHandlers = new Map<string, OutboxHandler>()

  register<Payload>(options: RegisterOutboxHandlerOptions<Payload>): () => void {
    const kind = options.kind.trim()
    if (kind.length === 0) {
      throw new Error('Outbox handler kind must be a non-empty string')
    }
    if (this.#entries.has(kind)) {
      throw new OutboxHandlerRegistryError(
        'OUTBOX_HANDLER_ALREADY_REGISTERED',
        kind,
        `Outbox handler for kind "${kind}" is already registered`,
      )
    }

    const wrapped: OutboxHandler = async (rawInput) => {
      const parsed = options.schema.safeParse(rawInput.payload)
      if (!parsed.success) {
        throw new OutboxHandlerRegistryError(
          'OUTBOX_PAYLOAD_INVALID',
          kind,
          `Invalid outbox payload for kind "${kind}": ${parsed.error.message}`,
          { cause: parsed.error },
        )
      }
      return options.handler({
        ...rawInput,
        payload: parsed.data,
      })
    }

    this.#entries.set(kind, {
      kind,
      ...(options.ownerModuleId === undefined ? {} : { ownerModuleId: options.ownerModuleId }),
      handler: wrapped,
    })

    return () => {
      if (this.#entries.get(kind)?.handler === wrapped) {
        this.#entries.delete(kind)
      }
    }
  }

  /**
   * Declares the explicit missing-consumer policy for an Outbox event kind when
   * its downstream subscribing module is disabled. Identical re-declarations are
   * idempotent; conflicting declarations fail closed.
   */
  declareMissingConsumerPolicy(policy: OutboxMissingConsumerPolicy): void {
    const kind = policy.kind.trim()
    if (kind.length === 0) {
      throw new Error('Outbox missing-consumer policy kind must be a non-empty string')
    }
    if (policy.strategy === 'route-to-external-port' && (policy.externalPortKey === undefined || policy.externalPortKey.trim().length === 0)) {
      throw new OutboxHandlerRegistryError(
        'OUTBOX_POLICY_CONFLICT',
        kind,
        `Outbox missing-consumer policy "${kind}" with strategy "route-to-external-port" must declare externalPortKey`,
      )
    }
    const existing = this.#policies.get(kind)
    if (existing !== undefined) {
      if (
        existing.strategy !== policy.strategy
        || existing.consumerModuleId !== policy.consumerModuleId
        || existing.externalPortKey !== policy.externalPortKey
      ) {
        throw new OutboxHandlerRegistryError(
          'OUTBOX_POLICY_CONFLICT',
          kind,
          `Conflicting missing-consumer policy already declared for outbox kind "${kind}"`,
        )
      }
      return
    }
    this.#policies.set(kind, Object.freeze({ ...policy, kind }))
  }

  declareMissingConsumerPolicies(policies: readonly OutboxMissingConsumerPolicy[]): void {
    for (const policy of policies) {
      this.declareMissingConsumerPolicy(policy)
    }
  }

  getMissingConsumerPolicy(kind: string): OutboxMissingConsumerPolicy | undefined {
    return this.#policies.get(kind)
  }

  listMissingConsumerPolicies(): readonly OutboxMissingConsumerPolicy[] {
    return [...this.#policies.values()].toSorted((left, right) => left.kind.localeCompare(right.kind))
  }

  /**
   * Registers an external route handler (keyed by capability `externalPortKey`
   * or exact event `kind`) used when a missing-consumer policy specifies
   * `'route-to-external-port'`.
   */
  registerExternalRouteHandler(portKeyOrKind: string, handler: OutboxHandler): () => void {
    const key = portKeyOrKind.trim()
    if (key.length === 0) {
      throw new Error('External outbox route key must be a non-empty string')
    }
    this.#externalRouteHandlers.set(key, handler)
    return () => {
      if (this.#externalRouteHandlers.get(key) === handler) {
        this.#externalRouteHandlers.delete(key)
      }
    }
  }

  getExternalRouteHandler(portKeyOrKind: string): OutboxHandler | undefined {
    return this.#externalRouteHandlers.get(portKeyOrKind)
  }

  has(kind: string): boolean {
    return this.#entries.has(kind)
  }

  getHandler(kind: string): OutboxHandler | undefined {
    return this.#entries.get(kind)?.handler
  }

  getOwner(kind: string): string | undefined {
    return this.#entries.get(kind)?.ownerModuleId
  }

  unregister(kind: string): boolean {
    return this.#entries.delete(kind)
  }

  unregisterByModule(ownerModuleId: string): number {
    let removed = 0
    for (const [kind, entry] of this.#entries) {
      if (entry.ownerModuleId === ownerModuleId) {
        this.#entries.delete(kind)
        removed += 1
      }
    }
    return removed
  }

  listKinds(): string[] {
    return [...this.#entries.keys()].toSorted()
  }

  toRecord(): Record<string, OutboxHandler> {
    const record: Record<string, OutboxHandler> = {}
    for (const [kind, entry] of this.#entries) {
      record[kind] = entry.handler
    }
    return record
  }

  createDispatcher(
    database: ClinMeshDatabase,
    options: CreateRegistryOutboxDispatcherOptions,
  ): OutboxDispatcher {
    return new OutboxDispatcher(database, {
      ...options,
      handlers: this.toRecord(),
      missingConsumerPolicyLookup: kind => this.getMissingConsumerPolicy(kind),
      externalRouteHandlerLookup: key => this.getExternalRouteHandler(key),
    })
  }

  clear(): void {
    this.#entries.clear()
    this.#policies.clear()
    this.#externalRouteHandlers.clear()
  }
}

export interface OutboxDispatcherOptions {
  handlers: Record<string, OutboxHandler>
  leaseDurationMs: number
  leaseOwner: string
  maxAttempts?: number
  maxRetryDelayMs?: number
  missingConsumerPolicyLookup?: (kind: string) => OutboxMissingConsumerPolicy | undefined
  externalRouteHandlerLookup?: (portKeyOrKind: string) => OutboxHandler | undefined
  now?: () => Date
  onMissingConsumerAudit?: (event: OutboxMissingConsumerAuditEvent) => void
  retryDelayMs?: number
  telemetry?: ClinMeshTelemetry
}

export class OutboxDispatcher {
  readonly #completed = new Set<(event: OutboxEventView) => void>()

  onCompleted(listener: (event: OutboxEventView) => void): () => void {
    this.#completed.add(listener)
    return () => { this.#completed.delete(listener) }
  }

  readonly #handlers: Record<string, OutboxHandler>
  readonly #leaseDurationMs: number
  readonly #leaseOwner: string
  readonly #maxAttempts: number
  readonly #maxRetryDelayMs: number
  readonly #missingConsumerPolicyLookup: ((kind: string) => OutboxMissingConsumerPolicy | undefined) | undefined
  readonly #externalRouteHandlerLookup: ((portKeyOrKind: string) => OutboxHandler | undefined) | undefined
  readonly #now: () => Date
  readonly #onMissingConsumerAudit: ((event: OutboxMissingConsumerAuditEvent) => void) | undefined
  readonly #outbox: OutboxRepository
  readonly #retryDelayMs: number
  readonly #telemetry: ClinMeshTelemetry | undefined

  constructor(database: ClinMeshDatabase, options: OutboxDispatcherOptions) {
    this.#handlers = options.handlers
    this.#leaseDurationMs = options.leaseDurationMs
    this.#leaseOwner = options.leaseOwner
    this.#maxAttempts = options.maxAttempts ?? 3
    this.#maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000
    this.#missingConsumerPolicyLookup = options.missingConsumerPolicyLookup
    this.#externalRouteHandlerLookup = options.externalRouteHandlerLookup
    this.#now = options.now ?? (() => new Date())
    this.#onMissingConsumerAudit = options.onMissingConsumerAudit
    this.#outbox = new OutboxRepository(database)
    this.#retryDelayMs = options.retryDelayMs ?? 1_000
    this.#telemetry = options.telemetry
  }

  claimNext(filter: { kinds?: readonly string[]; excludedKinds?: readonly string[] } = {}): OutboxClaim | undefined {
    return this.#outbox.claimNext({
      leaseDurationMs: this.#leaseDurationMs,
      leaseOwner: this.#leaseOwner,
      now: this.#now(),
      ...filter,
    })
  }

  async dispatchOnce(filter: { kinds?: readonly string[]; excludedKinds?: readonly string[] } = {}): Promise<OutboxEventView | undefined> {
    const claim = this.claimNext(filter)
    if (claim === undefined) return undefined
    if (this.#telemetry === undefined) {
      return this.#dispatchClaimed(claim)
    }
    return this.#telemetry.runOutboxSpan(
      {
        kind: claim.kind,
        eventId: claim.eventId,
        attempt: claim.attempt,
        correlationId: claim.correlationId,
        workspaceId: claim.workspaceId,
        epoch: claim.epoch,
      },
      async (recordStatus) => {
        const result = await this.#dispatchClaimed(claim)
        recordStatus(result.status)
        return result
      },
    )
  }

  async #dispatchClaimed(claim: OutboxClaim): Promise<OutboxEventView> {
    const input: OutboxHandlerInput = {
      attempt: claim.attempt,
      correlationId: claim.correlationId,
      epoch: claim.epoch,
      eventId: claim.eventId,
      payload: claim.payload,
      scenarioRunId: claim.scenarioRunId,
      workspaceId: claim.workspaceId,
    }
    const handler = this.#handlers[claim.kind]
    let completion: OutboxHandlerResult
    let pendingMissingConsumerAudit: OutboxMissingConsumerAuditEvent | undefined
    if (handler !== undefined) {
      completion = await handler(input).catch(() => ({ status: 'retryable-failed' as const }))
      if (completion.status === 'completed' && completion.missingConsumerAudit !== undefined) {
        pendingMissingConsumerAudit = {
          eventId: claim.eventId,
          kind: claim.kind,
          workspaceId: claim.workspaceId,
          epoch: claim.epoch,
          scenarioRunId: claim.scenarioRunId,
          correlationId: claim.correlationId,
          strategy: completion.missingConsumerAudit.strategy,
          consumerModuleId: completion.missingConsumerAudit.consumerModuleId,
          ...(completion.missingConsumerAudit.externalPortKey === undefined
            ? {}
            : { externalPortKey: completion.missingConsumerAudit.externalPortKey }),
          outcome: completion.missingConsumerAudit.outcome,
          reason: completion.missingConsumerAudit.reason,
        }
      }
    } else {
      const policy = this.#missingConsumerPolicyLookup?.(claim.kind)
      if (policy === undefined) {
        completion = { status: 'retryable-failed' as const }
      } else if (policy.strategy === 'route-to-external-port') {
        const externalHandler = this.#externalRouteHandlerLookup?.(claim.kind)
          ?? (policy.externalPortKey === undefined ? undefined : this.#externalRouteHandlerLookup?.(policy.externalPortKey))
        if (externalHandler !== undefined) {
          completion = await externalHandler(input).catch(() => ({ status: 'retryable-failed' as const }))
          if (completion.status === 'completed') {
            pendingMissingConsumerAudit = {
              eventId: claim.eventId,
              kind: claim.kind,
              workspaceId: claim.workspaceId,
              epoch: claim.epoch,
              scenarioRunId: claim.scenarioRunId,
              correlationId: claim.correlationId,
              strategy: policy.strategy,
              consumerModuleId: policy.consumerModuleId,
              ...(policy.externalPortKey === undefined ? {} : { externalPortKey: policy.externalPortKey }),
              outcome: 'routed-external',
              reason: policy.reason,
            }
          }
        } else {
          pendingMissingConsumerAudit = {
            eventId: claim.eventId,
            kind: claim.kind,
            workspaceId: claim.workspaceId,
            epoch: claim.epoch,
            scenarioRunId: claim.scenarioRunId,
            correlationId: claim.correlationId,
            strategy: policy.strategy,
            consumerModuleId: policy.consumerModuleId,
            ...(policy.externalPortKey === undefined ? {} : { externalPortKey: policy.externalPortKey }),
            outcome: 'acknowledged-ignored',
            reason: `${policy.reason} (external port "${policy.externalPortKey ?? 'none'}" unconnected; acknowledged without retry backlog)`,
          }
          completion = { status: 'completed' as const }
        }
      } else {
        pendingMissingConsumerAudit = {
          eventId: claim.eventId,
          kind: claim.kind,
          workspaceId: claim.workspaceId,
          epoch: claim.epoch,
          scenarioRunId: claim.scenarioRunId,
          correlationId: claim.correlationId,
          strategy: policy.strategy,
          consumerModuleId: policy.consumerModuleId,
          ...(policy.externalPortKey === undefined ? {} : { externalPortKey: policy.externalPortKey }),
          outcome: 'acknowledged-ignored',
          reason: policy.reason,
        }
        completion = { status: 'completed' as const }
      }
    }
    const result = this.#outbox.complete(claim, completion.status, {
      maxRetryDelayMs: this.#maxRetryDelayMs,
      maxAttempts: this.#maxAttempts,
      now: this.#now(),
      onBeforeCommit: pendingMissingConsumerAudit !== undefined && this.#onMissingConsumerAudit !== undefined
        ? () => {
            this.#onMissingConsumerAudit?.(pendingMissingConsumerAudit)
          }
        : undefined,
      retryDelayMs: this.#retryDelayMs,
    })
    if (result.status === 'completed') {
      for (const notify of this.#completed) {
        try { notify(result) } catch { /* A committed acknowledgement cannot be retried. */ }
      }
    }
    return result
  }
}
