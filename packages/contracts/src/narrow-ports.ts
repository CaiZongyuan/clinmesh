import { z } from 'zod'
import { clinicalFactSubjectKindSchema } from './clinical-fact-ledger.ts'
import { visibleSourceClinicalSchema } from './doctor-history.ts'
import {
  CAPABILITY_PORT_KEYS,
  capabilityPortKeySchema,
  capabilityProviderSchema,
  contractModuleIdSchema,
  paymentGatePolicySchema,
  type CapabilityPortKey,
  type CapabilityProvider,
  type PaymentGatePolicy,
} from './runtime-assembly.ts'

export {
  CAPABILITY_PORT_KEYS,
  capabilityPortKeySchema,
  capabilityProviderSchema,
  paymentGatePolicySchema,
  type CapabilityPortKey,
  type CapabilityProvider,
  type PaymentGatePolicy,
}

const nonBlankStringSchema = z.string().trim().min(1)
const isoDatetimeSchema = z.iso.datetime({ offset: true })
const calendarDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD calendar date')
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/i, 'Expected 64-character SHA-256 hex digest')

export const NARROW_PORT_DIRECTIONS = ['inbound', 'outbound', 'bidirectional'] as const
export const narrowPortDirectionSchema = z.enum(NARROW_PORT_DIRECTIONS)
export type NarrowPortDirection = z.infer<typeof narrowPortDirectionSchema>

export const NARROW_PORT_RELIABILITY_CATEGORIES = [
  'sync-query',
  'inbound-data-feed',
  'inbound-status-stream',
  'outbound-write',
  'outbound-notification',
] as const
export const narrowPortReliabilityCategorySchema = z.enum(NARROW_PORT_RELIABILITY_CATEGORIES)
export type NarrowPortReliabilityCategory = z.infer<typeof narrowPortReliabilityCategorySchema>

export const narrowPortDescriptorSchema = z.object({
  portKey: capabilityPortKeySchema,
  direction: narrowPortDirectionSchema,
  reliabilityCategory: narrowPortReliabilityCategorySchema,
  internalProviderModule: contractModuleIdSchema,
  consumerModules: z.array(contractModuleIdSchema).min(1),
  summaryZh: nonBlankStringSchema,
}).strict()

export type NarrowPortDescriptor = z.infer<typeof narrowPortDescriptorSchema>

export const NARROW_PORT_CATALOG: Readonly<Record<CapabilityPortKey, NarrowPortDescriptor>> = {
  'staff-identity': {
    portKey: 'staff-identity',
    direction: 'inbound',
    reliabilityCategory: 'sync-query',
    internalProviderModule: 'identity',
    consumerModules: ['identity'],
    summaryZh: '外部工号、单点登录或 CA 断言映射到执业人员与岗位',
  },
  'patient-encounter-feed': {
    portKey: 'patient-encounter-feed',
    direction: 'inbound',
    reliabilityCategory: 'inbound-data-feed',
    internalProviderModule: 'outpatient',
    consumerModules: ['clinical-evidence', 'outpatient'],
    summaryZh: '患者主索引、门急诊与在院流、出院小结快照入站数据流',
  },
  'service-request-feed': {
    portKey: 'service-request-feed',
    direction: 'inbound',
    reliabilityCategory: 'inbound-data-feed',
    internalProviderModule: 'diagnostics',
    consumerModules: ['clinical-evidence', 'diagnostics'],
    summaryZh: '院内已开立的检查检验申请单入站数据流',
  },
  'diagnostic-report-feed': {
    portKey: 'diagnostic-report-feed',
    direction: 'inbound',
    reliabilityCategory: 'inbound-data-feed',
    internalProviderModule: 'diagnostics',
    consumerModules: ['clinical-evidence', 'diagnostics'],
    summaryZh: '检验检查病理报告及修订、更正、补充、撤回入站数据流',
  },
  'critical-alert-status': {
    portKey: 'critical-alert-status',
    direction: 'inbound',
    reliabilityCategory: 'inbound-status-stream',
    internalProviderModule: 'diagnostics',
    consumerModules: ['cds', 'outpatient', 'inpatient'],
    summaryZh: '医院既有危急值标记与处置状态只读入站状态流',
  },
  'medication-list': {
    portKey: 'medication-list',
    direction: 'inbound',
    reliabilityCategory: 'sync-query',
    internalProviderModule: 'pharmacy',
    consumerModules: ['cds', 'outpatient', 'inpatient'],
    summaryZh: '患者在用药清单同步查询（严格三态返回，禁止空数组冒充无在用药）',
  },
  'payment-gate-policy': {
    portKey: 'payment-gate-policy',
    direction: 'inbound',
    reliabilityCategory: 'sync-query',
    internalProviderModule: 'billing',
    consumerModules: ['outpatient', 'diagnostics', 'billing'],
    summaryZh: '收费门禁策略同步查询（required / external / waived）',
  },
  'charge-capture': {
    portKey: 'charge-capture',
    direction: 'outbound',
    reliabilityCategory: 'outbound-write',
    internalProviderModule: 'billing',
    consumerModules: ['billing'],
    summaryZh: '计费事件出站写入医院计费接口（默认不发送）',
  },
  'external-clinical-write': {
    portKey: 'external-clinical-write',
    direction: 'outbound',
    reliabilityCategory: 'outbound-write',
    internalProviderModule: 'outpatient',
    consumerModules: ['outpatient', 'inpatient', 'agent-runtime'],
    summaryZh: '临床签批指令受控出站写入（能力声明、确定性幂等键四态提交、回执含下游状态与状态流推送）',
  },
  'external-evidence-source': {
    portKey: 'external-evidence-source',
    direction: 'inbound',
    reliabilityCategory: 'sync-query',
    internalProviderModule: 'clinical-evidence',
    consumerModules: ['clinical-evidence'],
    summaryZh: '院外互认档案与本地上传解析批次同步查询',
  },
  'patient-channel': {
    portKey: 'patient-channel',
    direction: 'bidirectional',
    reliabilityCategory: 'outbound-notification',
    internalProviderModule: 'outpatient',
    consumerModules: ['outpatient', 'agent-runtime'],
    summaryZh: '患者通道出站通知、外呼与入站回调验签契约',
  },
}

export const INBOUND_DATA_FEED_PORT_KEYS = [
  'patient-encounter-feed',
  'service-request-feed',
  'diagnostic-report-feed',
] as const satisfies readonly CapabilityPortKey[]

export const inboundDataFeedPortKeySchema = z.enum(INBOUND_DATA_FEED_PORT_KEYS)
export type InboundDataFeedPortKey = z.infer<typeof inboundDataFeedPortKeySchema>

export const INBOUND_PIPELINE_PORT_KEYS = [
  'patient-encounter-feed',
  'service-request-feed',
  'diagnostic-report-feed',
  'critical-alert-status',
  'external-clinical-write',
  'patient-channel',
] as const satisfies readonly CapabilityPortKey[]

export const inboundPipelinePortKeySchema = z.enum(INBOUND_PIPELINE_PORT_KEYS)
export type InboundPipelinePortKey = z.infer<typeof inboundPipelinePortKeySchema>

// ── 1. Synchronous Query Reliability Contract ────────────────────────────────

export const SYNC_QUERY_ERROR_CODES = [
  'unconnected',
  'timeout',
  'upstream-unavailable',
  'invalid-response',
  'unauthorized',
  'forbidden',
  'revoked',
  'conflict',
  'unknown',
] as const

export const syncQueryErrorCodeSchema = z.enum(SYNC_QUERY_ERROR_CODES)
export type SyncQueryErrorCode = z.infer<typeof syncQueryErrorCodeSchema>

