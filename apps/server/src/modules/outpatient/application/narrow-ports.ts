import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  externalClinicalWriteCapabilitiesSchema,
  externalClinicalWriteStatusPollResultSchema,
  externalClinicalWriteSubmitInputSchema,
  inboundAuthoritativeFetchInputSchema,
  inboundCallbackSignatureInputSchema,
  inboundCallbackVerificationResultSchema,
  inboundFeedHandshakeInputSchema,
  inboundFeedHandshakeResultSchema,
  inboundFeedPullInputSchema,
  inboundStatusHandshakeInputSchema,
  inboundStatusHandshakeResultSchema,
  outboundNotificationDispatchResultSchema,
  outboundWriteReceiptLookupInputSchema,
  outboundWriteReceiptLookupResultSchema,
  outboundWriteSubmitResultSchema,
  patientChannelCallbackParseInputSchema,
  patientChannelCallbackParseResultSchema,
  patientChannelInboundCallbackPayloadSchema,
  patientChannelNotificationInputSchema,
  patientChannelOutboundCallInputSchema,
  patientEncounterAuthoritativeFetchResultSchema,
  patientEncounterFeedPullResultSchema,
  resolveInboundFeedAfterSequence,
  type ExternalClinicalWriteCapabilities,
  type ExternalClinicalWriteDownstreamState,
  type ExternalClinicalWriteKind,
  type ExternalClinicalWritePort,
  type ExternalClinicalWriteStatusEnvelope,
  type ExternalClinicalWriteStatusPollResult,
  type ExternalClinicalWriteSubmitInput,
  type InboundAuthoritativeFetchInput,
  type InboundCallbackSignatureInput,
  type InboundCallbackVerificationResult,
  type InboundFeedHandshakeInput,
  type InboundFeedHandshakeResult,
  type InboundFeedPullInput,
  type InboundStatusHandshakeInput,
  type InboundStatusHandshakeResult,
  type OutboundNotificationDispatchResult,
  type OutboundWriteReceiptLookupInput,
  type OutboundWriteReceiptLookupResult,
  type OutboundWriteSubmitResult,
  type PatientChannelCallbackParseInput,
  type PatientChannelCallbackParseResult,
  type PatientChannelNotificationInput,
  type PatientChannelOutboundCallInput,
  type PatientChannelPort,
  type PatientEncounterAuthoritativeFetchResult,
  type PatientEncounterFeedEnvelope,
  type PatientEncounterFeedPayload,
  type PatientEncounterFeedPort,
  type PatientEncounterFeedPullResult,
} from '@clinmesh/contracts/narrow-ports'
import {
  FhirRepositoryError,
  canonicalJsonHash,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'

const DEFAULT_INTERNAL_HEARTBEAT_MS = 30_000

function safeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function extractRefId(reference: unknown, expectedPrefix: string): string | undefined {
  const ref = safeString(reference)
  if (ref === undefined) return undefined
  if (ref.startsWith(`${expectedPrefix}/`)) {
    const id = ref.slice(expectedPrefix.length + 1).trim()
    return id.length > 0 ? id : undefined
  }
  return ref
}

function toEncounterPayload(
  sourceSystem: string,
  resource: Record<string, unknown>,
  fallbackOccurredAt: string,
): { readonly payload: PatientEncounterFeedPayload; readonly occurredAt: string } {
  const id = safeString(resource.id) ?? 'unknown-encounter'
  const subject = typeof resource.subject === 'object' && resource.subject !== null
    ? resource.subject as { reference?: unknown }
    : undefined
  const patientId = extractRefId(subject?.reference, 'Patient') ?? 'unknown-patient'
  const rawStatus = safeString(resource.status)
  const encounterStatus: PatientEncounterFeedPayload['encounterStatus'] =
    rawStatus === 'completed' || rawStatus === 'discharged'
      ? 'discharged'
      : rawStatus === 'cancelled'
        ? 'cancelled'
        : rawStatus === 'entered-in-error'
          ? 'entered-in-error'
          : rawStatus === 'planned'
            ? 'planned'
            : 'in-progress'
  const eventType: PatientEncounterFeedPayload['eventType'] =
    encounterStatus === 'discharged'
      ? 'encounter-discharged'
      : encounterStatus === 'cancelled'
        ? 'encounter-cancelled'
        : 'encounter-admitted'
  const actualPeriod = typeof resource.actualPeriod === 'object' && resource.actualPeriod !== null
    ? resource.actualPeriod as { start?: unknown; end?: unknown }
    : undefined
  const admittedAt = safeString(actualPeriod?.start)
  const dischargedAt = safeString(actualPeriod?.end)
  const meta = typeof resource.meta === 'object' && resource.meta !== null
    ? resource.meta as { lastUpdated?: unknown }
    : undefined
  const occurredAt = safeString(meta?.lastUpdated) ?? admittedAt ?? fallbackOccurredAt

  return {
    occurredAt,
    payload: {
      eventType,
      sourceSystem,
      externalPatientId: patientId,
      externalEncounterId: id,
      encounterStatus,
      ...(admittedAt === undefined ? {} : { admittedAt }),
      ...(dischargedAt === undefined ? {} : { dischargedAt }),
    },
  }
}

export type EncounterFeedScopeResolution =
  | { readonly status: 'resolved'; readonly scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'> }
  | { readonly status: 'empty' }
  | { readonly status: 'ambiguous'; readonly workspaceIds: readonly string[] }
  | { readonly status: 'not-found'; readonly workspaceId: string; readonly epoch?: string | undefined }

export type EncounterFeedScopeResolver = (
  requested?: { readonly workspaceId?: string | undefined; readonly epoch?: string | undefined },
) => EncounterFeedScopeResolution | Pick<RepositoryContext, 'workspaceId' | 'epoch'> | undefined

export interface InternalPatientEncounterFeedProviderOptions {
  readonly fhir: FhirRepository
  readonly resolveScope?: EncounterFeedScopeResolver | undefined
  readonly now?: (() => Date) | undefined
  readonly heartbeatIntervalMs?: number | undefined
}

function normalizeEncounterScopeResolution(
  resolveScope: EncounterFeedScopeResolver | undefined,
  requested: { readonly workspaceId?: string | undefined; readonly epoch?: string | undefined },
): EncounterFeedScopeResolution {
  if (resolveScope === undefined) {
    if (requested.workspaceId !== undefined && requested.epoch !== undefined) {
      return {
        status: 'resolved',
        scope: { workspaceId: requested.workspaceId, epoch: requested.epoch },
      }
    }
    return { status: 'empty' }
  }
  const raw = resolveScope(requested)
  if (raw === undefined) return { status: 'empty' }
  if ('status' in raw) return raw
  return { status: 'resolved', scope: raw }
}

/**
 * Built-in `internal` provider for `patient-encounter-feed` owned by `outpatient`,
 * projecting local FHIR R5 `Encounter` snapshots.
 */
export function createInternalPatientEncounterFeedProvider(
  options: InternalPatientEncounterFeedProviderOptions,
): PatientEncounterFeedPort {
  const now = options.now ?? (() => new Date())
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_INTERNAL_HEARTBEAT_MS

  return {
    portKey: 'patient-encounter-feed',
    provider: 'internal',
    async handshake(rawInput: InboundFeedHandshakeInput): Promise<InboundFeedHandshakeResult> {
      const input = inboundFeedHandshakeInputSchema.parse(rawInput)
      const scopeRes = normalizeEncounterScopeResolution(options.resolveScope, {
        workspaceId: input.workspaceId,
        epoch: input.epoch,
      })
      if (scopeRes.status === 'ambiguous') {
        return inboundFeedHandshakeResultSchema.parse({
          status: 'unknown',
          provider: 'internal',
          errorCode: 'invalid-response',
          retryable: false,
          reason: `存在多个活跃工作区（${scopeRes.workspaceIds.join(', ')}），请显式传入 workspaceId 与 epoch`,
        })
      }
      if (scopeRes.status === 'not-found') {
        return inboundFeedHandshakeResultSchema.parse({
          status: 'unknown',
          provider: 'internal',
          errorCode: 'invalid-response',
          retryable: false,
          reason: `未找到工作区 "${scopeRes.workspaceId}" 的活跃 Epoch`,
        })
      }
      return inboundFeedHandshakeResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        sourceSystem: input.sourceSystem,
        subscriptionStatus: 'active',
        heartbeatIntervalMs,
        supportsFetchById: true,
        supportsSequenceBackfill: true,
        handshookAt: now().toISOString(),
        ...(input.cursorToken === undefined ? {} : { cursorToken: input.cursorToken }),
      })
    },
    async pullEvents(rawInput: InboundFeedPullInput): Promise<PatientEncounterFeedPullResult> {
      const input = inboundFeedPullInputSchema.parse(rawInput)
      const effectiveAfterSequence = resolveInboundFeedAfterSequence(input)
      const scopeRes = normalizeEncounterScopeResolution(options.resolveScope, {
        workspaceId: input.workspaceId,
        epoch: input.epoch,
      })
      if (scopeRes.status === 'ambiguous') {
        return patientEncounterFeedPullResultSchema.parse({
          status: 'unknown',
          provider: 'internal',
          errorCode: 'invalid-response',
          retryable: false,
          reason: `存在多个活跃工作区（${scopeRes.workspaceIds.join(', ')}），请显式传入 workspaceId 与 epoch`,
        })
      }
      if (scopeRes.status === 'not-found') {
        return patientEncounterFeedPullResultSchema.parse({
          status: 'unknown',
          provider: 'internal',
          errorCode: 'invalid-response',
          retryable: false,
          reason: `未找到工作区 "${scopeRes.workspaceId}" 的活跃 Epoch`,
        })
      }
      const nowIso = now().toISOString()
      const feed = scopeRes.status === 'empty'
        ? { entries: [], hasMore: false, latestSequence: undefined }
        : options.fhir.listChangeFeed(scopeRes.scope, 'Encounter', {
            afterSequence: effectiveAfterSequence,
            fromSequence: input.fromSequence,
            toSequence: input.toSequence,
            limit: input.limit ?? 100,
          })
      const events: PatientEncounterFeedEnvelope[] = feed.entries.map((entry) => {
        const record = entry.resource as Record<string, unknown>
        const { payload, occurredAt } = toEncounterPayload(input.sourceSystem, record, nowIso)
        return {
          portKey: 'patient-encounter-feed',
          sourceSystem: input.sourceSystem,
          messageId: `internal-encounter:${payload.externalEncounterId ?? entry.resourceId}:v${entry.versionId}:seq${entry.sequence}`,
          sequence: entry.sequence,
          cursorToken: `seq:${entry.sequence}`,
          occurredAt,
          eventKind: 'event',
          revision: {
            action: 'update',
            sourceRevision: String(entry.versionId),
          },
          payload,
        }
      })

      const lastItem = events[events.length - 1]
      return patientEncounterFeedPullResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        sourceSystem: input.sourceSystem,
        events,
        ...(lastItem === undefined ? {} : { nextCursorToken: `seq:${lastItem.sequence}` }),
        ...(feed.latestSequence === undefined ? {} : { latestSequence: feed.latestSequence }),
        hasMore: feed.hasMore,
      })
    },
    async fetchById(
      rawInput: InboundAuthoritativeFetchInput,
    ): Promise<PatientEncounterAuthoritativeFetchResult> {
      const input = inboundAuthoritativeFetchInputSchema.parse(rawInput)
      const scopeRes = normalizeEncounterScopeResolution(options.resolveScope, {
        workspaceId: input.workspaceId,
        epoch: input.epoch,
      })
      if (scopeRes.status === 'ambiguous') {
        return patientEncounterAuthoritativeFetchResultSchema.parse({
          status: 'unknown',
          provider: 'internal',
          errorCode: 'invalid-response',
          retryable: false,
          reason: `存在多个活跃工作区（${scopeRes.workspaceIds.join(', ')}），请显式传入 workspaceId 与 epoch`,
        })
      }
      if (scopeRes.status === 'not-found') {
        return patientEncounterAuthoritativeFetchResultSchema.parse({
          status: 'unknown',
          provider: 'internal',
          errorCode: 'invalid-response',
          retryable: false,
          reason: `未找到工作区 "${scopeRes.workspaceId}" 的活跃 Epoch`,
        })
      }
      if (scopeRes.status !== 'resolved') {
        return patientEncounterAuthoritativeFetchResultSchema.parse({
          status: 'not-found',
          provider: 'internal',
          sourceSystem: input.sourceSystem,
          sourceId: input.sourceId,
          reason: '当前工作区尚无活跃就诊上下文',
        })
      }
      try {
        const resource = options.fhir.read(scopeRes.scope, 'Encounter', input.sourceId) as Record<string, unknown>
        const nowIso = now().toISOString()
        const { payload } = toEncounterPayload(input.sourceSystem, resource, nowIso)
        const versionId = safeString((resource.meta as { versionId?: unknown } | undefined)?.versionId) ?? '1'
        return patientEncounterAuthoritativeFetchResultSchema.parse({
          status: 'found',
          provider: 'internal',
          sourceSystem: input.sourceSystem,
          sourceId: input.sourceId,
          sourceRevision: versionId,
          retrievedAt: nowIso,
          payload,
        })
      } catch (error) {
        if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') {
          return patientEncounterAuthoritativeFetchResultSchema.parse({
            status: 'not-found',
            provider: 'internal',
            sourceSystem: input.sourceSystem,
            sourceId: input.sourceId,
          })
        }
        throw error
      }
    },
  }
}

