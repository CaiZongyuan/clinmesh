import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  OutboxDispatcher,
  type ClinMeshDatabase,
  type OutboxHandler,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
} from './unit-of-work.ts'

export interface DomainEventDescriptor<Kind extends string = string, Payload = unknown> {
  readonly kind: Kind
  readonly schema: z.ZodType<Payload>
  readonly producerModuleId?: string
}

export function defineDomainEvent<Kind extends string, Payload>(
  kind: Kind,
  schema: z.ZodType<Payload>,
  options: { producerModuleId?: string } = {},
): DomainEventDescriptor<Kind, Payload> {
  const trimmed = kind.trim()
  if (trimmed.length === 0) {
    throw new Error('DomainEvent kind must be a non-empty string')
  }
  return Object.freeze({
    kind: trimmed as Kind,
    schema,
    ...(options.producerModuleId === undefined ? {} : { producerModuleId: options.producerModuleId }),
  })
}

export interface DomainEventMetadata {
  readonly workspaceId?: string
  readonly epoch?: string
  readonly correlationId?: string
  readonly eventId?: string
  readonly occurredAt?: string
}

export interface DomainEventEnvelope<Kind extends string = string, Payload = unknown> {
  readonly eventId: string
  readonly kind: Kind
  readonly payload: Payload
  readonly occurredAt: string
  readonly workspaceId?: string
  readonly epoch?: string
  readonly correlationId?: string
}

export type DomainEventHandler<Kind extends string = string, Payload = unknown> = (
  event: DomainEventEnvelope<Kind, Payload>,
) => Promise<void> | void

export interface DomainEventDispatchError {
  readonly subscriberModuleId?: string
  readonly error: unknown
}

export interface DomainEventDispatchResult {
  readonly eventId: string
  readonly kind: string
  readonly deliveredCount: number
  readonly errors: readonly DomainEventDispatchError[]
}

export interface DomainEventBusOptions {
  readonly now?: () => Date
}

export type DomainEventBusErrorCode =
  | 'EVENT_ALREADY_REGISTERED'
  | 'EVENT_NOT_REGISTERED'
  | 'EVENT_VALIDATION_FAILED'

export class DomainEventBusError extends Error {
  readonly code: DomainEventBusErrorCode
  readonly kind: string

  constructor(
    code: DomainEventBusErrorCode,
    kind: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'DomainEventBusError'
    this.code = code
    this.kind = kind
  }
}

interface SubscriptionEntry {
  readonly id: string
  readonly handler: DomainEventHandler<string, unknown>
  readonly subscriberModuleId?: string
}

export class DomainEventBus {
  readonly #descriptors = new Map<string, DomainEventDescriptor<string, unknown>>()
  readonly #subscriptions = new Map<string, SubscriptionEntry[]>()
  readonly #now: () => Date

  constructor(options: DomainEventBusOptions = {}) {
    this.#now = options.now ?? (() => new Date())
  }

  registerEvent<Kind extends string, Payload>(
    descriptor: DomainEventDescriptor<Kind, Payload>,
  ): void {
    if (this.#descriptors.has(descriptor.kind)) {
      throw new DomainEventBusError(
        'EVENT_ALREADY_REGISTERED',
        descriptor.kind,
        `Domain event "${descriptor.kind}" is already registered`,
      )
    }
    this.#descriptors.set(descriptor.kind, descriptor as DomainEventDescriptor<string, unknown>)
  }

  subscribe<Kind extends string, Payload>(
    descriptor: DomainEventDescriptor<Kind, Payload>,
    handler: DomainEventHandler<Kind, Payload>,
    options: { subscriberModuleId?: string } = {},
  ): () => void {
    if (!this.#descriptors.has(descriptor.kind)) {
      this.#descriptors.set(descriptor.kind, descriptor as DomainEventDescriptor<string, unknown>)
    }
    const list = this.#subscriptions.get(descriptor.kind) ?? []
    const entry: SubscriptionEntry = {
      id: uuidv7(),
      handler: handler as DomainEventHandler<string, unknown>,
      ...(options.subscriberModuleId === undefined ? {} : { subscriberModuleId: options.subscriberModuleId }),
    }
    list.push(entry)
    this.#subscriptions.set(descriptor.kind, list)

    return () => {
      const current = this.#subscriptions.get(descriptor.kind)
      if (current === undefined) return
      const next = current.filter(item => item.id !== entry.id)
      if (next.length === 0) {
        this.#subscriptions.delete(descriptor.kind)
      } else {
        this.#subscriptions.set(descriptor.kind, next)
      }
    }
  }