export const syncQueryOptionsSchema = z.object({
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict()

export type SyncQueryOptions = z.infer<typeof syncQueryOptionsSchema>

export const connectedCapabilityProviderSchema = z.enum(['internal', 'external-adapter'])
export type ConnectedCapabilityProvider = z.infer<typeof connectedCapabilityProviderSchema>

export const syncQueryUnconnectedResultSchema = z.object({
  status: z.literal('unconnected'),
  provider: z.literal('unconnected'),
  reason: nonBlankStringSchema,
}).strict()

export type SyncQueryUnconnectedResult = z.infer<typeof syncQueryUnconnectedResultSchema>

export const syncQueryUnknownResultSchema = z.object({
  status: z.literal('unknown'),
  provider: connectedCapabilityProviderSchema,
  reason: nonBlankStringSchema,
  errorCode: syncQueryErrorCodeSchema.optional(),
  retryable: z.boolean().optional(),
}).strict()

export type SyncQueryUnknownResult = z.infer<typeof syncQueryUnknownResultSchema>

export function createSyncQueryResultSchema<TData extends z.ZodTypeAny>(dataSchema: TData) {
  return z.discriminatedUnion('status', [
    z.object({
      status: z.literal('ready'),
      provider: connectedCapabilityProviderSchema,
      retrievedAt: isoDatetimeSchema.optional(),
      sourceSystem: nonBlankStringSchema.optional(),
      data: dataSchema,
    }).strict(),
    syncQueryUnconnectedResultSchema,
    syncQueryUnknownResultSchema,
  ])
}

export type SyncQueryResult<TData> =
  | {
      readonly status: 'ready'
      readonly provider: ConnectedCapabilityProvider
      readonly retrievedAt?: string | undefined
      readonly sourceSystem?: string | undefined
      readonly data: TData
    }
  | SyncQueryUnconnectedResult
  | SyncQueryUnknownResult

// ── 2. Inbound Data Feed Reliability Contract ────────────────────────────────

export const INBOUND_FEED_EVENT_KINDS = ['handshake', 'heartbeat', 'event'] as const
export const inboundFeedEventKindSchema = z.enum(INBOUND_FEED_EVENT_KINDS)
export type InboundFeedEventKind = z.infer<typeof inboundFeedEventKindSchema>

export const INBOUND_SUBSCRIPTION_STATUSES = ['handshaking', 'active', 'suspended'] as const
export const inboundSubscriptionStatusSchema = z.enum(INBOUND_SUBSCRIPTION_STATUSES)
export type InboundSubscriptionStatus = z.infer<typeof inboundSubscriptionStatusSchema>

export const INBOUND_REVISION_ACTIONS = [
  'create',
  'update',
  'amend',
  'correct',
  'append',
  'retract',
  'cancel',
] as const
export const inboundRevisionActionSchema = z.enum(INBOUND_REVISION_ACTIONS)
export type InboundRevisionAction = z.infer<typeof inboundRevisionActionSchema>

export const INBOUND_DEAD_LETTER_FAILURE_KINDS = [
  'parse-error',
  'schema-invalid',
  'idempotency-conflict',
  'unsupported-status',
  'unmapped-code',
  'patient-unmatched',
  'signature-invalid',
  'handler-error',
] as const
export const inboundDeadLetterFailureKindSchema = z.enum(INBOUND_DEAD_LETTER_FAILURE_KINDS)
export type InboundDeadLetterFailureKind = z.infer<typeof inboundDeadLetterFailureKindSchema>

export const inboundRevisionMetadataSchema = z.object({
  action: inboundRevisionActionSchema,
  sourceRevision: nonBlankStringSchema.optional(),
  supersedesSourceRevision: nonBlankStringSchema.optional(),
  sourceIssuedAt: isoDatetimeSchema.optional(),
  postFinalRevision: z.boolean().optional(),
  contentSha256: sha256HexSchema.optional(),
}).strict()

export type InboundRevisionMetadata = z.infer<typeof inboundRevisionMetadataSchema>

export const inboundFeedHandshakeInputSchema = z.object({
  sourceSystem: nonBlankStringSchema,
  workspaceId: nonBlankStringSchema.optional(),
  epoch: nonBlankStringSchema.optional(),
  cursorToken: nonBlankStringSchema.optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict()

export type InboundFeedHandshakeInput = z.infer<typeof inboundFeedHandshakeInputSchema>

export const inboundFeedHandshakeResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    provider: connectedCapabilityProviderSchema,
    sourceSystem: nonBlankStringSchema,
    subscriptionStatus: inboundSubscriptionStatusSchema,
    heartbeatIntervalMs: z.number().int().positive(),
    supportsFetchById: z.boolean(),
    supportsSequenceBackfill: z.boolean(),
    latestSequence: z.number().int().nonnegative().optional(),
    cursorToken: nonBlankStringSchema.optional(),
    handshookAt: isoDatetimeSchema,
  }).strict(),
  syncQueryUnconnectedResultSchema,
  syncQueryUnknownResultSchema,
])

export type InboundFeedHandshakeResult = z.infer<typeof inboundFeedHandshakeResultSchema>