export interface InternalExternalClinicalWriteProviderOptions {
  readonly sourceSystem?: string | undefined
  readonly supportedWriteKinds?: readonly ExternalClinicalWriteKind[] | undefined
  readonly supportsExpectedVersion?: boolean | undefined
  readonly supportsRevision?: boolean | undefined
  readonly supportsStatusPush?: boolean | undefined
  readonly heartbeatIntervalMs?: number | undefined
  readonly maxBatchSize?: number | undefined
  readonly initialPatientVersions?: Readonly<Record<string, number>> | undefined
  readonly now?: (() => Date) | undefined
}

interface StoredInternalWriteReceipt {
  readonly payloadHash: string
  readonly externalReceiptId: string
  readonly recordedAt: string
  readonly changesetId: string
  readonly writeKind: ExternalClinicalWriteKind
  readonly patientId: string
  downstreamStatus: ExternalClinicalWriteDownstreamState
}

/**
 * Built-in `internal` contract helper for `external-clinical-write` (NOT
 * auto-registered by `outpatient` in runtime slices, where unbound ports fall
 * through to the kernel `unconnected` default unless bound via `externalPorts`).
 * Declares configured capabilities, enforces deterministic idempotency-key
 * deduplication & payload-conflict rejection, tracks post-submission downstream
 * status on receipts looked up by the original `idempotencyKey`, and exposes
 * status-stream handshake & polling only when `supportsStatusPush` is enabled.
 */
