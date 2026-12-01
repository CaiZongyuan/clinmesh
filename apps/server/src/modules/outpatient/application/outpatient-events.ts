import type {
  ActorContext,
  DomainEventBus,
  DomainEventDescriptor,
  DomainEventMetadata,
  RepositoryContext,
} from '../../../kernel/index.ts'

export interface PendingOutpatientEvent<Payload = unknown> {
  readonly event: DomainEventDescriptor<string, Payload>
  readonly payload: Payload
  readonly meta: DomainEventMetadata
}

export class OutpatientEventPublisher {
  #eventBus: DomainEventBus | undefined

  attach(eventBus: DomainEventBus): void {
    this.#eventBus = eventBus
  }

  detach(): void {
    this.#eventBus = undefined
  }

  publish<Payload>(
    event: DomainEventDescriptor<string, Payload>,
    payload: Payload,
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'> & Partial<Pick<ActorContext, 'actorId'>>,
  ): void {
    if (this.#eventBus === undefined) return
    void this.#eventBus.emit(event, payload, {
      metadata: {
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        ...(context.actorId === undefined ? {} : { actorId: context.actorId }),
      },
    })
  }

  publishAll(events: readonly PendingOutpatientEvent[]): void {
    if (this.#eventBus === undefined || events.length === 0) return
    for (const pending of events) {
      void this.#eventBus.emit(pending.event, pending.payload, { metadata: pending.meta })
    }
  }
}
