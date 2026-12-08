import {
  diagnosticReportAuthoritativeFetchResultSchema,
  diagnosticReportFeedPullResultSchema,
  inboundAuthoritativeFetchInputSchema,
  inboundFeedHandshakeInputSchema,
  inboundFeedHandshakeResultSchema,
  inboundFeedPullInputSchema,
  patientEncounterAuthoritativeFetchResultSchema,
  patientEncounterFeedPullResultSchema,
  resolveInboundFeedAfterSequence,
  serviceRequestAuthoritativeFetchResultSchema,
  serviceRequestFeedPullResultSchema,
  type DiagnosticReportFeedEnvelope,
  type DiagnosticReportFeedPayload,
  type DiagnosticReportFeedPort,
  type InboundAuthoritativeFetchInput,
  type InboundAuthoritativeFetchResult,
  type InboundDataFeedPort,
  type InboundDataFeedPortKey,
  type InboundFeedEnvelope,
  type InboundFeedHandshakeInput,
  type InboundFeedHandshakeResult,
  type InboundFeedPullInput,
  type InboundFeedPullResult,
  type InboundRevisionMetadata,
  type PatientEncounterFeedEnvelope,
  type PatientEncounterFeedPayload,
  type PatientEncounterFeedPort,
  type ServiceRequestFeedEnvelope,
  type ServiceRequestFeedPayload,
  type ServiceRequestFeedPort,
} from '@clinmesh/contracts/narrow-ports'
import {
  ProgrammableFaultController,
  faultToSyncQueryUnknown,
} from './fault-injector.ts'

export interface AuthoritativeRecordEntry<TPayload> {
  readonly sourceSystem: string
  readonly sourceId: string
  readonly sourceRevision?: string | undefined
  readonly revision?: InboundRevisionMetadata | undefined
  readonly payload: TPayload
}

export interface ProgrammableInboundFeedController<
  TPortKey extends InboundDataFeedPortKey,
  TPayload,
> {
  readonly faults: ProgrammableFaultController
  emitEvent(input: {
    readonly sourceSystem?: string | undefined
    readonly sourceId: string
    readonly messageId?: string | undefined
    readonly sequence?: number | undefined
    readonly occurredAt?: string | undefined
    readonly revision?: InboundRevisionMetadata | undefined
    readonly payload: TPayload
    readonly updateAuthoritative?: boolean | undefined
  }): InboundFeedEnvelope<TPortKey, TPayload>
  emitHeartbeat(input?: {
    readonly sourceSystem?: string | undefined
    readonly messageId?: string | undefined
    readonly occurredAt?: string | undefined
  }): InboundFeedEnvelope<TPortKey, TPayload>
  /** Schedules a duplicate copy of an existing event sequence into the live pull stream. */
  injectDuplicateSequence(sequence: number, sourceSystem?: string): void
  /** Hides specified sequence numbers from normal `afterSequence` pull while keeping them available for `fromSequence..toSequence` backfill and `fetchById`. */
  hideSequencesFromLivePull(sequences: readonly number[], sourceSystem?: string): void
  /** Restores hidden sequences (e.g. after simulating a gap). */
  clearHiddenSequences(sourceSystem?: string): void
  /** Enqueues an out-of-order envelope (e.g. an older revision arriving later). */
  appendRawEnvelope(envelope: InboundFeedEnvelope<TPortKey, TPayload>): void
  setHeartbeatInterrupted(interrupted: boolean): void
  isHeartbeatInterrupted(): boolean
  getLastHeartbeatAt(): string | null
  getAuthoritativeHistory(sourceId: string, sourceSystem?: string): readonly AuthoritativeRecordEntry<TPayload>[]
}

interface FeedEngineOptions<TPortKey extends InboundDataFeedPortKey, TPayload> {
  readonly portKey: TPortKey
  readonly defaultSourceSystem: string
  readonly heartbeatIntervalMs?: number | undefined
  readonly now?: (() => Date) | undefined
  readonly parsePullResult: (
    value: unknown,
  ) => InboundFeedPullResult<InboundFeedEnvelope<TPortKey, TPayload>>
  readonly parseFetchResult: (
    value: unknown,
  ) => InboundAuthoritativeFetchResult<TPayload>
}

function createProgrammableInboundFeedEngine<
  TPortKey extends InboundDataFeedPortKey,
  TPayload,