  async emit<Kind extends string, Payload>(
    descriptor: DomainEventDescriptor<Kind, Payload>,
    payload: Payload,
    options: { metadata?: DomainEventMetadata; isolateErrors?: boolean } = {},
  ): Promise<DomainEventDispatchResult> {
    if (!this.#descriptors.has(descriptor.kind)) {
      this.#descriptors.set(descriptor.kind, descriptor as DomainEventDescriptor<string, unknown>)
    }
    const parsed = descriptor.schema.safeParse(payload)
    if (!parsed.success) {
      throw new DomainEventBusError(
        'EVENT_VALIDATION_FAILED',
        descriptor.kind,
        `Invalid payload for domain event "${descriptor.kind}": ${parsed.error.message}`,
        { cause: parsed.error },
      )
    }

    const metadata = options.metadata
    const envelope: DomainEventEnvelope<Kind, Payload> = Object.freeze({
      eventId: metadata?.eventId ?? uuidv7(),
      kind: descriptor.kind,
      payload: parsed.data,
      occurredAt: metadata?.occurredAt ?? this.#now().toISOString(),
      ...(metadata?.workspaceId === undefined ? {} : { workspaceId: metadata.workspaceId }),
      ...(metadata?.epoch === undefined ? {} : { epoch: metadata.epoch }),
      ...(metadata?.correlationId === undefined ? {} : { correlationId: metadata.correlationId }),
    })

    const subscribers = [...(this.#subscriptions.get(descriptor.kind) ?? [])]
    const errors: DomainEventDispatchError[] = []
    let deliveredCount = 0

    for (const subscriber of subscribers) {
      try {
        await subscriber.handler(envelope)
        deliveredCount += 1
      } catch (error) {
        if (options.isolateErrors === true) {
          errors.push({
            ...(subscriber.subscriberModuleId === undefined
              ? {}
              : { subscriberModuleId: subscriber.subscriberModuleId }),
            error,
          })
        } else {
          throw error
        }
      }
    }

    return {
      eventId: envelope.eventId,
      kind: descriptor.kind,
      deliveredCount,
      errors,
    }
  }

  async emitByKind(
    kind: string,
    payload: unknown,
    options: { metadata?: DomainEventMetadata; isolateErrors?: boolean } = {},
  ): Promise<DomainEventDispatchResult> {
    const descriptor = this.#descriptors.get(kind)
    if (descriptor === undefined) {
      throw new DomainEventBusError(
        'EVENT_NOT_REGISTERED',
        kind,
        `Domain event kind "${kind}" is not registered`,
      )
    }
    return this.emit(descriptor, payload, options)
  }

  unsubscribeByModule(subscriberModuleId: string): number {
    let removed = 0
    for (const [kind, list] of this.#subscriptions) {
      const next = list.filter(entry => entry.subscriberModuleId !== subscriberModuleId)
      const delta = list.length - next.length
      if (delta > 0) {
        removed += delta
        if (next.length === 0) {
          this.#subscriptions.delete(kind)
        } else {
          this.#subscriptions.set(kind, next)
        }
      }
    }
    return removed
  }

  listenerCount(kind?: string): number {
    if (kind !== undefined) {
      return this.#subscriptions.get(kind)?.length ?? 0
    }
    let total = 0
    for (const list of this.#subscriptions.values()) {
      total += list.length
    }
    return total
  }

  registeredKinds(): string[] {
    return [...this.#descriptors.keys()].toSorted()
  }

  clear(): void {
    this.#descriptors.clear()
    this.#subscriptions.clear()
  }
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
  readonly code: 'OUTBOX_HANDLER_ALREADY_REGISTERED' | 'OUTBOX_PAYLOAD_INVALID'
  readonly kind: string

  constructor(
    code: 'OUTBOX_HANDLER_ALREADY_REGISTERED' | 'OUTBOX_PAYLOAD_INVALID',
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
  readonly retryDelayMs?: number
}

export class OutboxHandlerRegistry {
  readonly #entries = new Map<string, StoredOutboxHandlerEntry>()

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
    })
  }

  clear(): void {
    this.#entries.clear()
  }
}
