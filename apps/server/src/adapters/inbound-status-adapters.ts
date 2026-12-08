import {
  compareMonotonicStateSequence,
  computeStatusStreamSyncStatus,
  criticalAlertCurrentStatusResultSchema,
  criticalAlertStatusPollResultSchema,
  criticalAlertStatusQueryInputSchema,
  inboundFeedHandshakeInputSchema,
  inboundFeedHandshakeResultSchema,
  inboundFeedPullInputSchema,
  resolveInboundFeedAfterSequence,
  type CriticalAlertCurrentStatusResult,
  type CriticalAlertStatusEnvelope,
  type CriticalAlertStatusPayload,
  type CriticalAlertStatusPollResult,
  type CriticalAlertStatusPort,
  type CriticalAlertStatusQueryInput,
  type InboundFeedHandshakeInput,
  type InboundFeedHandshakeResult,
  type InboundFeedPullInput,
} from '@clinmesh/contracts/narrow-ports'
import {
  ProgrammableFaultController,
  faultToSyncQueryUnknown,
} from './fault-injector.ts'

export interface ReferenceCriticalAlertStatusAdapter extends CriticalAlertStatusPort {
  readonly faults: ProgrammableFaultController
  emitStatusUpdate(
    payload: CriticalAlertStatusPayload,
    options?: { readonly occurredAt?: string | undefined; readonly messageId?: string | undefined },
  ): { readonly envelope: CriticalAlertStatusEnvelope; readonly applied: 'advance' | 'duplicate' | 'regressed' }
  emitHeartbeat(occurredAt?: string): CriticalAlertStatusEnvelope
  setHeartbeatInterrupted(interrupted: boolean): void
  setLastHeartbeatAt(timestampIso: string | null): void
  getLastHeartbeatAt(): string | null
}

export interface CreateReferenceCriticalAlertStatusAdapterOptions {
  readonly sourceSystem?: string | undefined
  readonly heartbeatIntervalMs?: number | undefined
  readonly now?: (() => Date) | undefined
}

/**
 * Programmable reference external adapter for `critical-alert-status`.
 * Enforces monotonic per-alert `stateSequence` progression (never rolls back on
 * duplicate or regressed out-of-order deliveries) and models heartbeat
 * interruption -> `syncStatus: 'interrupted'`.
 */