>(
  options: FeedEngineOptions<TPortKey, TPayload>,
): InboundDataFeedPort<TPortKey, TPayload> & ProgrammableInboundFeedController<TPortKey, TPayload> {
  const now = options.now ?? (() => new Date())
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000
  const faults = new ProgrammableFaultController()

  const liveStream: InboundFeedEnvelope<TPortKey, TPayload>[] = []
  const backfillIndexBySource = new Map<string, Map<number, InboundFeedEnvelope<TPortKey, TPayload>>>()
  const hiddenLiveSequencesBySource = new Map<string, Set<number>>()
  const nextSeqBySource = new Map<string, number>()
  const authoritativeLatest = new Map<string, AuthoritativeRecordEntry<TPayload>>()
  const authoritativeHistory = new Map<string, AuthoritativeRecordEntry<TPayload>[]>()

  const makeAuthoritativeKey = (sourceSystem: string, sourceId: string): string =>
    JSON.stringify([sourceSystem, sourceId])
  const getBackfillIndex = (sourceSystem: string): Map<number, InboundFeedEnvelope<TPortKey, TPayload>> => {
    let map = backfillIndexBySource.get(sourceSystem)
    if (map === undefined) {
      map = new Map<number, InboundFeedEnvelope<TPortKey, TPayload>>()
      backfillIndexBySource.set(sourceSystem, map)
    }
    return map
  }
  const getHiddenSequences = (sourceSystem: string): Set<number> => {
    let set = hiddenLiveSequencesBySource.get(sourceSystem)
    if (set === undefined) {
      set = new Set<number>()
      hiddenLiveSequencesBySource.set(sourceSystem, set)
    }
    return set
  }

  let heartbeatInterrupted = false
  let lastHeartbeatAt: string | null = null

  return {
    portKey: options.portKey,
    provider: 'external-adapter',
    faults,
    emitEvent(input): InboundFeedEnvelope<TPortKey, TPayload> {
      const sourceSystem = input.sourceSystem ?? options.defaultSourceSystem
      const currentSeq = nextSeqBySource.get(sourceSystem) ?? 0
      const sequence = input.sequence ?? (currentSeq + 1)
      if (sequence > currentSeq) {
        nextSeqBySource.set(sourceSystem, sequence)
      }
      const occurredAt = input.occurredAt ?? now().toISOString()
      const envelope: InboundFeedEnvelope<TPortKey, TPayload> = {
        portKey: options.portKey,
        sourceSystem,
        messageId: input.messageId ?? `${options.portKey}:${sourceSystem}:msg-${sequence}`,
        sequence,
        cursorToken: `seq:${sequence}`,
        occurredAt,
        eventKind: 'event',
        ...(input.revision === undefined ? {} : { revision: input.revision }),
        payload: input.payload,
      }
      liveStream.push(envelope)
      getBackfillIndex(sourceSystem).set(sequence, envelope)

      if (input.updateAuthoritative !== false) {
        const entry: AuthoritativeRecordEntry<TPayload> = {
          sourceSystem,
          sourceId: input.sourceId,
          ...(input.revision?.sourceRevision === undefined ? {} : { sourceRevision: input.revision.sourceRevision }),
          ...(input.revision === undefined ? {} : { revision: input.revision }),
          payload: input.payload,
        }
        const key = makeAuthoritativeKey(sourceSystem, input.sourceId)
        authoritativeLatest.set(key, entry)
        const history = authoritativeHistory.get(key)
        if (history !== undefined) {
          history.push(entry)
        } else {
          authoritativeHistory.set(key, [entry])
        }
      }

      return envelope
    },
    emitHeartbeat(input): InboundFeedEnvelope<TPortKey, TPayload> {
      const sourceSystem = input?.sourceSystem ?? options.defaultSourceSystem
      const sequence = (nextSeqBySource.get(sourceSystem) ?? 0) + 1
      nextSeqBySource.set(sourceSystem, sequence)
      const occurredAt = input?.occurredAt ?? now().toISOString()
      const envelope: InboundFeedEnvelope<TPortKey, TPayload> = {
        portKey: options.portKey,
        sourceSystem,
        messageId: input?.messageId ?? `${options.portKey}:${sourceSystem}:hb-${sequence}`,
        sequence,
        cursorToken: `seq:${sequence}`,
        occurredAt,
        eventKind: 'heartbeat',
        heartbeatIntervalMs,
      }
      if (!heartbeatInterrupted) {
        lastHeartbeatAt = occurredAt
        liveStream.push(envelope)
        getBackfillIndex(sourceSystem).set(sequence, envelope)
      }
      return envelope
    },
    injectDuplicateSequence(sequence: number, sourceSystem?: string): void {
      const targetSystem = sourceSystem ?? options.defaultSourceSystem
      const existing = backfillIndexBySource.get(targetSystem)?.get(sequence)
      if (existing === undefined) {
        throw new Error(`Cannot inject duplicate for unknown sequence ${sequence} in sourceSystem "${targetSystem}"`)
      }
      liveStream.push({ ...existing })
    },
    hideSequencesFromLivePull(sequences: readonly number[], sourceSystem?: string): void {
      const set = getHiddenSequences(sourceSystem ?? options.defaultSourceSystem)
      for (const seq of sequences) {
        set.add(seq)
      }
    },
    clearHiddenSequences(sourceSystem?: string): void {
      if (sourceSystem === undefined) {
        hiddenLiveSequencesBySource.clear()
        return
      }
      hiddenLiveSequencesBySource.delete(sourceSystem)
    },
    appendRawEnvelope(envelope: InboundFeedEnvelope<TPortKey, TPayload>): void {
      liveStream.push(envelope)
    },
    setHeartbeatInterrupted(interrupted: boolean): void {
      heartbeatInterrupted = interrupted
    },
    isHeartbeatInterrupted(): boolean {
      return heartbeatInterrupted
    },
    getLastHeartbeatAt(): string | null {
      return lastHeartbeatAt
    },
    getAuthoritativeHistory(sourceId: string, sourceSystem?: string): readonly AuthoritativeRecordEntry<TPayload>[] {
      const key = makeAuthoritativeKey(sourceSystem ?? options.defaultSourceSystem, sourceId)
      return [...(authoritativeHistory.get(key) ?? [])]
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
      const sourceLatestSeq = nextSeqBySource.get(input.sourceSystem) ?? 0
      return inboundFeedHandshakeResultSchema.parse({
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: input.sourceSystem,
        subscriptionStatus: heartbeatInterrupted ? 'suspended' : 'active',
        heartbeatIntervalMs,
        supportsFetchById: true,
        supportsSequenceBackfill: true,
        ...(sourceLatestSeq > 0 ? { latestSequence: sourceLatestSeq } : {}),
        ...(input.cursorToken === undefined ? {} : { cursorToken: input.cursorToken }),
        handshookAt,
      })
    },
    async pullEvents(
      rawInput: InboundFeedPullInput,
    ): Promise<InboundFeedPullResult<InboundFeedEnvelope<TPortKey, TPayload>>> {
      const input = inboundFeedPullInputSchema.parse(rawInput)
      const fault = faults.consumeFault('pullEvents')
      if (fault !== undefined) {
        return options.parsePullResult(faultToSyncQueryUnknown(fault))
      }

      const effectiveAfterSequence = resolveInboundFeedAfterSequence(input)
      const isRangeBackfill = input.fromSequence !== undefined || input.toSequence !== undefined
      const hiddenForSource = hiddenLiveSequencesBySource.get(input.sourceSystem)
      const sourceEvents: InboundFeedEnvelope<TPortKey, TPayload>[] = isRangeBackfill
        ? [...(backfillIndexBySource.get(input.sourceSystem)?.values() ?? [])]
            .filter(env => input.fromSequence === undefined || env.sequence >= input.fromSequence)
            .filter(env => input.toSequence === undefined || env.sequence <= input.toSequence)
            .toSorted((left, right) => left.sequence - right.sequence)
        : liveStream.filter((env) => {
            if (env.sourceSystem !== input.sourceSystem) return false
            if (hiddenForSource?.has(env.sequence) === true) return false
            if (heartbeatInterrupted && env.eventKind === 'heartbeat') return false
            if (effectiveAfterSequence !== undefined && env.sequence <= effectiveAfterSequence) return false
            return true
          })

      const limit = input.limit ?? 100
      const page = sourceEvents.slice(0, limit)
      const last = page[page.length - 1]
      const sourceLatestSeq = nextSeqBySource.get(input.sourceSystem) ?? 0
      return options.parsePullResult({
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: input.sourceSystem,
        events: page,
        ...(last === undefined ? {} : { nextCursorToken: `seq:${last.sequence}` }),
        ...(sourceLatestSeq > 0 ? { latestSequence: sourceLatestSeq } : {}),
        hasMore: sourceEvents.length > page.length,
      })
    },
    async fetchById(
      rawInput: InboundAuthoritativeFetchInput,
    ): Promise<InboundAuthoritativeFetchResult<TPayload>> {
      const input = inboundAuthoritativeFetchInputSchema.parse(rawInput)
      const fault = faults.consumeFault('fetchById')
      if (fault !== undefined) {
        return options.parseFetchResult(faultToSyncQueryUnknown(fault))
      }
      const entry = authoritativeLatest.get(makeAuthoritativeKey(input.sourceSystem, input.sourceId))
      if (entry === undefined) {
        return options.parseFetchResult({
          status: 'not-found',
          provider: 'external-adapter',
          sourceSystem: input.sourceSystem,
          sourceId: input.sourceId,
        })
      }
      return options.parseFetchResult({
        status: 'found',
        provider: 'external-adapter',
        sourceSystem: entry.sourceSystem,
        sourceId: entry.sourceId,
        ...(entry.sourceRevision === undefined ? {} : { sourceRevision: entry.sourceRevision }),
        ...(entry.revision === undefined ? {} : { revision: entry.revision }),
        retrievedAt: now().toISOString(),
        payload: entry.payload,
      })
    },
  }
}

