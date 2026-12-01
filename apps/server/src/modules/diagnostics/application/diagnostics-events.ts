import { createHash } from 'node:crypto'
import type { ApiConflict } from '@clinmesh/contracts/his'
import type { DomainEventBus, DomainEventDescriptor, DomainEventMetadata } from '../../../kernel/index.ts'
import {
  DiagnosticsError,
  type DiagnosticsContextPort,
  type DiagnosticsErrorStatus,
  type DiagnosticsWorkflowErrorCode,
} from '../ports.ts'

export interface PendingDiagnosticsEvent {
  readonly descriptor: DomainEventDescriptor<string, unknown>
  readonly payload: unknown
  readonly metadata: DomainEventMetadata
}

/**
 * Shared typed domain event publisher for the `diagnostics` module.
 *
 * All sub-services buffer pending events inside `CommandExecutor.execute(...)` callbacks
 * and call `flush(pending)` only after the SQLite transaction commits (never on rollback
 * and never on idempotent replay, since replayed commands skip the transaction callback).
 */
export class DiagnosticsEventPublisher {
  #eventBus: DomainEventBus | undefined

  attach(eventBus: DomainEventBus): void {
    this.#eventBus = eventBus
  }

  detach(): void {
    this.#eventBus = undefined
  }

  get attached(): boolean {
    return this.#eventBus !== undefined
  }

  record<Kind extends string, Payload>(
    bucket: PendingDiagnosticsEvent[] | undefined,
    descriptor: DomainEventDescriptor<Kind, Payload>,
    payload: Payload,
    metadata: DomainEventMetadata,
  ): void {
    if (bucket === undefined) return
    bucket.push({
      descriptor: descriptor as DomainEventDescriptor<string, unknown>,
      payload,
      metadata,
    })
  }

  flush(events: readonly PendingDiagnosticsEvent[]): void {
    if (this.#eventBus === undefined || events.length === 0) return
    for (const event of events) {
      void this.#eventBus.emit(event.descriptor, event.payload, {
        metadata: event.metadata,
        isolateErrors: true,
      })
    }
  }

  emitNow<Kind extends string, Payload>(
    descriptor: DomainEventDescriptor<Kind, Payload>,
    payload: Payload,
    metadata: DomainEventMetadata,
  ): void {
    if (this.#eventBus === undefined) return
    void this.#eventBus.emit(descriptor, payload, {
      metadata,
      isolateErrors: true,
    })
  }
}

export function createDiagnosticsWorkflowError(
  contextPort: DiagnosticsContextPort,
  code: DiagnosticsWorkflowErrorCode,
  message: string,
  conflict?: ApiConflict,
): Error {
  if (contextPort.createWorkflowError !== undefined) {
    return contextPort.createWorkflowError(code, message, conflict)
  }
  return new DiagnosticsError(code, message, code === 'ROLE_NOT_ALLOWED' ? 403 : 409, conflict)
}

export function createDiagnosticsInpatientError(
  contextPort: DiagnosticsContextPort,
  code: string,
  message: string,
  status: DiagnosticsErrorStatus = 409,
): Error {
  if (contextPort.createInpatientError !== undefined) {
    return contextPort.createInpatientError(code, message, status)
  }
  return new DiagnosticsError(code, message, status)
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalize(entry)]),
  )
}

export function canonicalJsonHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}