export function createReferenceCriticalAlertStatusAdapter(
  options: CreateReferenceCriticalAlertStatusAdapterOptions = {},
): ReferenceCriticalAlertStatusAdapter {
  const defaultSourceSystem = options.sourceSystem ?? 'reference-hospital-alert-stream'
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000
  const now = options.now ?? (() => new Date())
  const faults = new ProgrammableFaultController()

  const stream: CriticalAlertStatusEnvelope[] = []
  const currentByAlertId = new Map<string, CriticalAlertStatusPayload>()
  let streamSeq = 0
  let heartbeatInterrupted = false
  let lastHeartbeatAt: string | null = now().toISOString()

  return {
    portKey: 'critical-alert-status',
    provider: 'external-adapter',
    faults,
    emitStatusUpdate(payload, emitOptions) {
      streamSeq += 1
      const occurredAt = emitOptions?.occurredAt ?? now().toISOString()
      const envelope: CriticalAlertStatusEnvelope = {
        portKey: 'critical-alert-status',
        sourceSystem: payload.sourceSystem,
        messageId: emitOptions?.messageId ?? `alert:${payload.alertId}:seq-${payload.stateSequence}:s${streamSeq}`,
        streamSequence: streamSeq,
        cursorToken: `seq:${streamSeq}`,
        occurredAt,
        eventKind: 'status',
        entityId: payload.alertId,
        stateSequence: payload.stateSequence,
        payload,
      }
      stream.push(envelope)

      const existing = currentByAlertId.get(payload.alertId)
      const comparison = compareMonotonicStateSequence(
        existing?.stateSequence ?? null,
        payload.stateSequence,
      )
      if (comparison === 'advance') {
        currentByAlertId.set(payload.alertId, payload)
      }
      return { envelope, applied: comparison }
    },
    emitHeartbeat(occurredAt?: string): CriticalAlertStatusEnvelope {
      streamSeq += 1
      const ts = occurredAt ?? now().toISOString()
      const envelope: CriticalAlertStatusEnvelope = {
        portKey: 'critical-alert-status',
        sourceSystem: defaultSourceSystem,
        messageId: `alert-hb:${streamSeq}`,
        streamSequence: streamSeq,
        cursorToken: `seq:${streamSeq}`,
        occurredAt: ts,
        eventKind: 'heartbeat',
        heartbeatIntervalMs,
      }
      if (!heartbeatInterrupted) {
        lastHeartbeatAt = ts
        stream.push(envelope)
      }
      return envelope
    },
    setHeartbeatInterrupted(interrupted: boolean): void {
      heartbeatInterrupted = interrupted
    },
    setLastHeartbeatAt(timestampIso: string | null): void {
      lastHeartbeatAt = timestampIso
    },
    getLastHeartbeatAt(): string | null {
      return lastHeartbeatAt
    },
    async handshake(rawInput: InboundFeedHandshakeInput): Promise<InboundFeedHandshakeResult> {
      const input = inboundFeedHandshakeInputSchema.parse(rawInput)
      const fault = faults.consumeFault('handshake')
      if (fault !== undefined) {
        return inboundFeedHandshakeResultSchema.parse(faultToSyncQueryUnknown(fault))
      }
      const handshookAt = now().toISOString()
      if (!heartbeatInterrupted) {
        lastHeartbeatAt = handshookAt
      }
      return inboundFeedHandshakeResultSchema.parse({
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: input.sourceSystem,
        subscriptionStatus: heartbeatInterrupted ? 'suspended' : 'active',
        heartbeatIntervalMs,
        supportsFetchById: false,
        supportsSequenceBackfill: true,
        ...(streamSeq > 0 ? { latestSequence: streamSeq } : {}),
        ...(input.cursorToken === undefined ? {} : { cursorToken: input.cursorToken }),
        handshookAt,
      })
    },
    async pollStatusUpdates(rawInput: InboundFeedPullInput): Promise<CriticalAlertStatusPollResult> {
      const input = inboundFeedPullInputSchema.parse(rawInput)
      const fault = faults.consumeFault('pollStatusUpdates')
      if (fault !== undefined) {
        return criticalAlertStatusPollResultSchema.parse(faultToSyncQueryUnknown(fault))
      }
      const effectiveAfterSequence = resolveInboundFeedAfterSequence(input)
      const filtered = stream.filter((env) => {
        if (env.sourceSystem !== input.sourceSystem) return false
        if (heartbeatInterrupted && env.eventKind === 'heartbeat') return false
        if (effectiveAfterSequence !== undefined && env.streamSequence <= effectiveAfterSequence) return false
        if (input.fromSequence !== undefined && env.streamSequence < input.fromSequence) return false
        if (input.toSequence !== undefined && env.streamSequence > input.toSequence) return false
        return true
      })
      const limit = input.limit ?? 100
      const page = filtered.slice(0, limit)
      const last = page[page.length - 1]
      return criticalAlertStatusPollResultSchema.parse({
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: input.sourceSystem,
        events: page,
        ...(last === undefined ? {} : { nextCursorToken: `seq:${last.streamSequence}` }),
        ...(streamSeq > 0 ? { latestSequence: streamSeq } : {}),
        hasMore: filtered.length > page.length,
      })
    },
    async queryCurrentStatus(
      rawInput: CriticalAlertStatusQueryInput,
    ): Promise<CriticalAlertCurrentStatusResult> {
      const input = criticalAlertStatusQueryInputSchema.parse(rawInput)
      const fault = faults.consumeFault('queryCurrentStatus')
      if (fault !== undefined) {
        return criticalAlertCurrentStatusResultSchema.parse(faultToSyncQueryUnknown(fault))
      }
      const nowIso = now().toISOString()
      const syncStatus = heartbeatInterrupted
        ? 'interrupted'
        : computeStatusStreamSyncStatus({
            lastHeartbeatAt,
            now: nowIso,
            heartbeatIntervalMs,
          })
      const alerts = [...currentByAlertId.values()].filter((alert) => {
        if (input.sourceSystem !== undefined && alert.sourceSystem !== input.sourceSystem) return false
        if (input.patientId !== undefined && alert.patientId !== input.patientId) return false
        if (input.alertId !== undefined && alert.alertId !== input.alertId) return false
        return true
      })

      return criticalAlertCurrentStatusResultSchema.parse({
        status: 'ready',
        provider: 'external-adapter',
        retrievedAt: nowIso,
        sourceSystem: input.sourceSystem ?? defaultSourceSystem,
        data: {
          syncStatus,
          lastHeartbeatAt,
          alerts,
        },
      })
    },
  }
}