export interface ReferenceInboundFeedOptions {
  readonly defaultSourceSystem?: string | undefined
  readonly heartbeatIntervalMs?: number | undefined
  readonly now?: (() => Date) | undefined
}

export type ReferencePatientEncounterFeedAdapter =
  PatientEncounterFeedPort
  & ProgrammableInboundFeedController<'patient-encounter-feed', PatientEncounterFeedPayload>

export function createReferencePatientEncounterFeedAdapter(
  options: ReferenceInboundFeedOptions = {},
): ReferencePatientEncounterFeedAdapter {
  return createProgrammableInboundFeedEngine<'patient-encounter-feed', PatientEncounterFeedPayload>({
    portKey: 'patient-encounter-feed',
    defaultSourceSystem: options.defaultSourceSystem ?? 'reference-hospital-empi',
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    now: options.now,
    parsePullResult: value => patientEncounterFeedPullResultSchema.parse(value),
    parseFetchResult: value => patientEncounterAuthoritativeFetchResultSchema.parse(value),
  })
}

export type ReferenceServiceRequestFeedAdapter =
  ServiceRequestFeedPort
  & ProgrammableInboundFeedController<'service-request-feed', ServiceRequestFeedPayload>

export function createReferenceServiceRequestFeedAdapter(
  options: ReferenceInboundFeedOptions = {},
): ReferenceServiceRequestFeedAdapter {
  return createProgrammableInboundFeedEngine<'service-request-feed', ServiceRequestFeedPayload>({
    portKey: 'service-request-feed',
    defaultSourceSystem: options.defaultSourceSystem ?? 'reference-hospital-orders',
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    now: options.now,
    parsePullResult: value => serviceRequestFeedPullResultSchema.parse(value),
    parseFetchResult: value => serviceRequestAuthoritativeFetchResultSchema.parse(value),
  })
}