export const inboundFeedPullInputSchema = z.object({
  sourceSystem: nonBlankStringSchema,
  workspaceId: nonBlankStringSchema.optional(),
  epoch: nonBlankStringSchema.optional(),
  cursorToken: nonBlankStringSchema.optional(),
  afterSequence: z.number().int().nonnegative().optional(),
  fromSequence: z.number().int().nonnegative().optional(),
  toSequence: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(500).optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict().refine(
  input => input.fromSequence === undefined
    || input.toSequence === undefined
    || input.fromSequence <= input.toSequence,
  { message: 'fromSequence must be less than or equal to toSequence' },
)

export type InboundFeedPullInput = z.infer<typeof inboundFeedPullInputSchema>

const SEQUENCE_CURSOR_TOKEN_PATTERN = /^seq:(\d+)$/

/**
 * Decodes and validates a sequence continuation cursor token (`seq:<non-negative-integer>`).
 */
export function parseSequenceCursorToken(cursorToken: string): number {
  const trimmed = cursorToken.trim()
  const match = SEQUENCE_CURSOR_TOKEN_PATTERN.exec(trimmed)
  if (match === null) {
    throw new Error(`Invalid inbound feed cursorToken "${cursorToken}"; expected format "seq:<non-negative-integer>"`)
  }
  const sequence = Number(match[1])
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new Error(`Invalid inbound feed cursorToken sequence "${cursorToken}"`)
  }
  return sequence
}

/**
 * Resolves the effective `afterSequence` from `afterSequence` and/or `cursorToken`.
 * Validates `cursorToken` whenever supplied and rejects conflicting values when both are given.
 */
export function resolveInboundFeedAfterSequence(
  input: Pick<InboundFeedPullInput, 'afterSequence' | 'cursorToken'>,
): number | undefined {
  const cursorSequence = input.cursorToken === undefined
    ? undefined
    : parseSequenceCursorToken(input.cursorToken)
  if (input.afterSequence !== undefined && cursorSequence !== undefined && input.afterSequence !== cursorSequence) {
    throw new Error(
      `Conflicting inbound feed continuation: afterSequence (${input.afterSequence}) does not match cursorToken (${input.cursorToken})`,
    )
  }
  return input.afterSequence ?? cursorSequence
}

export const inboundAuthoritativeFetchInputSchema = z.object({
  sourceSystem: nonBlankStringSchema,
  sourceId: nonBlankStringSchema,
  workspaceId: nonBlankStringSchema.optional(),
  epoch: nonBlankStringSchema.optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict()

export type InboundAuthoritativeFetchInput = z.infer<typeof inboundAuthoritativeFetchInputSchema>

export function createInboundFeedEnvelopeSchema<
  TPortKey extends z.ZodType<CapabilityPortKey>,
  TPayload extends z.ZodTypeAny,
>(portKeySchema: TPortKey, payloadSchema: TPayload) {
  const sharedFields = {
    portKey: portKeySchema,
    sourceSystem: nonBlankStringSchema,
    messageId: nonBlankStringSchema,
    sequence: z.number().int().nonnegative(),
    cursorToken: nonBlankStringSchema.optional(),
    occurredAt: isoDatetimeSchema,
    receivedAt: isoDatetimeSchema.optional(),
  }

  return z.discriminatedUnion('eventKind', [
    z.object({
      ...sharedFields,
      eventKind: z.literal('handshake'),
      subscriptionStatus: inboundSubscriptionStatusSchema,
      heartbeatIntervalMs: z.number().int().positive(),
    }).strict(),
    z.object({
      ...sharedFields,
      eventKind: z.literal('heartbeat'),
      heartbeatIntervalMs: z.number().int().positive(),
    }).strict(),
    z.object({
      ...sharedFields,
      eventKind: z.literal('event'),
      revision: inboundRevisionMetadataSchema.optional(),
      payload: payloadSchema,
    }).strict(),
  ])
}

export type InboundFeedEnvelope<TPortKey extends CapabilityPortKey, TPayload> =
  | {
      readonly portKey: TPortKey
      readonly sourceSystem: string
      readonly messageId: string
      readonly sequence: number
      readonly cursorToken?: string | undefined
      readonly occurredAt: string
      readonly receivedAt?: string | undefined
      readonly eventKind: 'handshake'
      readonly subscriptionStatus: InboundSubscriptionStatus
      readonly heartbeatIntervalMs: number
    }
  | {
      readonly portKey: TPortKey
      readonly sourceSystem: string
      readonly messageId: string
      readonly sequence: number
      readonly cursorToken?: string | undefined
      readonly occurredAt: string
      readonly receivedAt?: string | undefined
      readonly eventKind: 'heartbeat'
      readonly heartbeatIntervalMs: number
    }
  | {
      readonly portKey: TPortKey
      readonly sourceSystem: string
      readonly messageId: string
      readonly sequence: number
      readonly cursorToken?: string | undefined
      readonly occurredAt: string
      readonly receivedAt?: string | undefined
      readonly eventKind: 'event'
      readonly revision?: InboundRevisionMetadata | undefined
      readonly payload: TPayload
    }

export function createInboundFeedPullResultSchema<TEnvelope extends z.ZodTypeAny>(
  envelopeSchema: TEnvelope,
) {
  return z.discriminatedUnion('status', [
    z.object({
      status: z.literal('ready'),
      provider: connectedCapabilityProviderSchema,
      sourceSystem: nonBlankStringSchema,
      events: z.array(envelopeSchema),
      nextCursorToken: nonBlankStringSchema.optional(),
      latestSequence: z.number().int().nonnegative().optional(),
      hasMore: z.boolean(),
    }).strict(),
    syncQueryUnconnectedResultSchema,
    syncQueryUnknownResultSchema,
  ])
}

export type InboundFeedPullResult<TEnvelope> =
  | {
      readonly status: 'ready'
      readonly provider: ConnectedCapabilityProvider
      readonly sourceSystem: string
      readonly events: readonly TEnvelope[]
      readonly nextCursorToken?: string | undefined
      readonly latestSequence?: number | undefined
      readonly hasMore: boolean
    }
  | SyncQueryUnconnectedResult
  | SyncQueryUnknownResult

export function createInboundAuthoritativeFetchResultSchema<TPayload extends z.ZodTypeAny>(
  payloadSchema: TPayload,
) {
  return z.discriminatedUnion('status', [
    z.object({
      status: z.literal('found'),
      provider: connectedCapabilityProviderSchema,
      sourceSystem: nonBlankStringSchema,
      sourceId: nonBlankStringSchema,
      sourceRevision: nonBlankStringSchema.optional(),
      revision: inboundRevisionMetadataSchema.optional(),
      retrievedAt: isoDatetimeSchema,
      payload: payloadSchema,
    }).strict(),
    z.object({
      status: z.literal('not-found'),
      provider: connectedCapabilityProviderSchema,
      sourceSystem: nonBlankStringSchema,
      sourceId: nonBlankStringSchema,
      reason: nonBlankStringSchema.optional(),
    }).strict(),
    syncQueryUnconnectedResultSchema,
    syncQueryUnknownResultSchema,
  ])
}

export type InboundAuthoritativeFetchResult<TPayload> =
  | {
      readonly status: 'found'
      readonly provider: ConnectedCapabilityProvider
      readonly sourceSystem: string
      readonly sourceId: string
      readonly sourceRevision?: string | undefined
      readonly revision?: InboundRevisionMetadata | undefined
      readonly retrievedAt: string
      readonly payload: TPayload
    }
  | {
      readonly status: 'not-found'
      readonly provider: ConnectedCapabilityProvider
      readonly sourceSystem: string
      readonly sourceId: string
      readonly reason?: string | undefined
    }
  | SyncQueryUnconnectedResult
  | SyncQueryUnknownResult

export interface InboundDataFeedPort<TPortKey extends InboundDataFeedPortKey, TPayload> {
  readonly portKey: TPortKey
  readonly provider: CapabilityProvider
  handshake(input: InboundFeedHandshakeInput): Promise<InboundFeedHandshakeResult>
  pullEvents(
    input: InboundFeedPullInput,
  ): Promise<InboundFeedPullResult<InboundFeedEnvelope<TPortKey, TPayload>>>
  fetchById(
    input: InboundAuthoritativeFetchInput,
  ): Promise<InboundAuthoritativeFetchResult<TPayload>>
}

export type SequenceGapDetectionResult =
  | { readonly kind: 'contiguous' }
  | { readonly kind: 'duplicate-or-stale' }
  | {
      readonly kind: 'gap'
      readonly gapFromSequence: number
      readonly gapToSequence: number
    }

/**
 * Classifies an incoming feed sequence number relative to the last persisted
 * sequence watermark (`null` when no event has been processed yet).
 */
export function detectInboundSequenceGap(
  lastSequence: number | null,
  incomingSequence: number,
): SequenceGapDetectionResult {
  if (!Number.isInteger(incomingSequence) || incomingSequence < 0) {
    throw new RangeError(`incomingSequence must be a non-negative integer; got ${incomingSequence}`)
  }
  if (lastSequence === null) {
    return { kind: 'contiguous' }
  }
  if (!Number.isInteger(lastSequence) || lastSequence < 0) {
    throw new RangeError(`lastSequence must be null or a non-negative integer; got ${lastSequence}`)
  }
  if (incomingSequence <= lastSequence) {
    return { kind: 'duplicate-or-stale' }
  }
  if (incomingSequence === lastSequence + 1) {
    return { kind: 'contiguous' }
  }
  return {
    kind: 'gap',
    gapFromSequence: lastSequence + 1,
    gapToSequence: incomingSequence - 1,
  }
}

export function isInboundHeartbeatTimedOut(input: {
  readonly lastHeartbeatAt: string | null
  readonly now: string
  readonly heartbeatIntervalMs: number
  readonly graceMultiplier?: number | undefined
}): boolean {
  if (input.lastHeartbeatAt === null) return true
  const lastMs = Date.parse(input.lastHeartbeatAt)
  const nowMs = Date.parse(input.now)
  if (!Number.isFinite(lastMs) || !Number.isFinite(nowMs)) return true
  const multiplier = input.graceMultiplier ?? 2
  const allowedDelayMs = Math.max(1, input.heartbeatIntervalMs * multiplier)
  return nowMs - lastMs > allowedDelayMs
}

// ── 3. Inbound Status Stream Reliability Contract ────────────────────────────

export const INBOUND_STATUS_SYNC_STATUSES = ['ok', 'interrupted'] as const
export const inboundStatusSyncStatusSchema = z.enum(INBOUND_STATUS_SYNC_STATUSES)
export type InboundStatusSyncStatus = z.infer<typeof inboundStatusSyncStatusSchema>

export const INBOUND_STATUS_STREAM_EVENT_KINDS = ['handshake', 'heartbeat', 'status'] as const
export const inboundStatusStreamEventKindSchema = z.enum(INBOUND_STATUS_STREAM_EVENT_KINDS)
export type InboundStatusStreamEventKind = z.infer<typeof inboundStatusStreamEventKindSchema>

export const inboundStatusHandshakeInputSchema = inboundFeedHandshakeInputSchema
export type InboundStatusHandshakeInput = InboundFeedHandshakeInput

export const inboundStatusHandshakeResultSchema = inboundFeedHandshakeResultSchema
export type InboundStatusHandshakeResult = InboundFeedHandshakeResult

export function createInboundStatusStreamEnvelopeSchema<
  TPortKey extends z.ZodType<CapabilityPortKey>,
  TPayload extends z.ZodTypeAny,
>(portKeySchema: TPortKey, payloadSchema: TPayload) {
  const sharedFields = {
    portKey: portKeySchema,
    sourceSystem: nonBlankStringSchema,
    messageId: nonBlankStringSchema,
    streamSequence: z.number().int().nonnegative(),
    cursorToken: nonBlankStringSchema.optional(),
    occurredAt: isoDatetimeSchema,
  }

  return z.discriminatedUnion('eventKind', [
    z.object({
      ...sharedFields,
      eventKind: z.literal('handshake'),
      subscriptionStatus: inboundSubscriptionStatusSchema,
      heartbeatIntervalMs: z.number().int().positive(),
    }).strict(),
    z.object({
      ...sharedFields,
      eventKind: z.literal('heartbeat'),
      heartbeatIntervalMs: z.number().int().positive(),
    }).strict(),
    z.object({
      ...sharedFields,
      eventKind: z.literal('status'),
      entityId: nonBlankStringSchema,
      stateSequence: z.number().int().nonnegative(),
      payload: payloadSchema,
    }).strict(),
  ])
}

export type MonotonicStateComparison = 'advance' | 'duplicate' | 'regressed'

/**
 * Enforces strictly forward-only per-entity state sequence progression for
 * inbound status streams (`critical-alert-status`).
 */
export function compareMonotonicStateSequence(
  currentStateSequence: number | null,
  incomingStateSequence: number,
): MonotonicStateComparison {
  if (!Number.isInteger(incomingStateSequence) || incomingStateSequence < 0) {
    throw new RangeError(`incomingStateSequence must be a non-negative integer; got ${incomingStateSequence}`)
  }
  if (currentStateSequence === null) {
    return 'advance'
  }
  if (!Number.isInteger(currentStateSequence) || currentStateSequence < 0) {
    throw new RangeError(`currentStateSequence must be null or a non-negative integer; got ${currentStateSequence}`)
  }
  if (incomingStateSequence > currentStateSequence) return 'advance'
  if (incomingStateSequence === currentStateSequence) return 'duplicate'
  return 'regressed'
}

export function computeStatusStreamSyncStatus(input: {
  readonly lastHeartbeatAt: string | null
  readonly now: string
  readonly heartbeatIntervalMs: number
  readonly graceMultiplier?: number | undefined
}): InboundStatusSyncStatus {
  return isInboundHeartbeatTimedOut(input) ? 'interrupted' : 'ok'
}

// ── 4. Outbound Write Reliability Contract ───────────────────────────────────

export const deterministicIdempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9:._/-]+$/, 'Idempotency key must contain only deterministic ASCII key characters')

export type DeterministicIdempotencyKey = z.infer<typeof deterministicIdempotencyKeySchema>

export const OUTBOUND_WRITE_SUBMIT_STATUSES = [
  'submitted',
  'rejected',
  'unknown',
  'unsupported',
] as const
export const outboundWriteSubmitStatusSchema = z.enum(OUTBOUND_WRITE_SUBMIT_STATUSES)
export type OutboundWriteSubmitStatus = z.infer<typeof outboundWriteSubmitStatusSchema>

export const OUTBOUND_WRITE_RECONCILIATION_STATES = [
  'none',
  'reconciliation-frozen',
  'reconciled',
] as const
export const outboundWriteReconciliationStateSchema = z.enum(OUTBOUND_WRITE_RECONCILIATION_STATES)
export type OutboundWriteReconciliationState = z.infer<typeof outboundWriteReconciliationStateSchema>

export const outboundWriteUnknownErrorCodeSchema = z.enum([
  'timeout',
  'upstream-unavailable',
  'ambiguous-response',
  'unknown',
])
export type OutboundWriteUnknownErrorCode = z.infer<typeof outboundWriteUnknownErrorCodeSchema>

export const outboundWriteSubmitResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('submitted'),
    provider: connectedCapabilityProviderSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    externalReceiptId: nonBlankStringSchema,
    acceptedAt: isoDatetimeSchema,
    externalStatus: nonBlankStringSchema.optional(),
    reconciliationState: z.enum(['none', 'reconciled']).default('none'),
    replayed: z.boolean().optional(),
  }).strict(),
  z.object({
    status: z.literal('rejected'),
    provider: connectedCapabilityProviderSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    rejectionCode: nonBlankStringSchema,
    reason: nonBlankStringSchema,
    retryable: z.boolean(),
    reconciliationState: z.literal('none').default('none'),
  }).strict(),
  z.object({
    status: z.literal('unknown'),
    provider: connectedCapabilityProviderSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    errorCode: outboundWriteUnknownErrorCodeSchema,
    reason: nonBlankStringSchema,
    reconciliationState: z.literal('reconciliation-frozen'),
    mustLookupByOriginalKey: z.literal(true),
  }).strict(),
  z.object({
    status: z.literal('unsupported'),
    provider: capabilityProviderSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    reason: nonBlankStringSchema,
    reconciliationState: z.literal('none').default('none'),
  }).strict(),
])