export function createInternalExternalClinicalWriteProvider(
  options: InternalExternalClinicalWriteProviderOptions = {},
): ExternalClinicalWritePort {
  const sourceSystem = options.sourceSystem ?? 'clinmesh-internal'
  const supportedWriteKinds: ExternalClinicalWriteKind[] = [
    ...(options.supportedWriteKinds ?? [
      'clinical-note-draft',
      'diagnosis-draft',
      'document-archive',
    ]),
  ]
  const supportedKindSet = new Set<ExternalClinicalWriteKind>(supportedWriteKinds)
  const supportsExpectedVersion = options.supportsExpectedVersion ?? true
  const supportsRevision = options.supportsRevision ?? true
  const supportsStatusPush = options.supportsStatusPush ?? false
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_INTERNAL_HEARTBEAT_MS
  const maxBatchSize = options.maxBatchSize ?? 20
  const now = options.now ?? (() => new Date())
  const receipts = new Map<string, StoredInternalWriteReceipt>()
  const patientVersions = new Map<string, number>(Object.entries(options.initialPatientVersions ?? {}))
  const statusEvents: ExternalClinicalWriteStatusEnvelope[] = []
  let sequence = 0
  let streamSequence = 0

  return {
    portKey: 'external-clinical-write',
    provider: 'internal',
    async getCapabilities(): Promise<ExternalClinicalWriteCapabilities> {
      return externalClinicalWriteCapabilitiesSchema.parse({
        provider: 'internal',
        supportedWriteKinds,
        supportsExpectedVersion,
        supportsRevision,
        supportsReceiptLookup: true,
        supportsStatusPush,
        maxBatchSize,
        readOnly: supportedWriteKinds.length === 0,
      })
    },
    async submitCommand(
      rawInput: ExternalClinicalWriteSubmitInput,
    ): Promise<OutboundWriteSubmitResult> {
      const input = externalClinicalWriteSubmitInputSchema.parse(rawInput)
      if (!supportedKindSet.has(input.writeKind)) {
        return outboundWriteSubmitResultSchema.parse({
          status: 'unsupported',
          provider: 'internal',
          idempotencyKey: input.idempotencyKey,
          reason: `当前内置临床写入提供方不支持指令类型 "${input.writeKind}"`,
          reconciliationState: 'none',
        })
      }

      if (input.replacesExternalId !== undefined && !supportsRevision) {
        return outboundWriteSubmitResultSchema.parse({
          status: 'unsupported',
          provider: 'internal',
          idempotencyKey: input.idempotencyKey,
          reason: '当前内置临床写入提供方不支持回写修订（supportsRevision=false）',
          reconciliationState: 'none',
        })
      }

      const payloadHash = canonicalJsonHash({
        changesetId: input.changesetId,
        stepIndex: input.stepIndex,
        writeKind: input.writeKind,
        patientId: input.patientId,
        encounterId: input.encounterId ?? null,
        expectedVersion: input.expectedVersion ?? null,
        replacesExternalId: input.replacesExternalId ?? null,
        approvedByActorId: input.approvedByActorId,
        payload: input.payload,
      })
      const existing = receipts.get(input.idempotencyKey)
      if (existing !== undefined) {
        if (existing.payloadHash !== payloadHash) {
          return outboundWriteSubmitResultSchema.parse({
            status: 'rejected',
            provider: 'internal',
            idempotencyKey: input.idempotencyKey,
            rejectionCode: 'IDEMPOTENCY_KEY_CONFLICT',
            reason: '原幂等键已对应不同临床写入载荷，拒绝覆写提交',
            retryable: false,
            reconciliationState: 'none',
          })
        }
        return outboundWriteSubmitResultSchema.parse({
          status: 'submitted',
          provider: 'internal',
          idempotencyKey: input.idempotencyKey,
          externalReceiptId: existing.externalReceiptId,
          acceptedAt: existing.recordedAt,
          externalStatus: 'accepted-internal',
          reconciliationState: 'none',
          replayed: true,
        })
      }

      const currentVersion = patientVersions.get(input.patientId)
      if (
        supportsExpectedVersion
        && currentVersion !== undefined
        && input.expectedVersion !== undefined
        && input.expectedVersion !== currentVersion
      ) {
        return outboundWriteSubmitResultSchema.parse({
          status: 'rejected',
          provider: 'internal',
          idempotencyKey: input.idempotencyKey,
          rejectionCode: 'EXPECTED_VERSION_MISMATCH',
          reason: `目标患者上下文版本冲突（期望 ${input.expectedVersion}，当前 ${currentVersion}）`,
          retryable: false,
          reconciliationState: 'none',
        })
      }

      sequence += 1
      const recordedAt = now().toISOString()
      const externalReceiptId = `internal-clinical-write-${sequence}`
      const initialDownstreamStatus: ExternalClinicalWriteDownstreamState = {
        status: 'accepted',
        stateSequence: 1,
        updatedAt: recordedAt,
      }
      receipts.set(input.idempotencyKey, {
        payloadHash,
        externalReceiptId,
        recordedAt,
        changesetId: input.changesetId,
        writeKind: input.writeKind,
        patientId: input.patientId,
        downstreamStatus: initialDownstreamStatus,
      })
      if (supportsExpectedVersion) {
        const baseVersion = currentVersion ?? input.expectedVersion
        if (baseVersion !== undefined) {
          patientVersions.set(input.patientId, baseVersion + 1)
        }
      }

      if (supportsStatusPush) {
        streamSequence += 1
        statusEvents.push({
          portKey: 'external-clinical-write',
          sourceSystem,
          messageId: `internal-write-status:${externalReceiptId}:seq-${streamSequence}`,
          streamSequence,
          cursorToken: `seq:${streamSequence}`,
          occurredAt: recordedAt,
          eventKind: 'status',
          entityId: input.idempotencyKey,
          stateSequence: initialDownstreamStatus.stateSequence,
          payload: {
            sourceSystem,
            idempotencyKey: input.idempotencyKey,
            externalReceiptId,
            changesetId: input.changesetId,
            writeKind: input.writeKind,
            patientId: input.patientId,
            downstreamStatus: initialDownstreamStatus,
          },
        })
      }

      return outboundWriteSubmitResultSchema.parse({
        status: 'submitted',
        provider: 'internal',
        idempotencyKey: input.idempotencyKey,
        externalReceiptId,
        acceptedAt: recordedAt,
        externalStatus: 'accepted-internal',
        reconciliationState: 'none',
      })
    },
    async lookupReceipt(
      rawInput: OutboundWriteReceiptLookupInput,
    ): Promise<OutboundWriteReceiptLookupResult> {
      const input = outboundWriteReceiptLookupInputSchema.parse(rawInput)
      const existing = receipts.get(input.idempotencyKey)
      if (existing === undefined) {
        return outboundWriteReceiptLookupResultSchema.parse({
          status: 'not-found',
          provider: 'internal',
          idempotencyKey: input.idempotencyKey,
        })
      }
      return outboundWriteReceiptLookupResultSchema.parse({
        status: 'found',
        provider: 'internal',
        idempotencyKey: input.idempotencyKey,
        submitStatus: 'submitted',
        externalReceiptId: existing.externalReceiptId,
        recordedAt: existing.recordedAt,
        reconciliationState: 'reconciled',
        downstreamStatus: existing.downstreamStatus,
      })
    },
    async handshake(
      rawInput: InboundStatusHandshakeInput,
    ): Promise<InboundStatusHandshakeResult> {
      const input = inboundStatusHandshakeInputSchema.parse(rawInput)
      if (!supportsStatusPush) {
        return inboundStatusHandshakeResultSchema.parse({
          status: 'unconnected',
          provider: 'unconnected',
          reason: '当前内置临床写入提供方未开启状态流推送（supportsStatusPush=false）',
        })
      }
      const sourceEvents = statusEvents.filter(event => event.sourceSystem === input.sourceSystem)
      const latestSequence = sourceEvents.length === 0
        ? undefined
        : sourceEvents[sourceEvents.length - 1]!.streamSequence
      return inboundStatusHandshakeResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        sourceSystem: input.sourceSystem,
        subscriptionStatus: 'active',
        heartbeatIntervalMs,
        supportsFetchById: false,
        supportsSequenceBackfill: true,
        ...(latestSequence === undefined ? {} : { latestSequence }),
        ...(input.cursorToken === undefined ? {} : { cursorToken: input.cursorToken }),
        handshookAt: now().toISOString(),
      })
    },
    async pollStatusUpdates(
      rawInput: InboundFeedPullInput,
    ): Promise<ExternalClinicalWriteStatusPollResult> {
      const input = inboundFeedPullInputSchema.parse(rawInput)
      if (!supportsStatusPush) {
        return externalClinicalWriteStatusPollResultSchema.parse({
          status: 'unconnected',
          provider: 'unconnected',
          reason: '当前内置临床写入提供方未开启状态流推送（supportsStatusPush=false）',
        })
      }
      const effectiveAfterSequence = resolveInboundFeedAfterSequence(input)
      const sourceEvents = statusEvents.filter(event => event.sourceSystem === input.sourceSystem)
      const filtered = sourceEvents.filter((event) => {
        if (effectiveAfterSequence !== undefined && event.streamSequence <= effectiveAfterSequence) return false
        if (input.fromSequence !== undefined && event.streamSequence < input.fromSequence) return false
        if (input.toSequence !== undefined && event.streamSequence > input.toSequence) return false
        return true
      })
      const limit = input.limit ?? 100
      const page = filtered.slice(0, limit)
      const last = page[page.length - 1]
      const latestSequence = sourceEvents.length === 0
        ? undefined
        : sourceEvents[sourceEvents.length - 1]!.streamSequence
      return externalClinicalWriteStatusPollResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        sourceSystem: input.sourceSystem,
        events: page,
        ...(last === undefined ? {} : { nextCursorToken: `seq:${last.streamSequence}` }),
        ...(latestSequence === undefined ? {} : { latestSequence }),
        hasMore: filtered.length > page.length,
      })
    },
  }
}