export type ReferenceDiagnosticReportFeedAdapter =
  DiagnosticReportFeedPort
  & ProgrammableInboundFeedController<'diagnostic-report-feed', DiagnosticReportFeedPayload>
  & {
    emitReportRevision(input: {
      readonly sourceSystem?: string | undefined
      readonly payload: DiagnosticReportFeedPayload
      readonly action: 'create' | 'amend' | 'correct' | 'append' | 'retract' | 'cancel'
      readonly sourceRevision: string
      readonly supersedesSourceRevision?: string | undefined
      readonly occurredAt?: string | undefined
      readonly updateAuthoritative?: boolean | undefined
    }): DiagnosticReportFeedEnvelope
  }

export function createReferenceDiagnosticReportFeedAdapter(
  options: ReferenceInboundFeedOptions = {},
): ReferenceDiagnosticReportFeedAdapter {
  const engine = createProgrammableInboundFeedEngine<'diagnostic-report-feed', DiagnosticReportFeedPayload>({
    portKey: 'diagnostic-report-feed',
    defaultSourceSystem: options.defaultSourceSystem ?? 'reference-hospital-lis',
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    now: options.now,
    parsePullResult: value => diagnosticReportFeedPullResultSchema.parse(value),
    parseFetchResult: value => diagnosticReportAuthoritativeFetchResultSchema.parse(value),
  })

  return {
    ...engine,
    emitReportRevision(input): DiagnosticReportFeedEnvelope {
      const postFinalRevision =
        input.action === 'amend'
        || input.action === 'correct'
        || input.action === 'append'
        || input.action === 'retract'
      return engine.emitEvent({
        sourceSystem: input.sourceSystem ?? input.payload.sourceSystem,
        sourceId: input.payload.fillerReportNo,
        occurredAt: input.occurredAt,
        updateAuthoritative: input.updateAuthoritative,
        revision: {
          action: input.action,
          sourceRevision: input.sourceRevision,
          ...(input.supersedesSourceRevision === undefined
            ? {}
            : { supersedesSourceRevision: input.supersedesSourceRevision }),
          ...(input.payload.issuedAt === undefined ? {} : { sourceIssuedAt: input.payload.issuedAt }),
          postFinalRevision,
          ...(input.payload.contentSha256 === undefined ? {} : { contentSha256: input.payload.contentSha256 }),
        },
        payload: {
          ...input.payload,
          sourceRevision: input.sourceRevision,
          ...(input.supersedesSourceRevision === undefined
            ? {}
            : { supersedesSourceRevision: input.supersedesSourceRevision }),
        },
      })
    },
  }
}

export type {
  DiagnosticReportFeedEnvelope,
  PatientEncounterFeedEnvelope,
  ServiceRequestFeedEnvelope,
}