export type OutboundWriteSubmitResult = z.infer<typeof outboundWriteSubmitResultSchema>

export const EXTERNAL_CLINICAL_WRITE_DOWNSTREAM_STATUSES = [
  'accepted',
  'returned',
  'cancelled',
  'completed',
] as const

export const externalClinicalWriteDownstreamStatusSchema = z.enum(
  EXTERNAL_CLINICAL_WRITE_DOWNSTREAM_STATUSES,
)
export type ExternalClinicalWriteDownstreamStatus = z.infer<
  typeof externalClinicalWriteDownstreamStatusSchema
>

export const externalClinicalWriteDownstreamStateSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('accepted'),
    stateSequence: z.number().int().nonnegative(),
    updatedAt: isoDatetimeSchema,
    detail: nonBlankStringSchema.optional(),
  }).strict(),
  z.object({
    status: z.literal('returned'),
    stateSequence: z.number().int().nonnegative(),
    updatedAt: isoDatetimeSchema,
    returnReason: nonBlankStringSchema,
    returnedBy: nonBlankStringSchema,
    returnedByKind: z.enum(['role', 'system']).optional(),
    returnedAt: isoDatetimeSchema,
  }).strict(),
  z.object({
    status: z.literal('cancelled'),
    stateSequence: z.number().int().nonnegative(),
    updatedAt: isoDatetimeSchema,
    reason: nonBlankStringSchema,
  }).strict(),
  z.object({
    status: z.literal('completed'),
    stateSequence: z.number().int().nonnegative(),
    updatedAt: isoDatetimeSchema,
    detail: nonBlankStringSchema.optional(),
  }).strict(),
])

export type ExternalClinicalWriteDownstreamState = z.infer<
  typeof externalClinicalWriteDownstreamStateSchema
>

export const outboundWriteReceiptLookupInputSchema = z.object({
  idempotencyKey: deterministicIdempotencyKeySchema,
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict()

export type OutboundWriteReceiptLookupInput = z.infer<typeof outboundWriteReceiptLookupInputSchema>

export const outboundWriteReceiptLookupResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('found'),
    provider: connectedCapabilityProviderSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    submitStatus: z.enum(['submitted', 'rejected']),
    externalReceiptId: nonBlankStringSchema.optional(),
    recordedAt: isoDatetimeSchema,
    rejectionCode: nonBlankStringSchema.optional(),
    reason: nonBlankStringSchema.optional(),
    reconciliationState: z.enum(['none', 'reconciled']).default('reconciled'),
    downstreamStatus: externalClinicalWriteDownstreamStateSchema.optional(),
  }).strict(),
  z.object({
    status: z.literal('pending'),
    provider: connectedCapabilityProviderSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    reason: nonBlankStringSchema.optional(),
    reconciliationState: z.literal('reconciliation-frozen'),
  }).strict(),
  z.object({
    status: z.literal('not-found'),
    provider: connectedCapabilityProviderSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    reason: nonBlankStringSchema.optional(),
  }).strict(),
  z.object({
    status: z.literal('unconnected'),
    provider: z.literal('unconnected'),
    idempotencyKey: deterministicIdempotencyKeySchema,
    reason: nonBlankStringSchema,
  }).strict(),
  z.object({
    status: z.literal('unknown'),
    provider: connectedCapabilityProviderSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    errorCode: syncQueryErrorCodeSchema.optional(),
    reason: nonBlankStringSchema,
    retryable: z.boolean().optional(),
  }).strict(),
])

export type OutboundWriteReceiptLookupResult = z.infer<typeof outboundWriteReceiptLookupResultSchema>

export function buildDeterministicIdempotencyKey(parts: readonly string[]): DeterministicIdempotencyKey {
  if (parts.length === 0) {
    throw new Error('Deterministic idempotency key requires at least one non-empty part')
  }
  const normalized = parts.map(part => part.trim())
  if (normalized.some(part => part.length === 0)) {
    throw new Error('Deterministic idempotency key parts must not be blank')
  }
  return deterministicIdempotencyKeySchema.parse(normalized.join(':'))
}

// ── 5. Outbound Notification Reliability Contract ────────────────────────────

export const OUTBOUND_NOTIFICATION_CHANNEL_TYPES = [
  'wechat-official',
  'wechat-miniapp',
  'sms',
  'h5-portal',
  'voice-call',
  'internal-inbox',
] as const
export const outboundNotificationChannelTypeSchema = z.enum(OUTBOUND_NOTIFICATION_CHANNEL_TYPES)
export type OutboundNotificationChannelType = z.infer<typeof outboundNotificationChannelTypeSchema>

export const outboundNotificationDispatchResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('accepted'),
    provider: connectedCapabilityProviderSchema,
    notificationId: nonBlankStringSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    externalDeliveryId: nonBlankStringSchema,
    acceptedAt: isoDatetimeSchema,
    deliveryState: z.enum(['queued', 'delivered', 'failed']),
    replayed: z.boolean().optional(),
  }).strict(),
  z.object({
    status: z.literal('rejected'),
    provider: connectedCapabilityProviderSchema,
    notificationId: nonBlankStringSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    rejectionCode: nonBlankStringSchema,
    reason: nonBlankStringSchema,
    retryable: z.boolean(),
  }).strict(),
  z.object({
    status: z.literal('unconnected'),
    provider: z.literal('unconnected'),
    notificationId: nonBlankStringSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    reason: nonBlankStringSchema,
  }).strict(),
  z.object({
    status: z.literal('unknown'),
    provider: connectedCapabilityProviderSchema,
    notificationId: nonBlankStringSchema,
    idempotencyKey: deterministicIdempotencyKeySchema,
    errorCode: syncQueryErrorCodeSchema.optional(),
    reason: nonBlankStringSchema,
    retryable: z.boolean().optional(),
  }).strict(),
])

export type OutboundNotificationDispatchResult = z.infer<typeof outboundNotificationDispatchResultSchema>

