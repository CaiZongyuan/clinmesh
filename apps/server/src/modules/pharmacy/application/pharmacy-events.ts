import type { ClinicalQualityCheck } from '@clinmesh/contracts/clinical-quality'
import type { ApiConflict } from '@clinmesh/contracts/his'
import type {
  DomainEventBus,
  DomainEventDescriptor,
  DomainEventMetadata,
} from '../../../kernel/index.ts'
import {
  PharmacyError,
  type PharmacyContextPort,
  type PharmacyErrorStatus,
  type PharmacyWorkflowErrorCode,
} from '../ports.ts'

export interface PendingPharmacyEvent {
  readonly descriptor: DomainEventDescriptor<string, unknown>
  readonly payload: unknown
  readonly metadata: DomainEventMetadata
}

/**
 * Shared typed domain event publisher for the `pharmacy` module.
 *
 * Sub-services buffer pending events inside `CommandExecutor.execute(...)` callbacks
 * and call `flush(pending)` only after the SQLite transaction commits (never on rollback
 * and never on idempotent replay, since replayed commands skip the transaction callback).
 */
export class PharmacyEventPublisher {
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
    bucket: PendingPharmacyEvent[] | undefined,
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

  flush(events: readonly PendingPharmacyEvent[]): void {
    if (this.#eventBus === undefined || events.length === 0) return
    for (const event of events) {
      void this.#eventBus.emit(event.descriptor, event.payload, {
        metadata: event.metadata,
        isolateErrors: true,
      })
    }
  }
}

export function createPharmacyWorkflowError(
  contextPort: PharmacyContextPort,
  code: PharmacyWorkflowErrorCode,
  message: string,
  conflict?: ApiConflict,
  reason?: string,
  clinicalQuality?: ClinicalQualityCheck,
  details?: Record<string, unknown>,
): Error {
  if (contextPort.createWorkflowError !== undefined) {
    return contextPort.createWorkflowError(code, message, conflict, reason, clinicalQuality, details)
  }
  return new PharmacyError(
    code,
    message,
    code === 'ROLE_NOT_ALLOWED' ? 403 : 409,
    conflict,
    reason,
    clinicalQuality,
    details,
  )
}

export function createPharmacyInpatientError(
  contextPort: PharmacyContextPort,
  code: string,
  message: string,
  status: PharmacyErrorStatus = 409,
  reason?: string,
  clinicalQuality?: ClinicalQualityCheck,
): Error {
  if (contextPort.createInpatientError !== undefined) {
    return contextPort.createInpatientError(code, message, status, reason, clinicalQuality)
  }
  return new PharmacyError(code, message, status, undefined, reason, clinicalQuality)
}