export interface InternalPatientChannelProviderOptions {
  /** Optional shared HMAC secret for local/sandbox callback signature verification. */
  readonly callbackHmacSecret?: string | undefined
  readonly now?: (() => Date) | undefined
}

interface StoredNotificationDispatch {
  readonly payloadHash: string
  readonly externalDeliveryId: string
  readonly acceptedAt: string
}

/**
 * Built-in `internal` contract helper for `patient-channel` (NOT auto-registered
 * by `outpatient` in runtime slices, where unbound ports fall through to the
 * kernel `unconnected` default unless bound via `externalPorts`).
 */
export function createInternalPatientChannelProvider(
  options: InternalPatientChannelProviderOptions = {},
): PatientChannelPort {
  const now = options.now ?? (() => new Date())
  const dispatches = new Map<string, StoredNotificationDispatch>()
  let sequence = 0

  const dispatchIdempotent = (
    notificationId: string,
    idempotencyKey: string,
    payloadHash: string,
    prefix: string,
  ): OutboundNotificationDispatchResult => {
    const existing = dispatches.get(idempotencyKey)
    if (existing !== undefined) {
      if (existing.payloadHash !== payloadHash) {
        return outboundNotificationDispatchResultSchema.parse({
          status: 'rejected',
          provider: 'internal',
          notificationId,
          idempotencyKey,
          rejectionCode: 'IDEMPOTENCY_KEY_CONFLICT',
          reason: '患者通道幂等键已绑定不同通知内容',
          retryable: false,
        })
      }
      return outboundNotificationDispatchResultSchema.parse({
        status: 'accepted',
        provider: 'internal',
        notificationId,
        idempotencyKey,
        externalDeliveryId: existing.externalDeliveryId,
        acceptedAt: existing.acceptedAt,
        deliveryState: 'queued',
        replayed: true,
      })
    }

    sequence += 1
    const acceptedAt = now().toISOString()
    const externalDeliveryId = `${prefix}-${sequence}`
    dispatches.set(idempotencyKey, {
      payloadHash,
      externalDeliveryId,
      acceptedAt,
    })
    return outboundNotificationDispatchResultSchema.parse({
      status: 'accepted',
      provider: 'internal',
      notificationId,
      idempotencyKey,
      externalDeliveryId,
      acceptedAt,
      deliveryState: 'queued',
    })
  }

  return {
    portKey: 'patient-channel',
    provider: 'internal',
    async sendNotification(
      rawInput: PatientChannelNotificationInput,
    ): Promise<OutboundNotificationDispatchResult> {
      const input = patientChannelNotificationInputSchema.parse(rawInput)
      return dispatchIdempotent(
        input.notificationId,
        input.idempotencyKey,
        canonicalJsonHash({
          kind: 'notification',
          patientId: input.patientId,
          channel: input.channel,
          templateCode: input.templateCode,
          title: input.title,
          bodySummary: input.bodySummary,
          variables: input.variables ?? null,
        }),
        'internal-patient-msg',
      )
    },
    async initiateOutboundCall(
      rawInput: PatientChannelOutboundCallInput,
    ): Promise<OutboundNotificationDispatchResult> {
      const input = patientChannelOutboundCallInputSchema.parse(rawInput)
      return dispatchIdempotent(
        input.callId,
        input.idempotencyKey,
        canonicalJsonHash({
          kind: 'outbound-call',
          patientId: input.patientId,
          scriptCode: input.scriptCode,
          scheduledAt: input.scheduledAt ?? null,
        }),
        'internal-patient-call',
      )
    },
    async verifyInboundCallbackSignature(
      rawInput: InboundCallbackSignatureInput,
    ): Promise<InboundCallbackVerificationResult> {
      const input = inboundCallbackSignatureInputSchema.parse(rawInput)
      if (input.signatureHeader.trim().length === 0) {
        return inboundCallbackVerificationResultSchema.parse({
          valid: false,
          provider: 'internal',
          reasonCode: 'signature-missing',
          reason: '入站回调缺少签名头',
        })
      }
      if (options.callbackHmacSecret === undefined || options.callbackHmacSecret.length === 0) {
        return inboundCallbackVerificationResultSchema.parse({
          valid: false,
          provider: 'internal',
          reasonCode: 'unknown-key',
          reason: '内置患者通道未配置回调验签密钥',
        })
      }
      if (input.timestampHeader !== undefined) {
        const tsMs = Date.parse(input.timestampHeader)
        const maxSkewMs = (input.maxClockSkewSeconds ?? 300) * 1_000
        if (!Number.isFinite(tsMs) || Math.abs(now().getTime() - tsMs) > maxSkewMs) {
          return inboundCallbackVerificationResultSchema.parse({
            valid: false,
            provider: 'internal',
            reasonCode: 'timestamp-expired',
            reason: '入站回调时间戳已过期或超出允许时钟偏差',
          })
        }
      }
      const signingPayload = input.timestampHeader === undefined
        ? input.rawBody
        : `${input.timestampHeader}.${input.rawBody}`
      const expected = createHmac('sha256', options.callbackHmacSecret)
        .update(signingPayload)
        .digest('hex')
      const actualBuf = Buffer.from(input.signatureHeader.trim(), 'utf8')
      const expectedBuf = Buffer.from(expected, 'utf8')
      if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
        return inboundCallbackVerificationResultSchema.parse({
          valid: false,
          provider: 'internal',
          reasonCode: 'signature-invalid',
          reason: '入站回调签名验签失败',
        })
      }
      return inboundCallbackVerificationResultSchema.parse({
        valid: true,
        provider: 'internal',
        sourceSystem: input.sourceSystem,
        verifiedAt: now().toISOString(),
        ...(input.keyId === undefined ? {} : { keyId: input.keyId }),
        algorithm: 'hmac-sha256',
      })
    },
    parseVerifiedCallback(
      rawInput: PatientChannelCallbackParseInput,
    ): PatientChannelCallbackParseResult {
      const input = patientChannelCallbackParseInputSchema.parse(rawInput)
      if (!input.verification.valid) {
        return patientChannelCallbackParseResultSchema.parse({
          status: 'rejected',
          failureKind: 'signature-invalid',
          reason: input.verification.reason,
        })
      }
      let decoded: unknown
      try {
        decoded = JSON.parse(input.rawBody)
      } catch {
        return patientChannelCallbackParseResultSchema.parse({
          status: 'rejected',
          failureKind: 'parse-error',
          reason: '回调正文不是合法 JSON',
        })
      }
      const parsed = patientChannelInboundCallbackPayloadSchema.safeParse(decoded)
      if (!parsed.success) {
        return patientChannelCallbackParseResultSchema.parse({
          status: 'rejected',
          failureKind: 'schema-invalid',
          reason: parsed.error.issues.map(issue => issue.message).join('; ') || '回调载荷不符合 schema',
        })
      }
      return patientChannelCallbackParseResultSchema.parse({
        status: 'parsed',
        payload: parsed.data,
      })
    },
  }
}