export const INBOUND_CALLBACK_SIGNATURE_ALGORITHMS = [
  'ed25519',
  'rsa-sha256',
  'ecdsa-p256-sha256',
  'hmac-sha256',
] as const
export const inboundCallbackSignatureAlgorithmSchema = z.enum(INBOUND_CALLBACK_SIGNATURE_ALGORITHMS)
export type InboundCallbackSignatureAlgorithm = z.infer<typeof inboundCallbackSignatureAlgorithmSchema>

export const inboundCallbackSignatureInputSchema = z.object({
  sourceSystem: nonBlankStringSchema,
  rawBody: z.string(),
  signatureHeader: z.string(),
  timestampHeader: nonBlankStringSchema.optional(),
  keyId: nonBlankStringSchema.optional(),
  algorithm: inboundCallbackSignatureAlgorithmSchema.optional(),
  maxClockSkewSeconds: z.number().int().positive().max(3_600).optional(),
}).strict()

export type InboundCallbackSignatureInput = z.infer<typeof inboundCallbackSignatureInputSchema>

export const INBOUND_CALLBACK_VERIFICATION_FAILURE_CODES = [
  'signature-invalid',
  'signature-missing',
  'timestamp-expired',
  'unknown-key',
  'unconnected',
] as const
export const inboundCallbackVerificationFailureCodeSchema = z.enum(
  INBOUND_CALLBACK_VERIFICATION_FAILURE_CODES,
)
export type InboundCallbackVerificationFailureCode = z.infer<
  typeof inboundCallbackVerificationFailureCodeSchema
>

export const inboundCallbackVerificationResultSchema = z.discriminatedUnion('valid', [
  z.object({
    valid: z.literal(true),
    provider: connectedCapabilityProviderSchema,
    sourceSystem: nonBlankStringSchema,
    verifiedAt: isoDatetimeSchema,
    keyId: nonBlankStringSchema.optional(),
    algorithm: inboundCallbackSignatureAlgorithmSchema.optional(),
  }).strict(),
  z.object({
    valid: z.literal(false),
    provider: capabilityProviderSchema,
    reasonCode: inboundCallbackVerificationFailureCodeSchema,
    reason: nonBlankStringSchema,
  }).strict(),
])

export type InboundCallbackVerificationResult = z.infer<typeof inboundCallbackVerificationResultSchema>

// ── Port-Specific Schemas (1:1 with CAPABILITY_PORT_KEYS) ────────────────────

// 1. staff-identity (sync-query)
export const staffIdentityQueryInputSchema = z.object({
  workspaceId: nonBlankStringSchema,
  epoch: nonBlankStringSchema,
  sourceSystem: nonBlankStringSchema.optional(),
  externalStaffId: nonBlankStringSchema.optional(),
  actorId: nonBlankStringSchema.optional(),
  practitionerId: nonBlankStringSchema.optional(),
  email: nonBlankStringSchema.optional(),
  requestedRoleCode: nonBlankStringSchema.optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict().refine(
  input => input.externalStaffId !== undefined
    || input.actorId !== undefined
    || input.practitionerId !== undefined
    || input.email !== undefined,
  { message: 'At least one staff lookup identifier (externalStaffId, actorId, practitionerId, or email) is required' },
)

export type StaffIdentityQueryInput = z.infer<typeof staffIdentityQueryInputSchema>

export const staffIdentityRoleBindingSchema = z.object({
  practitionerRoleId: nonBlankStringSchema,
  roleCode: nonBlankStringSchema,
  departmentId: nonBlankStringSchema.optional(),
  departmentName: nonBlankStringSchema.optional(),
  wardId: nonBlankStringSchema.optional(),
  wardName: nonBlankStringSchema.optional(),
  hospitalWide: z.boolean().optional(),
  active: z.boolean(),
}).strict()

export type StaffIdentityRoleBinding = z.infer<typeof staffIdentityRoleBindingSchema>

export const staffIdentityRecordSchema = z.object({
  actorId: nonBlankStringSchema,
  practitionerId: nonBlankStringSchema,
  displayName: nonBlankStringSchema,
  active: z.boolean(),
  email: nonBlankStringSchema.optional(),
  externalStaffId: nonBlankStringSchema.optional(),
  sourceSystem: nonBlankStringSchema.optional(),
  sourceVersion: nonBlankStringSchema.optional(),
  updatedAt: isoDatetimeSchema.optional(),
  roles: z.array(staffIdentityRoleBindingSchema),
}).strict()

export type StaffIdentityRecord = z.infer<typeof staffIdentityRecordSchema>

export const staffIdentityLookupDataSchema = z.discriminatedUnion('matched', [
  z.object({
    matched: z.literal(true),
    staff: staffIdentityRecordSchema,
  }).strict(),
  z.object({
    matched: z.literal(false),
    staff: z.null(),
  }).strict(),
])

export type StaffIdentityLookupData = z.infer<typeof staffIdentityLookupDataSchema>

export const staffIdentityQueryResultSchema = createSyncQueryResultSchema(staffIdentityLookupDataSchema)
export type StaffIdentityQueryResult = z.infer<typeof staffIdentityQueryResultSchema>

// 2. patient-encounter-feed (inbound-data-feed)
export const PATIENT_ENCOUNTER_FEED_EVENT_TYPES = [
  'patient-upserted',
  'patient-merged',
  'encounter-admitted',
  'encounter-transferred',
  'encounter-updated',
  'encounter-discharged',
  'encounter-cancelled',
  'discharge-summary-snapshot',
] as const

export const hospitalEnrollmentSchema = z.strictObject({
  tag: nonBlankStringSchema.max(128), sourceRecordId: nonBlankStringSchema.max(128),
  sourceVersion: z.number().int().positive(), status: z.enum(['active', 'revoked', 'expired']), effectiveAt: isoDatetimeSchema,
})
export const patientEncounterFeedPayloadSchema = z.object({
  hospitalEnrollment: hospitalEnrollmentSchema.optional(),
  eventType: z.enum(PATIENT_ENCOUNTER_FEED_EVENT_TYPES),
  sourceSystem: nonBlankStringSchema,
  externalPatientId: nonBlankStringSchema,
  patientIdentifierSystem: nonBlankStringSchema.optional(),
  mergedFromExternalPatientId: nonBlankStringSchema.optional(),
  patientName: nonBlankStringSchema.optional(),
  gender: z.enum(['male', 'female', 'other', 'unknown']).optional(),
  birthDate: calendarDateSchema.optional(),
  externalEncounterId: nonBlankStringSchema.optional(),
  encounterClass: z.enum(['outpatient', 'emergency', 'inpatient']).optional(),
  encounterStatus: z.enum(['planned', 'in-progress', 'discharged', 'cancelled', 'entered-in-error']).optional(),
  departmentCode: nonBlankStringSchema.optional(),
  departmentName: nonBlankStringSchema.optional(),
  wardCode: nonBlankStringSchema.optional(),
  attendingStaffId: nonBlankStringSchema.optional(),
  admittedAt: isoDatetimeSchema.optional(),
  dischargedAt: isoDatetimeSchema.optional(),
  dischargeSummaryText: z.string().optional(),
}).strict()

export type PatientEncounterFeedPayload = z.infer<typeof patientEncounterFeedPayloadSchema>

export const patientEncounterFeedEnvelopeSchema = createInboundFeedEnvelopeSchema(
  z.literal('patient-encounter-feed'),
  patientEncounterFeedPayloadSchema,
)
export type PatientEncounterFeedEnvelope = z.infer<typeof patientEncounterFeedEnvelopeSchema>

export const patientEncounterFeedPullResultSchema = createInboundFeedPullResultSchema(
  patientEncounterFeedEnvelopeSchema,
)
export type PatientEncounterFeedPullResult = z.infer<typeof patientEncounterFeedPullResultSchema>

export const patientEncounterAuthoritativeFetchResultSchema = createInboundAuthoritativeFetchResultSchema(
  patientEncounterFeedPayloadSchema,
)
export type PatientEncounterAuthoritativeFetchResult = z.infer<
  typeof patientEncounterAuthoritativeFetchResultSchema
>

// 3. service-request-feed (inbound-data-feed)
export const serviceRequestFeedPayloadSchema = z.object({
  sourceSystem: nonBlankStringSchema,
  placerOrderNo: nonBlankStringSchema,
  fillerOrderNo: nonBlankStringSchema.optional(),
  externalPatientId: nonBlankStringSchema,
  externalEncounterId: nonBlankStringSchema.optional(),
  category: z.enum(['laboratory', 'examination', 'imaging', 'pathology', 'procedure']),
  status: z.enum(['draft', 'active', 'on-hold', 'completed', 'revoked', 'entered-in-error']),
  serviceCode: nonBlankStringSchema,
  serviceDisplay: nonBlankStringSchema,
  requesterStaffId: nonBlankStringSchema.optional(),
  responsibleStaffId: nonBlankStringSchema.optional(),
  authoredOn: isoDatetimeSchema,
  sourceVersion: nonBlankStringSchema.optional(),
}).strict()

export type ServiceRequestFeedPayload = z.infer<typeof serviceRequestFeedPayloadSchema>

export const serviceRequestFeedEnvelopeSchema = createInboundFeedEnvelopeSchema(
  z.literal('service-request-feed'),
  serviceRequestFeedPayloadSchema,
)
export type ServiceRequestFeedEnvelope = z.infer<typeof serviceRequestFeedEnvelopeSchema>

export const serviceRequestFeedPullResultSchema = createInboundFeedPullResultSchema(
  serviceRequestFeedEnvelopeSchema,
)
export type ServiceRequestFeedPullResult = z.infer<typeof serviceRequestFeedPullResultSchema>

export const serviceRequestAuthoritativeFetchResultSchema = createInboundAuthoritativeFetchResultSchema(
  serviceRequestFeedPayloadSchema,
)
export type ServiceRequestAuthoritativeFetchResult = z.infer<
  typeof serviceRequestAuthoritativeFetchResultSchema
>

// 4. diagnostic-report-feed (inbound-data-feed)
export const DIAGNOSTIC_REPORT_FEED_STATUSES = [
  'registered',
  'partial',
  'preliminary',
  'modified',
  'final',
  'amended',
  'corrected',
  'appended',
  'cancelled',
  'entered-in-error',
  'unknown',
] as const

export const diagnosticReportFeedStatusSchema = z.enum(DIAGNOSTIC_REPORT_FEED_STATUSES)
export type DiagnosticReportFeedStatus = z.infer<typeof diagnosticReportFeedStatusSchema>

export const diagnosticReportObservationItemSchema = z.object({
  observationId: nonBlankStringSchema.optional(),
  codeSystem: nonBlankStringSchema.optional(),
  code: nonBlankStringSchema,
  display: nonBlankStringSchema,
  valueQuantity: z.object({
    value: z.number(),
    unit: nonBlankStringSchema.optional(),
  }).strict().optional(),
  valueString: z.string().optional(),
  interpretation: nonBlankStringSchema.optional(),
  referenceRangeText: z.string().optional(),
  status: z.enum([
    'registered',
    'preliminary',
    'final',
    'amended',
    'corrected',
    'cancelled',
    'entered-in-error',
  ]),
}).strict()

export type DiagnosticReportObservationItem = z.infer<typeof diagnosticReportObservationItemSchema>

export const diagnosticReportFeedPayloadSchema = z.object({
  sourceSystem: nonBlankStringSchema,
  fillerReportNo: nonBlankStringSchema,
  placerOrderNo: nonBlankStringSchema.optional(),
  serviceRequestId: nonBlankStringSchema.optional(),
  externalPatientId: nonBlankStringSchema,
  externalEncounterId: nonBlankStringSchema.optional(),
  category: z.enum(['laboratory', 'imaging', 'examination', 'pathology']),
  reportStatus: diagnosticReportFeedStatusSchema,
  sourceRevision: nonBlankStringSchema.optional(),
  supersedesSourceRevision: nonBlankStringSchema.optional(),
  issuedAt: isoDatetimeSchema.optional(),
  conclusionText: z.string().optional(),
  observations: z.array(diagnosticReportObservationItemSchema),
  contentSha256: sha256HexSchema.optional(),
}).strict()

export type DiagnosticReportFeedPayload = z.infer<typeof diagnosticReportFeedPayloadSchema>

export const diagnosticReportFeedEnvelopeSchema = createInboundFeedEnvelopeSchema(
  z.literal('diagnostic-report-feed'),
  diagnosticReportFeedPayloadSchema,
)
export type DiagnosticReportFeedEnvelope = z.infer<typeof diagnosticReportFeedEnvelopeSchema>

export const diagnosticReportFeedPullResultSchema = createInboundFeedPullResultSchema(
  diagnosticReportFeedEnvelopeSchema,
)
export type DiagnosticReportFeedPullResult = z.infer<typeof diagnosticReportFeedPullResultSchema>

export const diagnosticReportAuthoritativeFetchResultSchema = createInboundAuthoritativeFetchResultSchema(
  diagnosticReportFeedPayloadSchema,
)
export type DiagnosticReportAuthoritativeFetchResult = z.infer<
  typeof diagnosticReportAuthoritativeFetchResultSchema
>

// 5. critical-alert-status (inbound-status-stream)
export const CRITICAL_ALERT_STATES = [
  'raised',
  'notified',
  'acknowledged',
  'acted',
  'cancelled',
  'revoked',
  'entered-in-error',
] as const

export const criticalAlertStateSchema = z.enum(CRITICAL_ALERT_STATES)
export type CriticalAlertState = z.infer<typeof criticalAlertStateSchema>

export const criticalAlertStatusPayloadSchema = z.object({
  sourceSystem: nonBlankStringSchema,
  alertId: nonBlankStringSchema,
  patientId: nonBlankStringSchema,
  encounterId: nonBlankStringSchema.optional(),
  diagnosticReportId: nonBlankStringSchema,
  diagnosticReportVersion: z.number().int().positive(),
  state: criticalAlertStateSchema,
  stateSequence: z.number().int().nonnegative(),
  severity: z.enum(['critical', 'urgent']),
  summaryZh: nonBlankStringSchema,
  acknowledgedByStaffId: nonBlankStringSchema.optional(),
  acknowledgedAt: isoDatetimeSchema.optional(),
  actedAt: isoDatetimeSchema.optional(),
  readOnly: z.literal(true),
}).strict()

export type CriticalAlertStatusPayload = z.infer<typeof criticalAlertStatusPayloadSchema>

export const criticalAlertStatusEnvelopeSchema = createInboundStatusStreamEnvelopeSchema(
  z.literal('critical-alert-status'),
  criticalAlertStatusPayloadSchema,
)
export type CriticalAlertStatusEnvelope = z.infer<typeof criticalAlertStatusEnvelopeSchema>

export const criticalAlertStatusPollResultSchema = createInboundFeedPullResultSchema(
  criticalAlertStatusEnvelopeSchema,
)
export type CriticalAlertStatusPollResult = z.infer<typeof criticalAlertStatusPollResultSchema>

export const criticalAlertStatusQueryInputSchema = z.object({
  workspaceId: nonBlankStringSchema,
  epoch: nonBlankStringSchema,
  sourceSystem: nonBlankStringSchema.optional(),
  patientId: nonBlankStringSchema.optional(),
  alertId: nonBlankStringSchema.optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict()

export type CriticalAlertStatusQueryInput = z.infer<typeof criticalAlertStatusQueryInputSchema>

export const criticalAlertCurrentStatusDataSchema = z.object({
  syncStatus: inboundStatusSyncStatusSchema,
  lastHeartbeatAt: isoDatetimeSchema.nullable(),
  alerts: z.array(criticalAlertStatusPayloadSchema),
}).strict()

export type CriticalAlertCurrentStatusData = z.infer<typeof criticalAlertCurrentStatusDataSchema>

export const criticalAlertCurrentStatusResultSchema = createSyncQueryResultSchema(
  criticalAlertCurrentStatusDataSchema,
)
export type CriticalAlertCurrentStatusResult = z.infer<typeof criticalAlertCurrentStatusResultSchema>

// 6. medication-list (sync-query — strictly 3-state: ready / unconnected / unknown)
export const medicationListQueryInputSchema = z.object({
  workspaceId: nonBlankStringSchema,
  epoch: nonBlankStringSchema,
  patientId: nonBlankStringSchema,
  encounterId: nonBlankStringSchema.optional(),
  caseId: nonBlankStringSchema.optional(),
  admissionId: nonBlankStringSchema.optional(),
  includeStopped: z.boolean().optional(),
  includePatientSupplied: z.boolean().optional(),
  asOf: isoDatetimeSchema.optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict()

export type MedicationListQueryInput = z.infer<typeof medicationListQueryInputSchema>

export const medicationListItemSchema = z.object({
  medicationOrderId: nonBlankStringSchema,
  sourceSystem: nonBlankStringSchema,
  sourceOrigin: z.enum(['internal-pharmacy', 'external-his', 'patient-supplied']),
  orderSequence: z.number().int().nonnegative().optional(),
  medicationCode: nonBlankStringSchema,
  medicationDisplay: nonBlankStringSchema,
  doseText: z.string().optional(),
  frequencyText: z.string().optional(),
  routeText: z.string().optional(),
  status: z.enum(['active', 'on-hold', 'completed', 'stopped', 'cancelled', 'entered-in-error']),
  authoredOn: isoDatetimeSchema.optional(),
  stoppedAt: isoDatetimeSchema.optional(),
  dispensedStatus: z.enum(['not-dispensed', 'partially-dispensed', 'dispensed', 'returned']).optional(),
}).strict()

export type MedicationListItem = z.infer<typeof medicationListItemSchema>

export const medicationListDataSchema = z.object({
  patientId: nonBlankStringSchema,
  medications: z.array(medicationListItemSchema),
  snapshotHash: nonBlankStringSchema,
  authoritativeAsOf: isoDatetimeSchema,
}).strict()

export type MedicationListData = z.infer<typeof medicationListDataSchema>

export const medicationListQueryResultSchema = createSyncQueryResultSchema(medicationListDataSchema)
export type MedicationListQueryResult = z.infer<typeof medicationListQueryResultSchema>

// 7. payment-gate-policy (sync-query)
export const paymentGatePolicyQueryInputSchema = z.object({
  workspaceId: nonBlankStringSchema,
  epoch: nonBlankStringSchema,
  patientId: nonBlankStringSchema,
  caseId: nonBlankStringSchema.optional(),
  encounterId: nonBlankStringSchema.optional(),
  requestId: nonBlankStringSchema.optional(),
  requestKind: z.enum([
    'registration',
    'laboratory',
    'examination',
    'imaging',
    'pathology',
    'prescription',
    'procedure',
  ]).optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict()

export type PaymentGatePolicyQueryInput = z.infer<typeof paymentGatePolicyQueryInputSchema>

export const paymentGatePolicyDecisionSchema = z.object({
  policy: paymentGatePolicySchema,
  gateDecision: z.enum(['pass', 'block']),
  paymentStatus: z.enum(['paid', 'unpaid', 'exempted', 'refunded', 'not-applicable']),
  requiresLocalPayment: z.boolean(),
  chargeVersion: nonBlankStringSchema.optional(),
  releaseToken: nonBlankStringSchema.optional(),
  reasonZh: nonBlankStringSchema,
}).strict()

export type PaymentGatePolicyDecision = z.infer<typeof paymentGatePolicyDecisionSchema>

export const paymentGatePolicyQueryResultSchema = createSyncQueryResultSchema(
  paymentGatePolicyDecisionSchema,
)
export type PaymentGatePolicyQueryResult = z.infer<typeof paymentGatePolicyQueryResultSchema>

// 8. charge-capture (outbound-write — disabled / sends nothing by default)
export const chargeCaptureItemSchema = z.object({
  sourceItemId: nonBlankStringSchema,
  itemCode: nonBlankStringSchema,
  itemName: nonBlankStringSchema,
  quantity: z.number().positive(),
  unitPriceFen: z.number().int().nonnegative(),
  amountFen: z.number().int(),
}).strict()

export type ChargeCaptureItem = z.infer<typeof chargeCaptureItemSchema>

export const chargeCaptureSubmitInputSchema = z.object({
  idempotencyKey: deterministicIdempotencyKeySchema,
  workspaceId: nonBlankStringSchema,
  epoch: nonBlankStringSchema,
  patientId: nonBlankStringSchema,
  encounterId: nonBlankStringSchema,
  action: z.enum(['charge', 'credit-reversal']),
  originalChargeId: nonBlankStringSchema.optional(),
  items: z.array(chargeCaptureItemSchema).min(1),
  occurredAt: isoDatetimeSchema,
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict().refine(
  input => input.action !== 'credit-reversal' || input.originalChargeId !== undefined,
  { message: 'credit-reversal must reference originalChargeId instead of physically deleting charges' },
)

export type ChargeCaptureSubmitInput = z.infer<typeof chargeCaptureSubmitInputSchema>

// 9. external-clinical-write (outbound-write — capabilities, 4-state submit, receipt lookup)
export const EXTERNAL_CLINICAL_WRITE_KINDS = [
  'medication-order-draft',
  'diagnostic-request-draft',
  'clinical-note-draft',
  'diagnosis-draft',
  'document-archive',
] as const

export const externalClinicalWriteKindSchema = z.enum(EXTERNAL_CLINICAL_WRITE_KINDS)
export type ExternalClinicalWriteKind = z.infer<typeof externalClinicalWriteKindSchema>

export const externalClinicalWriteCapabilitiesSchema = z.object({
  provider: capabilityProviderSchema,
  supportedWriteKinds: z.array(externalClinicalWriteKindSchema),
  supportsExpectedVersion: z.boolean(),
  supportsRevision: z.boolean(),
  supportsReceiptLookup: z.boolean(),
  supportsStatusPush: z.boolean().default(false),
  maxBatchSize: z.number().int().nonnegative(),
  readOnly: z.boolean(),
}).strict()

export type ExternalClinicalWriteCapabilities = z.infer<typeof externalClinicalWriteCapabilitiesSchema>

export const externalClinicalWriteSubmitInputSchema = z.object({
  idempotencyKey: deterministicIdempotencyKeySchema,
  changesetId: nonBlankStringSchema,
  stepIndex: z.number().int().nonnegative(),
  writeKind: externalClinicalWriteKindSchema,
  patientId: nonBlankStringSchema,
  encounterId: nonBlankStringSchema.optional(),
  expectedVersion: z.number().int().nonnegative().optional(),
  replacesExternalId: nonBlankStringSchema.optional(),
  approvedByActorId: nonBlankStringSchema,
  approvedAt: isoDatetimeSchema,
  payload: z.record(z.string(), z.unknown()),
  leaseVersion: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict()

export type ExternalClinicalWriteSubmitInput = z.infer<typeof externalClinicalWriteSubmitInputSchema>

export const externalClinicalWriteStatusEventPayloadSchema = z.object({
  sourceSystem: nonBlankStringSchema,
  idempotencyKey: deterministicIdempotencyKeySchema,
  externalReceiptId: nonBlankStringSchema,
  changesetId: nonBlankStringSchema.optional(),
  writeKind: externalClinicalWriteKindSchema.optional(),
  patientId: nonBlankStringSchema.optional(),
  downstreamStatus: externalClinicalWriteDownstreamStateSchema,
}).strict()

export type ExternalClinicalWriteStatusEventPayload = z.infer<
  typeof externalClinicalWriteStatusEventPayloadSchema
>

export const externalClinicalWriteStatusEnvelopeSchema = createInboundStatusStreamEnvelopeSchema(
  z.literal('external-clinical-write'),
  externalClinicalWriteStatusEventPayloadSchema,
).superRefine((envelope, context) => {
  if (envelope.eventKind !== 'status') return
  if (envelope.entityId !== envelope.payload.idempotencyKey) context.addIssue({ code: 'custom', path: ['entityId'], message: 'Entity must match original execution idempotency key' })
  if (envelope.stateSequence !== envelope.payload.downstreamStatus.stateSequence) context.addIssue({ code: 'custom', path: ['stateSequence'], message: 'Status sequence must match downstream payload' })
})
export type ExternalClinicalWriteStatusEnvelope = z.infer<
  typeof externalClinicalWriteStatusEnvelopeSchema
>

export const externalClinicalWriteStatusPollResultSchema = createInboundFeedPullResultSchema(
  externalClinicalWriteStatusEnvelopeSchema,
)
export type ExternalClinicalWriteStatusPollResult = z.infer<
  typeof externalClinicalWriteStatusPollResultSchema
>

// 10. external-evidence-source (sync-query — aligned with existing clinical-evidence W2-1 port)
export const externalEvidenceQueryScopeSchema = z.enum(['all', 'ingested-only', 'visible-history-only'])
export type ExternalEvidenceQueryScope = z.infer<typeof externalEvidenceQueryScopeSchema>

export const externalEvidenceQueryInputSchema = z.object({
  context: z.object({
    workspaceId: nonBlankStringSchema,
    epoch: nonBlankStringSchema,
  }).strict(),
  subject: z.object({
    kind: clinicalFactSubjectKindSchema,
    id: nonBlankStringSchema,
    patientId: nonBlankStringSchema,
    sourceCaseId: nonBlankStringSchema.optional(),
    revisitSourceCaseId: nonBlankStringSchema.optional(),
  }).strict(),
  asOf: z.union([isoDatetimeSchema, calendarDateSchema]).optional(),
  scope: externalEvidenceQueryScopeSchema.optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict()

export type ExternalEvidenceQueryInputContract = z.infer<typeof externalEvidenceQueryInputSchema>

export const externalVisibleHistoryRecordSchema = z.object({
  entryId: nonBlankStringSchema,
  sourceReference: nonBlankStringSchema,
  resourceType: nonBlankStringSchema,
  clinicalDate: nonBlankStringSchema,
  title: nonBlankStringSchema,
  clinical: visibleSourceClinicalSchema,
}).strict()

export type ExternalVisibleHistoryRecordContract = z.infer<typeof externalVisibleHistoryRecordSchema>

export const externalIngestedObservationRecordSchema = z.object({
  ingestionRecordId: nonBlankStringSchema,
  sourceSystemId: nonBlankStringSchema,
  fhirObservationJson: z.string(),
  provenanceJson: z.string(),
  ingestedAt: nonBlankStringSchema,
  completedAt: z.string().nullable(),
  resolutionStatus: z.enum(['auto-matched', 'pending-review', 'confirmed-merged', 'rejected-distinct']),
  resolvedAt: z.string().nullable(),
  quarantineCreatedAt: nonBlankStringSchema,
}).strict()

export type ExternalIngestedObservationRecordContract = z.infer<
  typeof externalIngestedObservationRecordSchema
>

export const externalEvidenceQueryResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    provider: connectedCapabilityProviderSchema,
    retrievedAt: isoDatetimeSchema.optional(),
    sourceSystem: nonBlankStringSchema.optional(),
    visibleHistoryRecords: z.array(externalVisibleHistoryRecordSchema),
    ingestedObservations: z.array(externalIngestedObservationRecordSchema),
  }).strict(),
  syncQueryUnconnectedResultSchema,
  syncQueryUnknownResultSchema,
])

export type ExternalEvidenceQueryResultContract = z.infer<typeof externalEvidenceQueryResultSchema>

// 11. patient-channel (outbound-notification — delivery, outbound call, callback verification)
export const patientChannelNotificationInputSchema = z.object({
  notificationId: nonBlankStringSchema,
  idempotencyKey: deterministicIdempotencyKeySchema,
  workspaceId: nonBlankStringSchema,
  epoch: nonBlankStringSchema,
  patientId: nonBlankStringSchema,
  channel: outboundNotificationChannelTypeSchema,
  templateCode: nonBlankStringSchema,
  title: nonBlankStringSchema,
  bodySummary: nonBlankStringSchema,
  variables: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict()

export type PatientChannelNotificationInput = z.infer<typeof patientChannelNotificationInputSchema>

export const patientChannelOutboundCallInputSchema = z.object({
  callId: nonBlankStringSchema,
  idempotencyKey: deterministicIdempotencyKeySchema,
  workspaceId: nonBlankStringSchema,
  epoch: nonBlankStringSchema,
  patientId: nonBlankStringSchema,
  scriptCode: nonBlankStringSchema,
  scheduledAt: isoDatetimeSchema.optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict()

export type PatientChannelOutboundCallInput = z.infer<typeof patientChannelOutboundCallInputSchema>

export const patientChannelInboundCallbackPayloadSchema = z.object({
  sourceSystem: nonBlankStringSchema,
  callbackId: nonBlankStringSchema,
  clientSubmissionId: deterministicIdempotencyKeySchema,
  patientId: nonBlankStringSchema,
  channel: outboundNotificationChannelTypeSchema,
  callbackKind: z.enum([
    'questionnaire-submission',
    'document-upload',
    'message-reply',
    'delivery-receipt',
    'call-outcome',
  ]),
  patientSupplied: z.literal(true),
  sequence: z.number().int().nonnegative(),
  submittedAt: isoDatetimeSchema,
  content: z.record(z.string(), z.unknown()),
}).strict()

export type PatientChannelInboundCallbackPayload = z.infer<
  typeof patientChannelInboundCallbackPayloadSchema
>

export const patientChannelCallbackParseInputSchema = z.object({
  sourceSystem: nonBlankStringSchema,
  rawBody: z.string(),
  verification: inboundCallbackVerificationResultSchema,
}).strict()

export type PatientChannelCallbackParseInput = z.infer<typeof patientChannelCallbackParseInputSchema>

export const patientChannelCallbackParseResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('parsed'),
    payload: patientChannelInboundCallbackPayloadSchema,
  }).strict(),
  z.object({
    status: z.literal('rejected'),
    failureKind: z.enum(['signature-invalid', 'parse-error', 'schema-invalid']),
    reason: nonBlankStringSchema,
  }).strict(),
])

export type PatientChannelCallbackParseResult = z.infer<typeof patientChannelCallbackParseResultSchema>

// ── Typed Capability Port Interfaces (1:1 with CAPABILITY_PORT_KEYS) ─────────

export type ExternalEvidenceQueryResultStrict =
  | {
      readonly status: 'ready'
      readonly provider: ConnectedCapabilityProvider
      readonly retrievedAt?: string | undefined
      readonly sourceSystem?: string | undefined
      readonly visibleHistoryRecords: readonly ExternalVisibleHistoryRecordContract[]
      readonly ingestedObservations: readonly ExternalIngestedObservationRecordContract[]
    }
  | SyncQueryUnconnectedResult
  | SyncQueryUnknownResult

export type ExternalVisibleHistoryReaderContract = (
  input: ExternalEvidenceQueryInputContract,
) => readonly ExternalVisibleHistoryRecordContract[]

export interface StaffIdentityPort {
  readonly portKey: 'staff-identity'
  readonly provider: CapabilityProvider
  resolveStaffIdentity(input: StaffIdentityQueryInput): Promise<StaffIdentityQueryResult>
}

export interface PatientEncounterFeedPort
  extends InboundDataFeedPort<'patient-encounter-feed', PatientEncounterFeedPayload> {}

export interface ServiceRequestFeedPort
  extends InboundDataFeedPort<'service-request-feed', ServiceRequestFeedPayload> {}

export interface DiagnosticReportFeedPort
  extends InboundDataFeedPort<'diagnostic-report-feed', DiagnosticReportFeedPayload> {}

export interface CriticalAlertStatusPort {
  readonly portKey: 'critical-alert-status'
  readonly provider: CapabilityProvider
  handshake(input: InboundFeedHandshakeInput): Promise<InboundFeedHandshakeResult>
  pollStatusUpdates(input: InboundFeedPullInput): Promise<CriticalAlertStatusPollResult>
  queryCurrentStatus(input: CriticalAlertStatusQueryInput): Promise<CriticalAlertCurrentStatusResult>
}

export interface MedicationListPort {
  readonly portKey: 'medication-list'
  readonly provider: CapabilityProvider
  queryActiveMedications(input: MedicationListQueryInput): Promise<MedicationListQueryResult>
}

export interface PaymentGatePolicyPort {
  readonly portKey: 'payment-gate-policy'
  readonly provider: CapabilityProvider
  evaluatePaymentGate(input: PaymentGatePolicyQueryInput): Promise<PaymentGatePolicyQueryResult>
}

export interface ChargeCapturePort {
  readonly portKey: 'charge-capture'
  readonly provider: CapabilityProvider
  isEmissionEnabled(): boolean
  submitCharge(input: ChargeCaptureSubmitInput): Promise<OutboundWriteSubmitResult>
  lookupReceipt(input: OutboundWriteReceiptLookupInput): Promise<OutboundWriteReceiptLookupResult>
}

export interface ExternalClinicalWritePort {
  readonly portKey: 'external-clinical-write'
  readonly provider: CapabilityProvider
  getCapabilities(): Promise<ExternalClinicalWriteCapabilities>
  submitCommand(input: ExternalClinicalWriteSubmitInput): Promise<OutboundWriteSubmitResult>
  lookupReceipt(input: OutboundWriteReceiptLookupInput): Promise<OutboundWriteReceiptLookupResult>
  handshake(input: InboundStatusHandshakeInput): Promise<InboundStatusHandshakeResult>
  pollStatusUpdates(input: InboundFeedPullInput): Promise<ExternalClinicalWriteStatusPollResult>
}

export interface ExternalEvidenceSourcePort {
  readonly portKey: 'external-evidence-source'
  readonly provider: CapabilityProvider
  queryPatientEvidence(input: ExternalEvidenceQueryInputContract): ExternalEvidenceQueryResultStrict
  attachVisibleHistoryReader?(reader: ExternalVisibleHistoryReaderContract | undefined): void
}

export interface PatientChannelPort {
  readonly portKey: 'patient-channel'
  readonly provider: CapabilityProvider
  sendNotification(input: PatientChannelNotificationInput): Promise<OutboundNotificationDispatchResult>
  initiateOutboundCall(input: PatientChannelOutboundCallInput): Promise<OutboundNotificationDispatchResult>
  verifyInboundCallbackSignature(
    input: InboundCallbackSignatureInput,
  ): Promise<InboundCallbackVerificationResult>
  parseVerifiedCallback(input: PatientChannelCallbackParseInput): PatientChannelCallbackParseResult
}

export interface CapabilityPortTypeMap {
  readonly 'staff-identity': StaffIdentityPort
  readonly 'patient-encounter-feed': PatientEncounterFeedPort
  readonly 'service-request-feed': ServiceRequestFeedPort
  readonly 'diagnostic-report-feed': DiagnosticReportFeedPort
  readonly 'critical-alert-status': CriticalAlertStatusPort
  readonly 'medication-list': MedicationListPort
  readonly 'payment-gate-policy': PaymentGatePolicyPort
  readonly 'charge-capture': ChargeCapturePort
  readonly 'external-clinical-write': ExternalClinicalWritePort
  readonly 'external-evidence-source': ExternalEvidenceSourcePort
  readonly 'patient-channel': PatientChannelPort
}
