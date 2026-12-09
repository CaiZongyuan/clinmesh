import { createHash, randomBytes } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { isVerifiedInProcessAutoProposalContext } from './agent-action-proposal-context.ts'
import {
  INBOUND_PIPELINE_PORT_KEYS,
  inboundBackfillTriggerDataSchema,
  inboundDeadLetterDiscardDataSchema,
  inboundDeadLetterRetryDataSchema,
  inboundDeadLetterViewSchema,
  inboundDeadLettersListInputSchema,
  inboundDeadLettersListResponseSchema,
  inboundFeedCursorViewSchema,
  inboundSourcesListInputSchema,
  inboundSourcesListResponseSchema,
  type InboundBackfillStatus,
  type InboundBackfillTriggerData,
  type InboundDeadLetterDiscardData,
  type InboundDeadLetterFailureKind,
  type InboundDeadLetterQueueFilter,
  type InboundDeadLetterRetryData,
  type InboundDeadLetterStatus,
  type InboundDeadLetterView,
  type InboundDeadLettersListInput,
  type InboundDeadLettersListResponse,
  type InboundFeedCursorView,
  type InboundPipelinePortKey,
  type InboundSourcesListInput,
  type InboundSourcesListResponse,
  type InboundStatusSyncStatus,
  type InboundSubscriptionStatus,
} from '@clinmesh/contracts/inbound-reliability'
import {
  compareMonotonicStateSequence,
  criticalAlertStatusEnvelopeSchema,
  detectInboundSequenceGap,
  diagnosticReportFeedEnvelopeSchema,
  diagnosticReportFeedPayloadSchema,
  externalClinicalWriteStatusEnvelopeSchema,
  inboundPipelinePortKeySchema,
  isInboundHeartbeatTimedOut,
  patientChannelInboundCallbackPayloadSchema,
  patientEncounterFeedEnvelopeSchema,
  patientEncounterFeedPayloadSchema,
  serviceRequestFeedEnvelopeSchema,
  serviceRequestFeedPayloadSchema,
  type CriticalAlertStatusEnvelope,
  type DiagnosticReportFeedPayload,
  type ExternalClinicalWriteStatusEnvelope,
  type InboundAuthoritativeFetchResult,
  type InboundCallbackSignatureInput,
  type InboundDataFeedPort,
  type InboundDataFeedPortKey,
  type InboundFeedPullResult,
  type InboundRevisionMetadata,
  type PatientChannelInboundCallbackPayload,
  type PatientEncounterFeedPayload,
  type ServiceRequestFeedPayload,
} from '@clinmesh/contracts/narrow-ports'
import type { CapabilityPortKey, CapabilitySyncStatus } from '@clinmesh/contracts/runtime-assembly'
import type { BlobStorePort } from '@clinmesh/data-foundation/storage'
import { CAPABILITY_PORT_TOKENS } from './capability-ports.ts'
import { canonicalJsonHash } from './canonical-json.ts'
import {
  pseudonymizeTelemetryIdentifier,
  safeTelemetryErrorCode,
  safeTelemetryErrorType,
} from './telemetry-attributes.ts'
import type { ClinMeshTelemetry } from './telemetry.ts'
import {
  CommandConflictError,
  WorkspaceRepository,
  createPortToken,
  resolveActorKind,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandEffect,
  type CommandExecutor,
  type CommandHandlerResult,
  type CommandResponse,
  type CommandTransaction,
  type PortRegistry,
} from './unit-of-work.ts'

export const INBOUND_DEAD_LETTER_BLOB_PREFIX = 'inbound-dead-letters'
export const DEFAULT_INBOUND_DEAD_LETTER_RETENTION_DAYS = 30
export const DEFAULT_INBOUND_HEARTBEAT_INTERVAL_MS = 30_000
export const DEFAULT_INBOUND_HEARTBEAT_CHECK_INTERVAL_MS = 15_000
export const DEFAULT_INBOUND_HEARTBEAT_GRACE_MULTIPLIER = 2
export const DEFAULT_INBOUND_MAX_CONCURRENT_BACKFILLS = 4
export const DEFAULT_INBOUND_RETRY_LEASE_MS = 5 * 60 * 1_000
const MS_PER_DAY = 24 * 60 * 60 * 1_000
const MAX_FAILURE_SUMMARY_LENGTH = 400
const MAX_INBOUND_SOURCES_LIST_LIMIT = 500

export type InboundReliabilityErrorCode =
  | 'BACKFILL_ALREADY_IN_PROGRESS'
  | 'DEAD_LETTER_ALREADY_CLOSED'
  | 'DEAD_LETTER_NOT_FOUND'
  | 'DEAD_LETTER_RETRY_IN_PROGRESS'
  | 'INBOUND_PORT_NOT_SUPPORTED'
  | 'INBOUND_PORT_UNAVAILABLE'
  | 'INBOUND_SYSTEM_ACTOR_RESOLVER_UNAVAILABLE'
  | 'OPERATION_IDENTITY_NOT_ALLOWED'
  | 'ROLE_NOT_ALLOWED'

export class InboundReliabilityError extends Error {
  readonly code: InboundReliabilityErrorCode
  readonly status: 400 | 403 | 404 | 409 | 500 | 503

  constructor(
    code: InboundReliabilityErrorCode,
    message: string,
    status: 400 | 403 | 404 | 409 | 500 | 503,
  ) {
    super(message)
    this.name = 'InboundReliabilityError'
    this.code = code
    this.status = status
  }
}

/**
 * Typed processing failure thrown or returned by inbound consumer handlers
 * (e.g. external report ingestion returning `idempotency-conflict`,
 * `patient-unmatched`, `unmapped-code`, or `unsupported-status`).
 * Summaries MUST NOT echo raw message payloads.
 */
export class InboundMessageProcessingError extends Error {
  readonly failureKind: InboundDeadLetterFailureKind
  readonly safeSummary: string

  constructor(failureKind: InboundDeadLetterFailureKind, safeSummary: string) {
    super(safeSummary)
    this.name = 'InboundMessageProcessingError'
    this.failureKind = failureKind
    this.safeSummary = sanitizeFailureSummary(safeSummary, `入站消息处理失败（${failureKind}）`)
  }
}

export type DiagnosticReportCategory = 'laboratory' | 'imaging' | 'examination' | 'pathology'

export interface ResolvedInboundSystemPrincipal {
  readonly actorId: string
  readonly roleCode: 'lis-system' | 'ris-system' | 'pathology-system' | 'system-background'
  readonly commandOperation: string
  readonly resource: string
}

export function isInboundPipelinePortKey(portKey: string): portKey is InboundPipelinePortKey {
  return (INBOUND_PIPELINE_PORT_KEYS as readonly string[]).includes(portKey)
}

export function assertInboundPipelinePortKey(portKey: string): InboundPipelinePortKey {
  const parsed = inboundPipelinePortKeySchema.safeParse(portKey)
  if (!parsed.success) {
    throw new InboundReliabilityError(
      'INBOUND_PORT_NOT_SUPPORTED',
      `Port "${portKey}" does not participate in the kernel inbound reliability pipeline (synchronous query and pure outbound ports bypass dead-letter)`,
      400,
    )
  }
  return parsed.data
}

/**
 * Selects the execution system principal for an inbound stream:
 * - `diagnostic-report-feed`: `lis-system` / `ris-system` / `pathology-system` by report category
 * - all other inbound pipeline ports: `system-background`
 */
export function resolveInboundSystemPrincipal(input: {
  readonly portKey: InboundPipelinePortKey
  readonly diagnosticCategory?: DiagnosticReportCategory | undefined
}): ResolvedInboundSystemPrincipal {
  if (input.portKey === 'diagnostic-report-feed') {
    switch (input.diagnosticCategory) {
      case 'laboratory':
        return {
          actorId: 'actor-lis-system',
          roleCode: 'lis-system',
          commandOperation: 'inbound.diagnostic-report.ingest',
          resource: 'inbound-event',
        }
      case 'imaging':
      case 'examination':
        return {
          actorId: 'actor-ris-system',
          roleCode: 'ris-system',
          commandOperation: 'inbound.diagnostic-report.ingest',
          resource: 'inbound-event',
        }
      case 'pathology':
        return {
          actorId: 'actor-pathology-system',
          roleCode: 'pathology-system',
          commandOperation: 'inbound.diagnostic-report.ingest',
          resource: 'inbound-event',
        }
      default:
        return {
          actorId: 'actor-system-background',
          roleCode: 'system-background',
          commandOperation: 'inbound.diagnostic-report.ingest',
          resource: 'inbound-event',
        }
    }
  }

  switch (input.portKey) {
    case 'patient-encounter-feed':
      return {
        actorId: 'actor-system-background',
        roleCode: 'system-background',
        commandOperation: 'inbound.patient-encounter.ingest',
        resource: 'inbound-event',
      }
    case 'service-request-feed':
      return {
        actorId: 'actor-system-background',
        roleCode: 'system-background',
        commandOperation: 'inbound.service-request.ingest',
        resource: 'inbound-event',
      }
    case 'critical-alert-status':
      return {
        actorId: 'actor-system-background',
        roleCode: 'system-background',
        commandOperation: 'inbound.critical-alert-status.ingest',
        resource: 'inbound-event',
      }
    case 'external-clinical-write':
      return {
        actorId: 'actor-system-background',
        roleCode: 'system-background',
        commandOperation: 'inbound.external-clinical-write.status.ingest',
        resource: 'inbound-event',
      }
    case 'patient-channel':
      return {
        actorId: 'actor-system-background',
        roleCode: 'system-background',
        commandOperation: 'inbound.patient-channel.callback.ingest',
        resource: 'inbound-event',
      }
  }
}

export function buildDeadLetterBlobKey(deadLetterId: string, payloadSha256: string): string {
  const safeId = deadLetterId.trim()
  if (!/^[A-Za-z0-9._-]+$/.test(safeId) || safeId === '.' || safeId === '..') {
    throw new Error(`Invalid deadLetterId for blob storage key: "${deadLetterId}"`)
  }
  const normalizedHash = payloadSha256.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(normalizedHash)) {
    throw new Error(`Invalid payloadSha256 for blob storage key: "${payloadSha256}"`)
  }
  return `${INBOUND_DEAD_LETTER_BLOB_PREFIX}/${safeId}/${normalizedHash}.bin`
}

export function computePayloadSha256(
  rawPayload: Uint8Array | string,
): { readonly bytes: Uint8Array; readonly sha256: string } {
  const bytes = typeof rawPayload === 'string'
    ? new Uint8Array(Buffer.from(rawPayload, 'utf8'))
    : rawPayload
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { bytes, sha256 }
}

function sanitizeFailureSummary(message: string | undefined, fallback: string): string {
  if (message === undefined) return fallback
  const normalized = message.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (normalized.length === 0) return fallback
  return normalized.length > MAX_FAILURE_SUMMARY_LENGTH
    ? `${normalized.slice(0, MAX_FAILURE_SUMMARY_LENGTH - 3)}...`
    : normalized
}

function summarizeZodErrorWithoutValues(error: z.ZodError, contextLabel: string): string {
  const issues = error.issues.slice(0, 5).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '<root>'
    return `${path}:${issue.code}`
  })
  return sanitizeFailureSummary(
    `${contextLabel}（${issues.join(', ')}）`,
    contextLabel,
  )
}

function isErrnoNotFound(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

export interface InboundSystemActorResolverInput {
  readonly actorId: string
  readonly epoch: string
  readonly operation: string
  readonly resource: string
  readonly scenarioRunId: string
  readonly workspaceId: string
}

export type InboundSystemActorResolver = (input: InboundSystemActorResolverInput) => ActorContext

export interface InboundWorkspaceScope {
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId?: string | undefined
}

export type InboundReliabilityTelemetryEvent =
  | {
      readonly event: 'inbound.handshake'
      readonly workspaceId: string
      readonly epoch: string
      readonly portKey: InboundPipelinePortKey
      readonly sourceSystem: string
      readonly subscriptionStatus: InboundSubscriptionStatus
      readonly syncStatus: InboundStatusSyncStatus
      readonly timestamp: string
    }
  | {
      readonly event: 'inbound.gap-detected'
      readonly workspaceId: string
      readonly epoch: string
      readonly portKey: InboundPipelinePortKey
      readonly sourceSystem: string
      readonly gapFromSequence: number
      readonly gapToSequence: number
      readonly timestamp: string
    }
  | {
      readonly event: 'inbound.backfill'
      readonly workspaceId: string
      readonly epoch: string
      readonly portKey: InboundPipelinePortKey
      readonly sourceSystem: string
      readonly mode: 'sequence-range' | 'fetch-by-id' | 'catch-up'
      readonly outcome: 'completed' | 'failed'
      readonly processedCount: number
      readonly deadLetteredCount: number
      readonly duplicateOrStaleCount: number
      readonly errorSummary?: string | undefined
      readonly timestamp: string
    }
  | {
      readonly event: 'inbound.message.processed'
      readonly workspaceId: string
      readonly epoch: string
      readonly portKey: InboundPipelinePortKey
      readonly sourceSystem: string
      readonly messageIdFingerprint?: string | undefined
      readonly sourceSequence?: number | undefined
      readonly payloadSha256: string
      readonly systemActorId: string
      readonly systemRoleCode: string
      readonly outcome: 'accepted' | 'duplicate' | 'ignored-stale'
      readonly timestamp: string
    }
  | {
      readonly event: 'inbound.dead-letter.enqueued'
      readonly workspaceId: string
      readonly epoch: string
      readonly deadLetterId: string
      readonly portKey: InboundPipelinePortKey
      readonly sourceSystem: string
      readonly messageIdFingerprint?: string | undefined
      readonly sourceSequence?: number | undefined
      readonly failureKind: InboundDeadLetterFailureKind
      readonly payloadSha256: string
      readonly attemptCount: number
      readonly isDuplicateFailure: boolean
      readonly retainUntil: string
      readonly timestamp: string
    }
  | {
      readonly event: 'inbound.dead-letter.retried'
      readonly workspaceId: string
      readonly epoch: string
      readonly deadLetterId: string
      readonly portKey: InboundPipelinePortKey
      readonly sourceSystem: string
      readonly payloadSha256: string
      readonly outcome: 'resolved' | 'requeued'
      readonly recoverySource: 'blob' | 'fetch-by-id' | 'sequence-backfill' | 'unavailable'
      readonly actorId: string
      readonly timestamp: string
    }
  | {
      readonly event: 'inbound.dead-letter.discarded'
      readonly workspaceId: string
      readonly epoch: string
      readonly deadLetterId: string
      readonly portKey: InboundPipelinePortKey
      readonly sourceSystem: string
      readonly payloadSha256: string
      readonly resolvedByActorId: string
      readonly retainUntil: string
      readonly timestamp: string
    }
  | {
      readonly event: 'inbound.dead-letter.retention-sweep'
      readonly sweptCount: number
      readonly blobsDeleted: number
      readonly dbRefsCleared: number
      readonly orphansDeleted: number
      readonly failedCount: number
      readonly deadLetterIds: readonly string[]
      readonly payloadSha256s: readonly string[]
      readonly timestamp: string
    }
  | {
      readonly event: 'inbound.heartbeat.interrupted'
      readonly workspaceId: string
      readonly epoch: string
      readonly portKey: InboundPipelinePortKey
      readonly sourceSystem: string
      readonly lastHeartbeatAt: string | null
      readonly timestamp: string
    }

export type InboundReliabilityTelemetryObserver = (event: InboundReliabilityTelemetryEvent) => void

export interface InboundReliabilityLogger {
  info?(entry: Readonly<Record<string, unknown>>): void
  warn?(entry: Readonly<Record<string, unknown>>): void
  error?(entry: Readonly<Record<string, unknown>>): void
}

export type InboundMessageHandlerOutcome =
  | {
      readonly outcome: 'accepted'
      readonly effects?: readonly CommandEffect[]
      readonly detail?: string
    }
  | {
      readonly outcome: 'duplicate' | 'ignored-stale'
      readonly detail?: string
    }
  | {
      readonly outcome: 'dead-letter'
      readonly failureKind: InboundDeadLetterFailureKind
      readonly failureSummary: string
    }

export interface InboundMessageHandlerContext<TPayload = unknown> {
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
  readonly portKey: InboundPipelinePortKey
  readonly sourceSystem: string
  readonly systemActor: ActorContext
  readonly messageId?: string | undefined
  readonly sequence?: number | undefined
  readonly occurredAt?: string | undefined
  readonly revision?: InboundRevisionMetadata | undefined
  readonly payload: TPayload
  readonly payloadSha256: string
  readonly isRetry: boolean
  readonly isBackfill: boolean
  readonly deadLetterId?: string | undefined
  readonly executeAsSystem: <Data>(
    options: {
      readonly operation?: string | undefined
      readonly idempotencyKey?: string | undefined
      readonly dataSchema: z.ZodType<Data>
      readonly input?: unknown
      readonly expectedVersions?: Record<string, string> | undefined
    },
    work: (transaction: CommandTransaction) => CommandHandlerResult<Data>,
  ) => CommandResponse<Data>
}

export type InboundMessageHandler<TPayload = unknown> = (
  context: InboundMessageHandlerContext<TPayload>,
) => Promise<InboundMessageHandlerOutcome> | InboundMessageHandlerOutcome

export interface InboundDeadLetterRecord {
  readonly workspaceId: string
  readonly epoch: string
  readonly deadLetterId: string
  readonly portKey: InboundPipelinePortKey
  readonly sourceSystem: string
  readonly sourceMessageId: string | null
  readonly sourceSequence: number | null
  readonly failureKind: InboundDeadLetterFailureKind
  readonly failureSummary: string
  readonly payloadSha256: string
  readonly payloadBlobRef: string | null
  readonly retainUntil: string
  readonly status: InboundDeadLetterStatus
  readonly attemptCount: number
  readonly firstFailedAt: string
  readonly lastFailedAt: string
  readonly resolvedAt: string | null
  readonly resolvedByActorId: string | null
  readonly resolutionNote: string | null
}

export interface EnqueueDeadLetterInput {
  readonly workspaceId: string
  readonly epoch: string
  readonly portKey: InboundPipelinePortKey
  readonly sourceSystem: string
  readonly sourceMessageId?: string | undefined
  readonly sourceSequence?: number | undefined
  readonly failureKind: InboundDeadLetterFailureKind
  readonly failureSummary: string
  readonly rawPayload: Uint8Array | string
}

export interface EnqueueDeadLetterResult {
  readonly record: InboundDeadLetterRecord
  readonly deduplicated: boolean
}

export interface IngestRawMessageInput {
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId?: string | undefined
  readonly portKey: InboundPipelinePortKey
  readonly sourceSystem: string
  readonly rawPayload: Uint8Array | string
  readonly sourceMessageId?: string | undefined
  readonly sourceSequence?: number | undefined
  readonly occurredAt?: string | undefined
  readonly signatureInput?: Omit<InboundCallbackSignatureInput, 'sourceSystem' | 'rawBody'> | undefined
  readonly isBackfill?: boolean | undefined
  readonly autoBackfillGaps?: boolean | undefined
  readonly advanceCursorOnFailure?: boolean | undefined
}

export interface IngestMessageResult {
  readonly outcome: 'accepted' | 'duplicate' | 'ignored-stale' | 'dead-lettered' | 'gap-backfill-failed'
  readonly payloadSha256: string
  readonly deadLetter?: InboundDeadLetterRecord | undefined
  readonly systemActorId?: string | undefined
  readonly systemRoleCode?: string | undefined
  readonly backfill?: {
    readonly gapFromSequence: number
    readonly gapToSequence: number
    readonly outcome: 'completed' | 'failed'
    readonly processedCount: number
    readonly deadLetteredCount: number
  } | undefined
}

export interface PollSourceInput {
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId?: string | undefined
  readonly portKey: InboundPipelinePortKey
  readonly sourceSystem: string
  readonly limit?: number | undefined
  readonly autoBackfillGaps?: boolean | undefined
}

export interface PollSourceResult {
  readonly portKey: InboundPipelinePortKey
  readonly sourceSystem: string
  readonly status: 'ready' | 'unconnected' | 'unknown'
  readonly processedCount: number
  readonly deadLetteredCount: number
  readonly duplicateOrStaleCount: number
  readonly gapDetected: boolean
  readonly backfillTriggered: boolean
  readonly backfillOutcome?: 'completed' | 'failed' | undefined
  readonly cursor: InboundFeedCursorView | undefined
  readonly errorSummary?: string | undefined
}

export interface InboundDeadLetterRetentionSweepOptions {
  readonly now?: string | undefined
  readonly batchLimit?: number | undefined
  readonly onBeforeClearDbRef?: (entry: {
    readonly deadLetterId: string
    readonly payloadBlobRef: string
    readonly payloadSha256: string
  }) => Promise<void> | void
}

export interface InboundDeadLetterRetentionSweepResult {
  readonly sweptCount: number
  readonly blobsDeleted: number
  readonly dbRefsCleared: number
  readonly orphansDeleted: number
  readonly failedCount: number
  readonly deadLetterIds: readonly string[]
  readonly payloadSha256s: readonly string[]
}

export interface InboundReliabilityPort {
  registerMessageHandler<TPayload = unknown>(
    portKey: InboundPipelinePortKey,
    handler: InboundMessageHandler<TPayload>,
    options?: { readonly sourceSystem?: string | undefined },
  ): () => void
  setTelemetryObserver(observer: InboundReliabilityTelemetryObserver | undefined): void
  setLogger(logger: InboundReliabilityLogger | undefined): void
  attachPortRegistry(ports: PortRegistry): void
  attachSystemActorResolver(resolver: InboundSystemActorResolver): void
  handshakeSource(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly cursorToken?: string | undefined
  }): Promise<InboundFeedCursorView>
  recordHeartbeat(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly heartbeatAt?: string | undefined
    readonly heartbeatIntervalMs?: number | undefined
    readonly subscriptionStatus?: InboundSubscriptionStatus | undefined
  }): InboundFeedCursorView
  getCursor(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
  }): InboundFeedCursorView | undefined
  listSources(
    scope: InboundWorkspaceScope,
    filter?: InboundSourcesListInput,
  ): InboundSourcesListResponse
  getPortSyncStatuses(
    scope: { readonly workspaceId: string; readonly epoch: string },
  ): Partial<Record<CapabilityPortKey, CapabilitySyncStatus>>
  checkHeartbeatsAndBackfill(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId?: string | undefined
    readonly portKey?: InboundPipelinePortKey | undefined
    readonly sourceSystem?: string | undefined
    readonly maxConcurrency?: number | undefined
    readonly shouldStop?: (() => boolean) | undefined
  }): Promise<readonly {
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly syncStatus: InboundStatusSyncStatus
    readonly backfillTriggered: boolean
    readonly backfillOutcome?: 'completed' | 'failed' | undefined
  }[]>
  checkAllActiveHeartbeatsAndBackfill(options?: {
    readonly maxConcurrency?: number | undefined
    readonly shouldStop?: (() => boolean) | undefined
  }): Promise<readonly {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly syncStatus: InboundStatusSyncStatus
    readonly backfillTriggered: boolean
    readonly backfillOutcome?: 'completed' | 'failed' | undefined
  }[]>
  pollSource(input: PollSourceInput): Promise<PollSourceResult>
  ingestRawMessage(input: IngestRawMessageInput): Promise<IngestMessageResult>
  enqueueDeadLetter(input: EnqueueDeadLetterInput): Promise<EnqueueDeadLetterResult>
  getDeadLetter(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly deadLetterId: string
  }): InboundDeadLetterRecord | undefined
  listDeadLetters(
    scope: InboundWorkspaceScope,
    filter?: Partial<InboundDeadLettersListInput>,
  ): InboundDeadLettersListResponse
  triggerBackfill(input: {
    readonly context: ActorContext
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly fromSequence?: number | undefined
    readonly toSequence?: number | undefined
    readonly sourceId?: string | undefined
    readonly reason?: string | undefined
    readonly idempotencyKey: string
  }): Promise<CommandResponse<InboundBackfillTriggerData>>
  retryDeadLetter(input: {
    readonly context: ActorContext
    readonly deadLetterId: string
    readonly sourceId?: string | undefined
    readonly note?: string | undefined
    readonly idempotencyKey: string
  }): Promise<CommandResponse<InboundDeadLetterRetryData>>
  discardDeadLetter(input: {
    readonly context: ActorContext
    readonly deadLetterId: string
    readonly resolutionNote: string
    readonly idempotencyKey: string
  }): CommandResponse<InboundDeadLetterDiscardData>
  sweepExpiredDeadLetterPayloads(
    options?: InboundDeadLetterRetentionSweepOptions,
  ): Promise<InboundDeadLetterRetentionSweepResult>
}

export const INBOUND_RELIABILITY_PORT = createPortToken<InboundReliabilityPort>(
  'kernel.inbound-reliability',
  {
    owner: 'kernel',
    description: 'Kernel inbound reliability pipeline: persistent feed cursors, heartbeat health, sequence gap backfill, dead-letter isolation, binary payload retention sweep, and system principal dispatch',
  },
)

export interface InboundReliabilityServiceOptions {
  readonly database: ClinMeshDatabase
  readonly commands: CommandExecutor
  readonly blobStore: BlobStorePort
  readonly ports?: PortRegistry | undefined
  readonly resolveSystemActor?: InboundSystemActorResolver | undefined
  readonly now?: (() => Date) | undefined
  readonly deadLetterRetentionDays?: number | undefined
  readonly deadLetterRetentionMs?: number | undefined
  readonly defaultHeartbeatIntervalMs?: number | undefined
  readonly heartbeatGraceMultiplier?: number | undefined
  readonly maxConcurrentBackfills?: number | undefined
  readonly retryLeaseMs?: number | undefined
  readonly telemetryObserver?: InboundReliabilityTelemetryObserver | undefined
  readonly telemetryPseudonymizationKey?: Buffer | string | undefined
  readonly logger?: InboundReliabilityLogger | undefined
}

const cursorRowSchema = z.object({
  workspace_id: z.string(),
  epoch: z.string(),
  port_key: inboundPipelinePortKeySchema,
  source_system: z.string(),
  subscription_status: z.enum(['handshaking', 'active', 'suspended']),
  cursor_token: z.string().nullable(),
  last_sequence: z.number().int().nullable(),
  last_event_at: z.string().nullable(),
  last_heartbeat_at: z.string().nullable(),
  gap_from_sequence: z.number().int().nullable(),
  gap_to_sequence: z.number().int().nullable(),
  backfill_status: z.enum(['idle', 'running', 'failed']),
  backfill_started_at: z.string().nullable(),
  last_error_summary: z.string().nullable(),
  updated_at: z.string(),
})

type CursorRow = z.infer<typeof cursorRowSchema>

const cursorWithPendingCountRowSchema = cursorRowSchema.extend({
  pending_dead_letter_count: z.number().int().nonnegative(),
})

const deadLetterRowSchema = z.object({
  workspace_id: z.string(),
  epoch: z.string(),
  dead_letter_id: z.string(),
  port_key: inboundPipelinePortKeySchema,
  source_system: z.string(),
  source_message_id: z.string().nullable(),
  source_sequence: z.number().int().nullable(),
  failure_kind: z.enum([
    'parse-error',
    'schema-invalid',
    'idempotency-conflict',
    'unsupported-status',
    'unmapped-code',
    'patient-unmatched',
    'signature-invalid',
    'handler-error',
  ]),
  failure_summary: z.string(),
  payload_sha256: z.string(),
  payload_blob_ref: z.string().nullable(),
  retain_until: z.string(),
  status: z.enum(['open', 'retrying', 'resolved', 'discarded']),
  attempt_count: z.number().int(),
  first_failed_at: z.string(),
  last_failed_at: z.string(),
  resolved_at: z.string().nullable(),
  resolved_by_actor_id: z.string().nullable(),
  resolution_note: z.string().nullable(),
})

type DeadLetterRow = z.infer<typeof deadLetterRowSchema>

const processedMessageRowSchema = z.object({
  workspace_id: z.string(),
  epoch: z.string(),
  port_key: inboundPipelinePortKeySchema,
  source_system: z.string(),
  processed_id: z.string(),
  source_message_id: z.string().nullable(),
  source_sequence: z.number().int().nullable(),
  event_kind: z.enum(['data-event', 'status-event', 'control']),
  outcome: z.enum(['accepted', 'duplicate', 'ignored-stale', 'dead-lettered', 'skipped']),
  payload_sha256: z.string(),
  canonical_payload_sha256: z.string(),
  processed_at: z.string(),
})

type ProcessedMessageRow = z.infer<typeof processedMessageRowSchema>

const sequenceOnlyRowSchema = z.object({
  source_sequence: z.number().int(),
})

function computeSemanticPayloadFingerprint(
  parsed: ParsedInboundEvent,
  rawPayloadSha256: string,
): string {
  if (parsed.kind === 'data-event') {
    return canonicalJsonHash({
      kind: parsed.kind,
      sourceSystem: parsed.sourceSystem,
      revision: parsed.revision ?? null,
      payload: parsed.payload,
    })
  }
  if (parsed.kind === 'status-event') {
    return canonicalJsonHash({
      kind: parsed.kind,
      sourceSystem: parsed.sourceSystem,
      entityId: parsed.entityId,
      stateSequence: parsed.stateSequence,
      payload: parsed.payload,
    })
  }
  return rawPayloadSha256
}

const defaultInboundReceiptDataSchema = z.object({
  accepted: z.literal(true),
  portKey: inboundPipelinePortKeySchema,
  sourceSystem: z.string().min(1),
  payloadSha256: z.string().length(64),
}).strict()

function mapDeadLetterRowToRecord(row: DeadLetterRow): InboundDeadLetterRecord {
  return {
    workspaceId: row.workspace_id,
    epoch: row.epoch,
    deadLetterId: row.dead_letter_id,
    portKey: row.port_key,
    sourceSystem: row.source_system,
    sourceMessageId: row.source_message_id,
    sourceSequence: row.source_sequence,
    failureKind: row.failure_kind,
    failureSummary: row.failure_summary,
    payloadSha256: row.payload_sha256,
    payloadBlobRef: row.payload_blob_ref,
    retainUntil: row.retain_until,
    status: row.status,
    attemptCount: row.attempt_count,
    firstFailedAt: row.first_failed_at,
    lastFailedAt: row.last_failed_at,
    resolvedAt: row.resolved_at,
    resolvedByActorId: row.resolved_by_actor_id,
    resolutionNote: row.resolution_note,
  }
}

function mapDeadLetterRecordToView(record: InboundDeadLetterRecord): InboundDeadLetterView {
  return inboundDeadLetterViewSchema.parse({
    workspaceId: record.workspaceId,
    epoch: record.epoch,
    deadLetterId: record.deadLetterId,
    portKey: record.portKey,
    sourceSystem: record.sourceSystem,
    sourceMessageId: record.sourceMessageId,
    sourceSequence: record.sourceSequence,
    failureKind: record.failureKind,
    failureSummary: record.failureSummary,
    payloadSha256: record.payloadSha256,
    hasPayloadBlob: record.payloadBlobRef !== null,
    retainUntil: record.retainUntil,
    status: record.status,
    attemptCount: record.attemptCount,
    firstFailedAt: record.firstFailedAt,
    lastFailedAt: record.lastFailedAt,
    resolvedAt: record.resolvedAt,
    resolvedByActorId: record.resolvedByActorId,
    resolutionNote: record.resolutionNote,
  })
}

function isDataFeedPortKey(portKey: InboundPipelinePortKey): portKey is InboundDataFeedPortKey {
  return portKey === 'patient-encounter-feed'
    || portKey === 'service-request-feed'
    || portKey === 'diagnostic-report-feed'
}

type ParsedInboundEvent =
  | {
      readonly kind: 'handshake'
      readonly sourceSystem: string
      readonly messageId: string
      readonly sequence: number
      readonly cursorToken?: string | undefined
      readonly occurredAt: string
      readonly subscriptionStatus: InboundSubscriptionStatus
      readonly heartbeatIntervalMs: number
    }
  | {
      readonly kind: 'heartbeat'
      readonly sourceSystem: string
      readonly messageId: string
      readonly sequence: number
      readonly cursorToken?: string | undefined
      readonly occurredAt: string
      readonly heartbeatIntervalMs: number
    }
  | {
      readonly kind: 'data-event'
      readonly sourceSystem: string
      readonly messageId: string
      readonly sequence?: number | undefined
      readonly cursorToken?: string | undefined
      readonly occurredAt?: string | undefined
      readonly revision?: InboundRevisionMetadata | undefined
      readonly diagnosticCategory?: DiagnosticReportCategory | undefined
      readonly payload:
        | PatientEncounterFeedPayload
        | ServiceRequestFeedPayload
        | DiagnosticReportFeedPayload
        | PatientChannelInboundCallbackPayload
    }
  | {
      readonly kind: 'status-event'
      readonly sourceSystem: string
      readonly messageId: string
      readonly sequence: number
      readonly cursorToken?: string | undefined
      readonly occurredAt: string
      readonly entityId: string
      readonly stateSequence: number
      readonly payload: unknown
    }

function parseInboundObjectForPort(
  portKey: InboundPipelinePortKey,
  decoded: unknown,
  fallbackMeta: {
    readonly sourceSystem: string
    readonly payloadSha256: string
    readonly sourceMessageId?: string | undefined
    readonly sourceSequence?: number | undefined
    readonly occurredAt?: string | undefined
  },
):
  | { readonly ok: true; readonly parsed: ParsedInboundEvent }
  | { readonly ok: false; readonly failureKind: 'schema-invalid'; readonly failureSummary: string } {
  const isEnvelopeLike = typeof decoded === 'object' && decoded !== null && 'eventKind' in decoded

  if (portKey === 'patient-encounter-feed') {
    if (isEnvelopeLike) {
      const res = patientEncounterFeedEnvelopeSchema.safeParse(decoded)
      if (!res.success) {
        return { ok: false, failureKind: 'schema-invalid', failureSummary: summarizeZodErrorWithoutValues(res.error, '患者就诊入站信封校验失败') }
      }
      const env = res.data
      if (env.eventKind === 'handshake') {
        return { ok: true, parsed: { kind: 'handshake', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.sequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, subscriptionStatus: env.subscriptionStatus, heartbeatIntervalMs: env.heartbeatIntervalMs } }
      }
      if (env.eventKind === 'heartbeat') {
        return { ok: true, parsed: { kind: 'heartbeat', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.sequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, heartbeatIntervalMs: env.heartbeatIntervalMs } }
      }
      return { ok: true, parsed: { kind: 'data-event', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.sequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, revision: env.revision, payload: env.payload } }
    }
    const res = patientEncounterFeedPayloadSchema.safeParse(decoded)
    if (!res.success) {
      return { ok: false, failureKind: 'schema-invalid', failureSummary: summarizeZodErrorWithoutValues(res.error, '患者就诊载荷校验失败') }
    }
    return {
      ok: true,
      parsed: {
        kind: 'data-event',
        sourceSystem: res.data.sourceSystem,
        // 绝不拼接外部患者号等 PII，缺省报文编号统一由载荷 SHA-256 前缀派生
        messageId: fallbackMeta.sourceMessageId ?? `patient-encounter:sha256:${fallbackMeta.payloadSha256.slice(0, 16)}`,
        sequence: fallbackMeta.sourceSequence,
        occurredAt: fallbackMeta.occurredAt,
        payload: res.data,
      },
    }
  }

  if (portKey === 'service-request-feed') {
    if (isEnvelopeLike) {
      const res = serviceRequestFeedEnvelopeSchema.safeParse(decoded)
      if (!res.success) {
        return { ok: false, failureKind: 'schema-invalid', failureSummary: summarizeZodErrorWithoutValues(res.error, '申请单入站信封校验失败') }
      }
      const env = res.data
      if (env.eventKind === 'handshake') {
        return { ok: true, parsed: { kind: 'handshake', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.sequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, subscriptionStatus: env.subscriptionStatus, heartbeatIntervalMs: env.heartbeatIntervalMs } }
      }
      if (env.eventKind === 'heartbeat') {
        return { ok: true, parsed: { kind: 'heartbeat', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.sequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, heartbeatIntervalMs: env.heartbeatIntervalMs } }
      }
      return { ok: true, parsed: { kind: 'data-event', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.sequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, revision: env.revision, payload: env.payload } }
    }
    const res = serviceRequestFeedPayloadSchema.safeParse(decoded)
    if (!res.success) {
      return { ok: false, failureKind: 'schema-invalid', failureSummary: summarizeZodErrorWithoutValues(res.error, '申请单载荷校验失败') }
    }
    return {
      ok: true,
      parsed: {
        kind: 'data-event',
        sourceSystem: res.data.sourceSystem,
        // 绝不拼接院方原始开单号，缺省报文编号统一由载荷 SHA-256 前缀派生
        messageId: fallbackMeta.sourceMessageId ?? `service-request:sha256:${fallbackMeta.payloadSha256.slice(0, 16)}`,
        sequence: fallbackMeta.sourceSequence,
        occurredAt: fallbackMeta.occurredAt,
        payload: res.data,
      },
    }
  }

  if (portKey === 'diagnostic-report-feed') {
    if (isEnvelopeLike) {
      const res = diagnosticReportFeedEnvelopeSchema.safeParse(decoded)
      if (!res.success) {
        return { ok: false, failureKind: 'schema-invalid', failureSummary: summarizeZodErrorWithoutValues(res.error, '检查检验报告入站信封校验失败') }
      }
      const env = res.data
      if (env.eventKind === 'handshake') {
        return { ok: true, parsed: { kind: 'handshake', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.sequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, subscriptionStatus: env.subscriptionStatus, heartbeatIntervalMs: env.heartbeatIntervalMs } }
      }
      if (env.eventKind === 'heartbeat') {
        return { ok: true, parsed: { kind: 'heartbeat', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.sequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, heartbeatIntervalMs: env.heartbeatIntervalMs } }
      }
      return {
        ok: true,
        parsed: {
          kind: 'data-event',
          sourceSystem: env.sourceSystem,
          messageId: env.messageId,
          sequence: env.sequence,
          cursorToken: env.cursorToken,
          occurredAt: env.occurredAt,
          revision: env.revision,
          diagnosticCategory: env.payload.category,
          payload: env.payload,
        },
      }
    }
    const res = diagnosticReportFeedPayloadSchema.safeParse(decoded)
    if (!res.success) {
      return { ok: false, failureKind: 'schema-invalid', failureSummary: summarizeZodErrorWithoutValues(res.error, '检查检验报告载荷校验失败') }
    }
    return {
      ok: true,
      parsed: {
        kind: 'data-event',
        sourceSystem: res.data.sourceSystem,
        // 绝不拼接院方原始报告号，缺省报文编号统一由载荷 SHA-256 前缀派生
        messageId: fallbackMeta.sourceMessageId ?? `diagnostic-report:sha256:${fallbackMeta.payloadSha256.slice(0, 16)}`,
        sequence: fallbackMeta.sourceSequence,
        occurredAt: fallbackMeta.occurredAt,
        diagnosticCategory: res.data.category,
        payload: res.data,
      },
    }
  }

  if (portKey === 'critical-alert-status') {
    const res = criticalAlertStatusEnvelopeSchema.safeParse(decoded)
    if (!res.success) {
      return { ok: false, failureKind: 'schema-invalid', failureSummary: summarizeZodErrorWithoutValues(res.error, '危急值状态流信封校验失败') }
    }
    const env = res.data
    if (env.eventKind === 'handshake') {
      return { ok: true, parsed: { kind: 'handshake', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.streamSequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, subscriptionStatus: env.subscriptionStatus, heartbeatIntervalMs: env.heartbeatIntervalMs } }
    }
    if (env.eventKind === 'heartbeat') {
      return { ok: true, parsed: { kind: 'heartbeat', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.streamSequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, heartbeatIntervalMs: env.heartbeatIntervalMs } }
    }
    return {
      ok: true,
      parsed: {
        kind: 'status-event',
        sourceSystem: env.sourceSystem,
        messageId: env.messageId,
        sequence: env.streamSequence,
        cursorToken: env.cursorToken,
        occurredAt: env.occurredAt,
        entityId: env.entityId,
        stateSequence: env.stateSequence,
        payload: env.payload,
      },
    }
  }

  if (portKey === 'external-clinical-write') {
    const res = externalClinicalWriteStatusEnvelopeSchema.safeParse(decoded)
    if (!res.success) {
      return { ok: false, failureKind: 'schema-invalid', failureSummary: summarizeZodErrorWithoutValues(res.error, '外部临床写入状态流信封校验失败') }
    }
    const env = res.data
    if (env.eventKind === 'handshake') {
      return { ok: true, parsed: { kind: 'handshake', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.streamSequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, subscriptionStatus: env.subscriptionStatus, heartbeatIntervalMs: env.heartbeatIntervalMs } }
    }
    if (env.eventKind === 'heartbeat') {
      return { ok: true, parsed: { kind: 'heartbeat', sourceSystem: env.sourceSystem, messageId: env.messageId, sequence: env.streamSequence, cursorToken: env.cursorToken, occurredAt: env.occurredAt, heartbeatIntervalMs: env.heartbeatIntervalMs } }
    }
    return {
      ok: true,
      parsed: {
        kind: 'status-event',
        sourceSystem: env.sourceSystem,
        messageId: env.messageId,
        sequence: env.streamSequence,
        cursorToken: env.cursorToken,
        occurredAt: env.occurredAt,
        entityId: env.entityId,
        stateSequence: env.stateSequence,
        payload: env.payload,
      },
    }
  }

  // patient-channel
  const res = patientChannelInboundCallbackPayloadSchema.safeParse(decoded)
  if (!res.success) {
    return { ok: false, failureKind: 'schema-invalid', failureSummary: summarizeZodErrorWithoutValues(res.error, '患者通道入站回调载荷校验失败') }
  }
  return {
    ok: true,
    parsed: {
      kind: 'data-event',
      sourceSystem: res.data.sourceSystem,
      messageId: fallbackMeta.sourceMessageId ?? res.data.callbackId,
      sequence: fallbackMeta.sourceSequence ?? res.data.sequence,
      occurredAt: fallbackMeta.occurredAt ?? res.data.submittedAt,
      payload: res.data,
    },
  }
}

function extractRawEnvelopeMetadata(raw: unknown): {
  readonly sourceMessageId?: string | undefined
  readonly sourceSequence?: number | undefined
  readonly occurredAt?: string | undefined
} {
  if (typeof raw !== 'object' || raw === null) return {}
  const record = raw as Record<string, unknown>
  const messageId = typeof record.messageId === 'string' && record.messageId.trim().length > 0
    ? record.messageId.trim()
    : (typeof record.callbackId === 'string' && record.callbackId.trim().length > 0
        ? record.callbackId.trim()
        : undefined)
  const rawSeq = typeof record.sequence === 'number'
    ? record.sequence
    : (typeof record.streamSequence === 'number' ? record.streamSequence : undefined)
  const sourceSequence = rawSeq !== undefined && Number.isInteger(rawSeq) && rawSeq >= 0
    ? rawSeq
    : undefined
  const occurredAt = typeof record.occurredAt === 'string' && record.occurredAt.trim().length > 0
    ? record.occurredAt.trim()
    : undefined
  return {
    ...(messageId === undefined ? {} : { sourceMessageId: messageId }),
    ...(sourceSequence === undefined ? {} : { sourceSequence }),
    ...(occurredAt === undefined ? {} : { occurredAt }),
  }
}

export class InboundReliabilityService implements InboundReliabilityPort {
  readonly #database: ClinMeshDatabase
  readonly #workspaces: WorkspaceRepository
  readonly #commands: CommandExecutor
  readonly #blobStore: BlobStorePort
  readonly #now: () => Date
  readonly #retentionMs: number
  readonly #defaultHeartbeatIntervalMs: number
  readonly #heartbeatGraceMultiplier: number
  readonly #maxConcurrentBackfills: number
  readonly #retryLeaseMs: number
  readonly #telemetryPseudonymKey: Buffer | string
  #logger: InboundReliabilityLogger | undefined
  #ports: PortRegistry | undefined
  #resolveSystemActor: InboundSystemActorResolver | undefined
  #telemetryObserver: InboundReliabilityTelemetryObserver | undefined
  readonly #handlersByPort = new Map<InboundPipelinePortKey, InboundMessageHandler<unknown>>()
  readonly #handlersBySource = new Map<string, InboundMessageHandler<unknown>>()
  readonly #heartbeatIntervalsBySource = new Map<string, number>()
  readonly #blobKeyQueues = new Map<string, Promise<void>>()
  readonly #inFlightRetryIds = new Set<string>()
  readonly #inFlightBackfills = new Set<string>()
  readonly #statusEntityQueues = new Map<string, Promise<void>>()

  constructor(options: InboundReliabilityServiceOptions) {
    this.#database = options.database
    this.#workspaces = new WorkspaceRepository(options.database)
    this.#commands = options.commands
    this.#blobStore = options.blobStore
    this.#ports = options.ports
    this.#resolveSystemActor = options.resolveSystemActor
    this.#now = options.now ?? (() => new Date())
    const retentionMs = options.deadLetterRetentionMs
      ?? (options.deadLetterRetentionDays ?? DEFAULT_INBOUND_DEAD_LETTER_RETENTION_DAYS) * MS_PER_DAY
    if (!Number.isFinite(retentionMs) || retentionMs <= 0) {
      throw new RangeError(`Invalid inbound dead-letter retentionMs: ${String(retentionMs)}`)
    }
    this.#retentionMs = retentionMs
    this.#defaultHeartbeatIntervalMs = options.defaultHeartbeatIntervalMs ?? DEFAULT_INBOUND_HEARTBEAT_INTERVAL_MS
    this.#heartbeatGraceMultiplier = options.heartbeatGraceMultiplier ?? DEFAULT_INBOUND_HEARTBEAT_GRACE_MULTIPLIER
    const maxConcurrentBackfills = options.maxConcurrentBackfills ?? DEFAULT_INBOUND_MAX_CONCURRENT_BACKFILLS
    if (!Number.isInteger(maxConcurrentBackfills) || maxConcurrentBackfills <= 0) {
      throw new RangeError(`Invalid inbound maxConcurrentBackfills: ${String(maxConcurrentBackfills)}`)
    }
    this.#maxConcurrentBackfills = maxConcurrentBackfills
    const retryLeaseMs = options.retryLeaseMs ?? DEFAULT_INBOUND_RETRY_LEASE_MS
    if (!Number.isFinite(retryLeaseMs) || retryLeaseMs <= 0) {
      throw new RangeError(`Invalid inbound dead-letter retryLeaseMs: ${String(retryLeaseMs)}`)
    }
    this.#retryLeaseMs = retryLeaseMs
    this.#telemetryPseudonymKey = options.telemetryPseudonymizationKey ?? randomBytes(32)
    this.#telemetryObserver = options.telemetryObserver
    this.#logger = options.logger
  }

  /**
   * 进程启动恢复：将上一进程异常退出遗留在持久化表中的 `retrying` 死信回滚为 `open`，
   * 并将遗留的 `running` 补拉状态标记为 `failed`，确保单实例 SQLite 重启后可立即重试恢复。
   */
  recoverInterruptedOperationsOnBoot(): {
    readonly recoveredRetryingDeadLetters: number
    readonly recoveredRunningBackfills: number
  } {
    const nowIso = this.#now().toISOString()
    const deadLetterResult = this.#database.driver.prepare(`
      UPDATE inbound_dead_letter
      SET status = 'open'
      WHERE status = 'retrying'
    `).run()
    const backfillResult = this.#database.driver.prepare(`
      UPDATE inbound_feed_cursor
      SET backfill_status = 'failed',
          last_error_summary = '服务重启中断了进行中的入站补拉，已恢复为可重新触发状态',
          updated_at = ?
      WHERE backfill_status = 'running'
    `).run(nowIso)

    const recoveredRetryingDeadLetters = Number(deadLetterResult.changes)
    const recoveredRunningBackfills = Number(backfillResult.changes)
    if (recoveredRetryingDeadLetters > 0 || recoveredRunningBackfills > 0) {
      this.#logger?.warn?.({
        event: 'inbound.boot-recovery',
        recoveredRetryingDeadLetters,
        recoveredRunningBackfills,
        timestamp: nowIso,
      })
    }
    return {
      recoveredRetryingDeadLetters,
      recoveredRunningBackfills,
    }
  }

  attachPortRegistry(ports: PortRegistry): void {
    this.#ports = ports
  }

  attachSystemActorResolver(resolver: InboundSystemActorResolver): void {
    this.#resolveSystemActor = resolver
  }

  setTelemetryObserver(observer: InboundReliabilityTelemetryObserver | undefined): void {
    this.#telemetryObserver = observer
  }

  setLogger(logger: InboundReliabilityLogger | undefined): void {
    this.#logger = logger
  }

  registerMessageHandler<TPayload = unknown>(
    portKey: InboundPipelinePortKey,
    handler: InboundMessageHandler<TPayload>,
    options?: { readonly sourceSystem?: string | undefined },
  ): () => void {
    const validatedPort = assertInboundPipelinePortKey(portKey)
    const typedHandler = handler as InboundMessageHandler<unknown>
    if (options?.sourceSystem !== undefined) {
      const key = this.#sourceMapKey(validatedPort, options.sourceSystem)
      this.#handlersBySource.set(key, typedHandler)
      return () => {
        if (this.#handlersBySource.get(key) === typedHandler) {
          this.#handlersBySource.delete(key)
        }
      }
    }
    this.#handlersByPort.set(validatedPort, typedHandler)
    return () => {
      if (this.#handlersByPort.get(validatedPort) === typedHandler) {
        this.#handlersByPort.delete(validatedPort)
      }
    }
  }

  #sourceMapKey(portKey: InboundPipelinePortKey, sourceSystem: string): string {
    return `${portKey}\u0000${sourceSystem}`
  }

  #heartbeatKey(workspaceId: string, epoch: string, portKey: InboundPipelinePortKey, sourceSystem: string): string {
    return `${workspaceId}\u0000${epoch}\u0000${portKey}\u0000${sourceSystem}`
  }

  #backfillLockKey(
    workspaceId: string,
    epoch: string,
    portKey: InboundPipelinePortKey,
    sourceSystem: string,
  ): string {
    return `${workspaceId}\u0000${epoch}\u0000${portKey}\u0000${sourceSystem}`
  }

  #retryLockKey(workspaceId: string, epoch: string, deadLetterId: string): string {
    return `${workspaceId}\u0000${epoch}\u0000${deadLetterId}`
  }

  async #withBlobKeyLock<T>(blobKey: string, work: () => Promise<T>): Promise<T> {
    // 跨到期清扫、死信入队续期与死信重试读取共享按 blobKey 的异步互斥，
    // 防止异步 blobStore.delete 与同原文续期／读取交错造成“引用存在但文件已删”。
    const previous = this.#blobKeyQueues.get(blobKey) ?? Promise.resolve()
    let releaseCurrent!: () => void
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve
    })
    const tail = previous.then(() => current, () => current)
    this.#blobKeyQueues.set(blobKey, tail)
    await previous.catch(() => {})
    try {
      return await work()
    } finally {
      releaseCurrent()
      if (this.#blobKeyQueues.get(blobKey) === tail) {
        this.#blobKeyQueues.delete(blobKey)
      }
    }
  }

  async #withStatusEntityLock<T>(
    input: {
      readonly workspaceId: string
      readonly epoch: string
      readonly portKey: InboundPipelinePortKey
      readonly sourceSystem: string
      readonly entityId: string
    },
    work: () => Promise<T>,
  ): Promise<T> {
    // 跨正常入站与死信重试按实体串行化「读取水位 → 异步执行 handler → 推进持久水位」，
    // 防止同一实体并发到达两个状态时旧状态 handler 晚完成而覆盖新状态。
    const key = `${input.workspaceId}\u0000${input.epoch}\u0000${input.portKey}\u0000${input.sourceSystem}\u0000${input.entityId}`
    const previous = this.#statusEntityQueues.get(key) ?? Promise.resolve()
    let releaseCurrent!: () => void
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve
    })
    const tail = previous.then(() => current, () => current)
    this.#statusEntityQueues.set(key, tail)
    await previous.catch(() => {})
    try {
      return await work()
    } finally {
      releaseCurrent()
      if (this.#statusEntityQueues.get(key) === tail) {
        this.#statusEntityQueues.delete(key)
      }
    }
  }

  #readStatusEntityWatermark(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly entityId: string
  }): number | null {
    const row = this.#database.driver.prepare(`
      SELECT state_sequence
      FROM inbound_status_watermark
      WHERE workspace_id = ?
        AND epoch = ?
        AND port_key = ?
        AND source_system = ?
        AND entity_id = ?
    `).get(
      input.workspaceId,
      input.epoch,
      input.portKey,
      input.sourceSystem,
      input.entityId,
    ) as { state_sequence: number } | undefined
    return row?.state_sequence ?? null
  }

  #recordStatusEntityWatermark(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly entityId: string
    readonly stateSequence: number
    readonly updatedAt?: string | undefined
  }): void {
    // 持久化单调前进实体状态水位，确保进程重启后入站与死信重试仍能拒绝落后状态。
    const nowIso = input.updatedAt ?? this.#now().toISOString()
    this.#database.driver.prepare(`
      INSERT INTO inbound_status_watermark (
        workspace_id, epoch, port_key, source_system, entity_id, state_sequence, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, epoch, port_key, source_system, entity_id)
      DO UPDATE SET
        state_sequence = excluded.state_sequence,
        updated_at = excluded.updated_at
      WHERE excluded.state_sequence > inbound_status_watermark.state_sequence
    `).run(
      input.workspaceId,
      input.epoch,
      input.portKey,
      input.sourceSystem,
      input.entityId,
      input.stateSequence,
      nowIso,
    )
  }

  #computeRetainUntil(baseIso: string): string {
    const baseMs = Date.parse(baseIso)
    const effectiveBaseMs = Number.isFinite(baseMs) ? baseMs : this.#now().getTime()
    return new Date(effectiveBaseMs + this.#retentionMs).toISOString()
  }

  #emitTelemetry(event: InboundReliabilityTelemetryEvent): void {
    try {
      this.#telemetryObserver?.(event)
    } catch {
      // Telemetry observer errors must never break inbound reliability processing.
    }
    if (this.#logger !== undefined) {
      const logEntry: Readonly<Record<string, unknown>> = Object.fromEntries(Object.entries(event))
      if (event.event === 'inbound.dead-letter.enqueued' || event.event === 'inbound.heartbeat.interrupted') {
        this.#logger.warn?.(logEntry)
      } else {
        this.#logger.info?.(logEntry)
      }
    }
  }

  #resolveScenarioRunId(workspaceId: string, epoch: string, explicitRunId?: string): string {
    if (explicitRunId !== undefined && explicitRunId.trim().length > 0) {
      return explicitRunId
    }
    const row = this.#database.driver.prepare(`
      SELECT scenario_run_id
      FROM scenario_run
      WHERE workspace_id = ? AND epoch = ?
      ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, started_at DESC
      LIMIT 1
    `).get(workspaceId, epoch) as { scenario_run_id?: unknown } | undefined
    if (typeof row?.scenario_run_id === 'string' && row.scenario_run_id.length > 0) {
      return row.scenario_run_id
    }
    return 'scenario-run-1'
  }

  #resolveSystemActorOrThrow(input: InboundSystemActorResolverInput): ActorContext {
    if (this.#resolveSystemActor === undefined) {
      throw new InboundReliabilityError(
        'INBOUND_SYSTEM_ACTOR_RESOLVER_UNAVAILABLE',
        'InboundReliabilityService has no attached system actor resolver',
        500,
      )
    }
    return this.#resolveSystemActor(input)
  }

  #resolveHeartbeatIntervalMs(
    workspaceId: string,
    epoch: string,
    portKey: InboundPipelinePortKey,
    sourceSystem: string,
  ): number {
    return this.#heartbeatIntervalsBySource.get(
      this.#heartbeatKey(workspaceId, epoch, portKey, sourceSystem),
    ) ?? this.#defaultHeartbeatIntervalMs
  }

  #computeCursorSyncStatus(row: CursorRow, nowIso: string): InboundStatusSyncStatus {
    if (row.subscription_status === 'suspended') {
      return 'interrupted'
    }
    const intervalMs = this.#resolveHeartbeatIntervalMs(
      row.workspace_id,
      row.epoch,
      row.port_key,
      row.source_system,
    )
    return isInboundHeartbeatTimedOut({
      lastHeartbeatAt: row.last_heartbeat_at,
      now: nowIso,
      heartbeatIntervalMs: intervalMs,
      graceMultiplier: this.#heartbeatGraceMultiplier,
    })
      ? 'interrupted'
      : 'ok'
  }

  #countPendingDeadLettersForSource(
    workspaceId: string,
    epoch: string,
    portKey: InboundPipelinePortKey,
    sourceSystem: string,
  ): number {
    const row = this.#database.driver.prepare(`
      SELECT COUNT(*) AS count
      FROM inbound_dead_letter
      WHERE workspace_id = ? AND epoch = ? AND port_key = ? AND source_system = ?
        AND status IN ('open', 'retrying')
    `).get(workspaceId, epoch, portKey, sourceSystem) as { count: number }
    return row.count
  }

  #mapCursorRowToView(
    row: CursorRow,
    nowIso = this.#now().toISOString(),
    pendingDeadLetterCount?: number,
  ): InboundFeedCursorView {
    return inboundFeedCursorViewSchema.parse({
      workspaceId: row.workspace_id,
      epoch: row.epoch,
      portKey: row.port_key,
      sourceSystem: row.source_system,
      subscriptionStatus: row.subscription_status,
      syncStatus: this.#computeCursorSyncStatus(row, nowIso),
      cursorToken: row.cursor_token,
      lastSequence: row.last_sequence,
      lastEventAt: row.last_event_at,
      lastHeartbeatAt: row.last_heartbeat_at,
      gapFromSequence: row.gap_from_sequence,
      gapToSequence: row.gap_to_sequence,
      backfillStatus: row.backfill_status,
      backfillStartedAt: row.backfill_started_at,
      lastErrorSummary: row.last_error_summary,
      updatedAt: row.updated_at,
      pendingDeadLetterCount: pendingDeadLetterCount ?? this.#countPendingDeadLettersForSource(
        row.workspace_id,
        row.epoch,
        row.port_key,
        row.source_system,
      ),
    })
  }

  #readCursorRow(
    workspaceId: string,
    epoch: string,
    portKey: InboundPipelinePortKey,
    sourceSystem: string,
  ): CursorRow | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT workspace_id, epoch, port_key, source_system, subscription_status,
             cursor_token, last_sequence, last_event_at, last_heartbeat_at,
             gap_from_sequence, gap_to_sequence, backfill_status, backfill_started_at,
             last_error_summary, updated_at
      FROM inbound_feed_cursor
      WHERE workspace_id = ? AND epoch = ? AND port_key = ? AND source_system = ?
    `).get(workspaceId, epoch, portKey, sourceSystem)
    return raw === undefined ? undefined : cursorRowSchema.parse(raw)
  }

  #upsertCursorRow(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly subscriptionStatus?: InboundSubscriptionStatus | undefined
    readonly cursorToken?: string | null | undefined
    readonly lastSequence?: number | null | undefined
    readonly lastEventAt?: string | null | undefined
    readonly lastHeartbeatAt?: string | null | undefined
    readonly gapFromSequence?: number | null | undefined
    readonly gapToSequence?: number | null | undefined
    readonly backfillStatus?: InboundBackfillStatus | undefined
    readonly backfillStartedAt?: string | null | undefined
    readonly lastErrorSummary?: string | null | undefined
    readonly updatedAt?: string | undefined
  }): CursorRow {
    const nowIso = input.updatedAt ?? this.#now().toISOString()
    const existing = this.#readCursorRow(input.workspaceId, input.epoch, input.portKey, input.sourceSystem)
    const subscriptionStatus = input.subscriptionStatus ?? existing?.subscription_status ?? 'active'
    const cursorToken = input.cursorToken !== undefined ? input.cursorToken : (existing?.cursor_token ?? null)
    const lastSequence = input.lastSequence !== undefined ? input.lastSequence : (existing?.last_sequence ?? null)
    const lastEventAt = input.lastEventAt !== undefined ? input.lastEventAt : (existing?.last_event_at ?? null)
    const lastHeartbeatAt = input.lastHeartbeatAt !== undefined ? input.lastHeartbeatAt : (existing?.last_heartbeat_at ?? null)
    const gapFromSequence = input.gapFromSequence !== undefined ? input.gapFromSequence : (existing?.gap_from_sequence ?? null)
    const gapToSequence = input.gapToSequence !== undefined ? input.gapToSequence : (existing?.gap_to_sequence ?? null)
    const backfillStatus = input.backfillStatus ?? existing?.backfill_status ?? 'idle'
    const backfillStartedAt = input.backfillStartedAt !== undefined
      ? input.backfillStartedAt
      : (existing?.backfill_started_at ?? (backfillStatus === 'running' ? nowIso : null))
    const lastErrorSummary = input.lastErrorSummary !== undefined
      ? input.lastErrorSummary
      : (existing?.last_error_summary ?? null)

    this.#database.driver.prepare(`
      INSERT INTO inbound_feed_cursor (
        workspace_id, epoch, port_key, source_system, subscription_status,
        cursor_token, last_sequence, last_event_at, last_heartbeat_at,
        gap_from_sequence, gap_to_sequence, backfill_status, backfill_started_at,
        last_error_summary, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, epoch, port_key, source_system) DO UPDATE SET
        subscription_status = excluded.subscription_status,
        cursor_token = excluded.cursor_token,
        last_sequence = excluded.last_sequence,
        last_event_at = excluded.last_event_at,
        last_heartbeat_at = excluded.last_heartbeat_at,
        gap_from_sequence = excluded.gap_from_sequence,
        gap_to_sequence = excluded.gap_to_sequence,
        backfill_status = excluded.backfill_status,
        backfill_started_at = excluded.backfill_started_at,
        last_error_summary = excluded.last_error_summary,
        updated_at = excluded.updated_at
    `).run(
      input.workspaceId,
      input.epoch,
      input.portKey,
      input.sourceSystem,
      subscriptionStatus,
      cursorToken,
      lastSequence,
      lastEventAt,
      lastHeartbeatAt,
      gapFromSequence,
      gapToSequence,
      backfillStatus,
      backfillStartedAt,
      lastErrorSummary,
      nowIso,
    )

    return this.#readCursorRow(input.workspaceId, input.epoch, input.portKey, input.sourceSystem)!
  }

  #findProcessedMessages(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly sourceMessageId?: string | undefined
    readonly sourceSequence?: number | undefined
  }): readonly ProcessedMessageRow[] {
    const clauses: string[] = []
    const params: unknown[] = [input.workspaceId, input.epoch, input.portKey, input.sourceSystem]
    if (input.sourceSequence !== undefined) {
      clauses.push('source_sequence = ?')
      params.push(input.sourceSequence)
    }
    if (input.sourceMessageId !== undefined && input.sourceMessageId.length > 0) {
      clauses.push("source_message_id = ? AND event_kind != 'control'")
      params.push(input.sourceMessageId)
    }
    if (clauses.length === 0) return []
    const rows = this.#database.driver.prepare(`
      SELECT workspace_id, epoch, port_key, source_system, processed_id,
             source_message_id, source_sequence, event_kind, outcome,
             payload_sha256, canonical_payload_sha256, processed_at
      FROM inbound_processed_message
      WHERE workspace_id = ? AND epoch = ? AND port_key = ? AND source_system = ?
        AND (${clauses.map(clause => `(${clause})`).join(' OR ')})
    `).all(...params)
    return z.array(processedMessageRowSchema).parse(rows)
  }

  #recordProcessedMessage(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly sourceMessageId?: string | undefined
    readonly sourceSequence?: number | undefined
    readonly eventKind: 'data-event' | 'status-event' | 'control'
    readonly outcome: 'accepted' | 'duplicate' | 'ignored-stale' | 'dead-lettered' | 'skipped'
    readonly payloadSha256: string
    readonly canonicalPayloadSha256: string
    readonly processedAt?: string | undefined
    readonly overwriteExisting?: boolean | undefined
  }): void {
    const normalizedMessageId = input.sourceMessageId !== undefined && input.sourceMessageId.trim().length > 0
      ? input.sourceMessageId.trim()
      : null
    const normalizedSequence = input.sourceSequence ?? null
    if (normalizedMessageId === null && normalizedSequence === null) return
    const processedAt = input.processedAt ?? this.#now().toISOString()

    if (input.overwriteExisting === true) {
      const existing = this.#findProcessedMessages({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey: input.portKey,
        sourceSystem: input.sourceSystem,
        ...(normalizedMessageId === null ? {} : { sourceMessageId: normalizedMessageId }),
        ...(normalizedSequence === null ? {} : { sourceSequence: normalizedSequence }),
      })
      if (existing.length > 0) {
        const target = existing[0]!
        this.#database.driver.prepare(`
          UPDATE inbound_processed_message
          SET event_kind = ?,
              outcome = ?,
              payload_sha256 = ?,
              canonical_payload_sha256 = ?,
              processed_at = ?
          WHERE workspace_id = ? AND epoch = ? AND processed_id = ?
        `).run(
          input.eventKind,
          input.outcome,
          input.payloadSha256,
          input.canonicalPayloadSha256,
          processedAt,
          target.workspace_id,
          target.epoch,
          target.processed_id,
        )
        return
      }
    }

    this.#database.driver.prepare(`
      INSERT INTO inbound_processed_message (
        workspace_id, epoch, port_key, source_system, processed_id,
        source_message_id, source_sequence, event_kind, outcome,
        payload_sha256, canonical_payload_sha256, processed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(
      input.workspaceId,
      input.epoch,
      input.portKey,
      input.sourceSystem,
      uuidv7(),
      normalizedMessageId,
      normalizedSequence,
      input.eventKind,
      input.outcome,
      input.payloadSha256,
      input.canonicalPayloadSha256,
      processedAt,
    )
  }

  #loadAccountedSequencesInRange(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly fromSequence: number
    readonly toSequence: number
  }): readonly number[] {
    if (input.fromSequence > input.toSequence) return []
    const rows = z.array(sequenceOnlyRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT DISTINCT source_sequence
        FROM (
          SELECT source_sequence
          FROM inbound_processed_message
          WHERE workspace_id = ? AND epoch = ? AND port_key = ? AND source_system = ?
            AND source_sequence BETWEEN ? AND ?
          UNION
          SELECT source_sequence
          FROM inbound_dead_letter
          WHERE workspace_id = ? AND epoch = ? AND port_key = ? AND source_system = ?
            AND source_sequence BETWEEN ? AND ?
        )
        ORDER BY source_sequence ASC
      `).all(
        input.workspaceId,
        input.epoch,
        input.portKey,
        input.sourceSystem,
        input.fromSequence,
        input.toSequence,
        input.workspaceId,
        input.epoch,
        input.portKey,
        input.sourceSystem,
        input.fromSequence,
        input.toSequence,
      ),
    )
    return rows.map(row => row.source_sequence)
  }

  #advanceContiguousSequencesFrom(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly startSequence: number
    readonly gapFrom: number | null
    readonly gapTo: number | null
  }): {
    readonly lastSequence: number
    readonly gapFrom: number | null
    readonly gapTo: number | null
  } {
    // 沿已持久化确认序号（inbound_processed_message）逐号向前推进，遇到首个未确认序号立即停止，
    // 并在连续跨过缺口起点时同步收窄或清零缺口。
    let lastSequence = input.startSequence
    let gapFrom = input.gapFrom
    let gapTo = input.gapTo
    const BATCH_SIZE = 500

    while (true) {
      const rows = z.array(sequenceOnlyRowSchema).parse(
        this.#database.driver.prepare(`
          SELECT source_sequence
          FROM inbound_processed_message
          WHERE workspace_id = ? AND epoch = ? AND port_key = ? AND source_system = ?
            AND source_sequence > ?
          ORDER BY source_sequence ASC
          LIMIT ?
        `).all(
          input.workspaceId,
          input.epoch,
          input.portKey,
          input.sourceSystem,
          lastSequence,
          BATCH_SIZE,
        ),
      )
      if (rows.length === 0) break

      let progressed = false
      for (const row of rows) {
        if (row.source_sequence !== lastSequence + 1) {
          return { lastSequence, gapFrom, gapTo }
        }
        lastSequence = row.source_sequence
        progressed = true
        if (gapFrom !== null && gapTo !== null && lastSequence >= gapFrom) {
          if (lastSequence >= gapTo) {
            gapFrom = null
            gapTo = null
          } else {
            gapFrom = lastSequence + 1
          }
        }
      }
      if (!progressed || rows.length < BATCH_SIZE) break
    }

    return { lastSequence, gapFrom, gapTo }
  }

  #advanceCursorAfterSequence(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly sequence?: number | undefined
    readonly cursorToken?: string | undefined
    readonly occurredAt?: string | undefined
    readonly heartbeatAt?: string | undefined
    readonly subscriptionStatus?: InboundSubscriptionStatus | undefined
  }): CursorRow {
    const existing = this.#readCursorRow(input.workspaceId, input.epoch, input.portKey, input.sourceSystem)
    const nowIso = this.#now().toISOString()
    let nextSequence = existing?.last_sequence ?? null
    let nextToken = existing?.cursor_token ?? null
    let gapUpdate: { gapFromSequence: number | null; gapToSequence: number | null } | undefined

    const existingGapFrom = existing?.gap_from_sequence ?? null
    const existingGapTo = existing?.gap_to_sequence ?? null
    const hasExistingGap = existingGapFrom !== null && existingGapTo !== null

    // 若存在未恢复的前置缺口（gap_from_sequence < sequence），严禁越过缺口推进 last_sequence，
    // 防止局部补拉或乱序报文抬高水位后把未恢复的前段缺口误判为重复消息。
    const blockedByEarlierGap =
      input.sequence !== undefined
      && hasExistingGap
      && input.sequence > existingGapFrom

    if (input.sequence !== undefined && !blockedByEarlierGap) {
      let currentGapFrom = existingGapFrom
      let currentGapTo = existingGapTo
      if (nextSequence === null || input.sequence > nextSequence) {
        nextSequence = input.sequence
        nextToken = input.cursorToken ?? `seq:${input.sequence}`
      }
      if (hasExistingGap && input.sequence === existingGapFrom) {
        if (existingGapFrom < existingGapTo) {
          currentGapFrom = existingGapFrom + 1
          currentGapTo = existingGapTo
        } else {
          currentGapFrom = null
          currentGapTo = null
        }
        gapUpdate = { gapFromSequence: currentGapFrom, gapToSequence: currentGapTo }
      }
      if (nextSequence !== null) {
        const contiguous = this.#advanceContiguousSequencesFrom({
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          portKey: input.portKey,
          sourceSystem: input.sourceSystem,
          startSequence: nextSequence,
          gapFrom: currentGapFrom,
          gapTo: currentGapTo,
        })
        if (contiguous.lastSequence > nextSequence) {
          nextSequence = contiguous.lastSequence
          nextToken = `seq:${contiguous.lastSequence}`
        }
        if (contiguous.gapFrom !== existingGapFrom || contiguous.gapTo !== existingGapTo) {
          gapUpdate = { gapFromSequence: contiguous.gapFrom, gapToSequence: contiguous.gapTo }
        }
      }
    } else if (input.cursorToken !== undefined && nextToken === null && !blockedByEarlierGap) {
      nextToken = input.cursorToken
    }
    return this.#upsertCursorRow({
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      portKey: input.portKey,
      sourceSystem: input.sourceSystem,
      subscriptionStatus: input.subscriptionStatus ?? existing?.subscription_status ?? 'active',
      cursorToken: nextToken,
      lastSequence: nextSequence,
      lastEventAt: input.occurredAt ?? nowIso,
      ...(input.heartbeatAt === undefined ? {} : { lastHeartbeatAt: input.heartbeatAt }),
      ...(gapUpdate === undefined ? {} : gapUpdate),
      updatedAt: nowIso,
    })
  }

  getCursor(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
  }): InboundFeedCursorView | undefined {
    const portKey = assertInboundPipelinePortKey(input.portKey)
    const row = this.#readCursorRow(input.workspaceId, input.epoch, portKey, input.sourceSystem)
    return row === undefined ? undefined : this.#mapCursorRowToView(row)
  }

  recordHeartbeat(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly heartbeatAt?: string | undefined
    readonly heartbeatIntervalMs?: number | undefined
    readonly subscriptionStatus?: InboundSubscriptionStatus | undefined
  }): InboundFeedCursorView {
    const portKey = assertInboundPipelinePortKey(input.portKey)
    const nowIso = this.#now().toISOString()
    const heartbeatAt = input.heartbeatAt ?? nowIso
    if (input.heartbeatIntervalMs !== undefined && input.heartbeatIntervalMs > 0) {
      this.#heartbeatIntervalsBySource.set(
        this.#heartbeatKey(input.workspaceId, input.epoch, portKey, input.sourceSystem),
        input.heartbeatIntervalMs,
      )
    }
    const row = this.#upsertCursorRow({
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      portKey,
      sourceSystem: input.sourceSystem,
      subscriptionStatus: input.subscriptionStatus ?? 'active',
      lastHeartbeatAt: heartbeatAt,
      updatedAt: nowIso,
    })
    const view = this.#mapCursorRowToView(row, nowIso)
    if (view.syncStatus === 'interrupted') {
      this.#emitTelemetry({
        event: 'inbound.heartbeat.interrupted',
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        lastHeartbeatAt: view.lastHeartbeatAt,
        timestamp: nowIso,
      })
    }
    return view
  }

  async handshakeSource(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly cursorToken?: string | undefined
  }): Promise<InboundFeedCursorView> {
    const portKey = assertInboundPipelinePortKey(input.portKey)
    const nowIso = this.#now().toISOString()
    const existing = this.#readCursorRow(input.workspaceId, input.epoch, portKey, input.sourceSystem)
    const port = this.#resolvePortOrUndefined(portKey)

    if (port === undefined || portKey === 'patient-channel') {
      const row = this.#upsertCursorRow({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        subscriptionStatus: port === undefined ? 'suspended' : 'active',
        ...(port === undefined ? { lastErrorSummary: '未注册对应入站端口提供方' } : { lastHeartbeatAt: nowIso }),
        updatedAt: nowIso,
      })
      return this.#mapCursorRowToView(row, nowIso)
    }

    const handshakeResult = await (port as {
      handshake(arg: {
        readonly sourceSystem: string
        readonly workspaceId: string
        readonly epoch: string
        readonly cursorToken?: string | undefined
      }): Promise<
        | {
            readonly status: 'ready'
            readonly subscriptionStatus: InboundSubscriptionStatus
            readonly heartbeatIntervalMs: number
            readonly cursorToken?: string | undefined
            readonly latestSequence?: number | undefined
            readonly handshookAt: string
          }
        | { readonly status: 'unconnected' | 'unknown'; readonly reason: string }
      >
    }).handshake({
      sourceSystem: input.sourceSystem,
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      ...(input.cursorToken === undefined
        ? (existing?.cursor_token === null || existing?.cursor_token === undefined ? {} : { cursorToken: existing.cursor_token })
        : { cursorToken: input.cursorToken }),
    })

    if (handshakeResult.status !== 'ready') {
      const row = this.#upsertCursorRow({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        subscriptionStatus: 'suspended',
        lastErrorSummary: sanitizeFailureSummary(handshakeResult.reason, '入站握手失败'),
        updatedAt: nowIso,
      })
      const view = this.#mapCursorRowToView(row, nowIso)
      this.#emitTelemetry({
        event: 'inbound.handshake',
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        subscriptionStatus: view.subscriptionStatus,
        syncStatus: view.syncStatus,
        timestamp: nowIso,
      })
      return view
    }

    this.#heartbeatIntervalsBySource.set(
      this.#heartbeatKey(input.workspaceId, input.epoch, portKey, input.sourceSystem),
      handshakeResult.heartbeatIntervalMs,
    )

    const row = this.#upsertCursorRow({
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      portKey,
      sourceSystem: input.sourceSystem,
      subscriptionStatus: handshakeResult.subscriptionStatus,
      cursorToken: handshakeResult.cursorToken ?? existing?.cursor_token ?? null,
      lastHeartbeatAt: handshakeResult.subscriptionStatus === 'active'
        ? handshakeResult.handshookAt
        : (existing?.last_heartbeat_at ?? null),
      lastErrorSummary: handshakeResult.subscriptionStatus === 'active' ? null : (existing?.last_error_summary ?? null),
      updatedAt: nowIso,
    })
    const view = this.#mapCursorRowToView(row, nowIso)
    this.#emitTelemetry({
      event: 'inbound.handshake',
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      portKey,
      sourceSystem: input.sourceSystem,
      subscriptionStatus: view.subscriptionStatus,
      syncStatus: view.syncStatus,
      timestamp: nowIso,
    })
    if (view.syncStatus === 'interrupted') {
      this.#emitTelemetry({
        event: 'inbound.heartbeat.interrupted',
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        lastHeartbeatAt: view.lastHeartbeatAt,
        timestamp: nowIso,
      })
    }
    return view
  }

  listSources(
    scope: InboundWorkspaceScope,
    filter?: InboundSourcesListInput,
  ): InboundSourcesListResponse {
    const parsedFilter = inboundSourcesListInputSchema.parse(filter ?? {})
    const nowIso = this.#now().toISOString()
    const conditions: string[] = ['c.workspace_id = ?', 'c.epoch = ?']
    const params: unknown[] = [scope.workspaceId, scope.epoch]
    if (parsedFilter.portKey !== undefined) {
      conditions.push('c.port_key = ?')
      params.push(parsedFilter.portKey)
    }
    if (parsedFilter.sourceSystem !== undefined) {
      conditions.push('c.source_system = ?')
      params.push(parsedFilter.sourceSystem)
    }
    const rows = z.array(cursorWithPendingCountRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT c.workspace_id, c.epoch, c.port_key, c.source_system, c.subscription_status,
               c.cursor_token, c.last_sequence, c.last_event_at, c.last_heartbeat_at,
               c.gap_from_sequence, c.gap_to_sequence, c.backfill_status, c.backfill_started_at,
               c.last_error_summary, c.updated_at,
               COUNT(d.dead_letter_id) AS pending_dead_letter_count
        FROM inbound_feed_cursor AS c
        LEFT JOIN inbound_dead_letter AS d
          ON d.workspace_id = c.workspace_id
         AND d.epoch = c.epoch
         AND d.port_key = c.port_key
         AND d.source_system = c.source_system
         AND d.status IN ('open', 'retrying')
        WHERE ${conditions.join(' AND ')}
        GROUP BY c.workspace_id, c.epoch, c.port_key, c.source_system
        ORDER BY c.port_key ASC, c.source_system ASC
        LIMIT ?
      `).all(...params, MAX_INBOUND_SOURCES_LIST_LIMIT),
    )

    const items = rows.map(row => this.#mapCursorRowToView(row, nowIso, row.pending_dead_letter_count))
    const portSyncStatuses: Partial<Record<InboundPipelinePortKey, InboundStatusSyncStatus>> = {}
    for (const item of items) {
      const current = portSyncStatuses[item.portKey]
      if (item.syncStatus === 'interrupted') {
        portSyncStatuses[item.portKey] = 'interrupted'
      } else if (current === undefined) {
        portSyncStatuses[item.portKey] = 'ok'
      }
    }

    return inboundSourcesListResponseSchema.parse({
      items,
      portSyncStatuses,
    })
  }

  getPortSyncStatuses(
    scope: { readonly workspaceId: string; readonly epoch: string },
  ): Partial<Record<CapabilityPortKey, CapabilitySyncStatus>> {
    const nowIso = this.#now().toISOString()
    const rows = z.array(cursorRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT workspace_id, epoch, port_key, source_system, subscription_status,
               cursor_token, last_sequence, last_event_at, last_heartbeat_at,
               gap_from_sequence, gap_to_sequence, backfill_status, backfill_started_at,
               last_error_summary, updated_at
        FROM inbound_feed_cursor
        WHERE workspace_id = ? AND epoch = ?
        ORDER BY port_key ASC, source_system ASC
        LIMIT ?
      `).all(scope.workspaceId, scope.epoch, MAX_INBOUND_SOURCES_LIST_LIMIT),
    )

    const statuses: Partial<Record<CapabilityPortKey, CapabilitySyncStatus>> = {}
    for (const row of rows) {
      const syncStatus = this.#computeCursorSyncStatus(row, nowIso)
      if (syncStatus === 'interrupted') {
        statuses[row.port_key] = 'interrupted'
      } else if (statuses[row.port_key] === undefined) {
        statuses[row.port_key] = 'ok'
      }
    }
    return statuses
  }

  async checkHeartbeatsAndBackfill(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId?: string | undefined
    readonly portKey?: InboundPipelinePortKey | undefined
    readonly sourceSystem?: string | undefined
    readonly maxConcurrency?: number | undefined
    readonly shouldStop?: (() => boolean) | undefined
  }): Promise<readonly {
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly syncStatus: InboundStatusSyncStatus
    readonly backfillTriggered: boolean
    readonly backfillOutcome?: 'completed' | 'failed' | undefined
  }[]> {
    const listed = this.listSources(
      { workspaceId: input.workspaceId, epoch: input.epoch },
      {
        ...(input.portKey === undefined ? {} : { portKey: input.portKey }),
        ...(input.sourceSystem === undefined ? {} : { sourceSystem: input.sourceSystem }),
      },
    )

    type HeartbeatCheckEntry = {
      readonly portKey: InboundPipelinePortKey
      readonly sourceSystem: string
      readonly syncStatus: InboundStatusSyncStatus
      readonly backfillTriggered: boolean
      readonly backfillOutcome?: 'completed' | 'failed' | undefined
    }

    const results: Array<HeartbeatCheckEntry | undefined> = Array.from({ length: listed.items.length })
    const candidates: Array<{ readonly index: number; readonly source: InboundFeedCursorView }> = []

    for (let idx = 0; idx < listed.items.length; idx += 1) {
      const source = listed.items[idx]!
      const isInterrupted = source.syncStatus === 'interrupted'
      const hasOpenGap = source.gapFromSequence !== null && source.gapToSequence !== null
      if (!isInterrupted && !hasOpenGap) {
        results[idx] = {
          portKey: source.portKey,
          sourceSystem: source.sourceSystem,
          syncStatus: 'ok',
          backfillTriggered: false,
        }
        continue
      }
      candidates.push({ index: idx, source })
    }

    if (candidates.length === 0) {
      return results.filter((entry): entry is HeartbeatCheckEntry => entry !== undefined)
    }

    // 限制全局同时在途补拉源数，并严格执行同源单飞（#inFlightBackfills），避免静默断流或并发巡检堆积补拉。
    const concurrencyLimit = Math.max(1, input.maxConcurrency ?? this.#maxConcurrentBackfills)
    const concurrency = Math.min(concurrencyLimit, candidates.length)
    let nextCandidateIdx = 0

    const runWorker = async (): Promise<void> => {
      while (nextCandidateIdx < candidates.length) {
        if (input.shouldStop?.() === true) return
        const current = candidates[nextCandidateIdx]!
        nextCandidateIdx += 1
        const { index, source } = current

        const lockKey = this.#backfillLockKey(
          input.workspaceId,
          input.epoch,
          source.portKey,
          source.sourceSystem,
        )
        if (this.#inFlightBackfills.has(lockKey) || this.#inFlightBackfills.size >= concurrencyLimit) {
          results[index] = {
            portKey: source.portKey,
            sourceSystem: source.sourceSystem,
            syncStatus: source.syncStatus,
            backfillTriggered: false,
          }
          continue
        }

        // 在任何 await 前同步占位，确保同一数据源绝不并发触发两路补拉。
        this.#inFlightBackfills.add(lockKey)
        try {
          if (source.syncStatus === 'interrupted') {
            const nowIso = this.#now().toISOString()
            this.#emitTelemetry({
              event: 'inbound.heartbeat.interrupted',
              workspaceId: input.workspaceId,
              epoch: input.epoch,
              portKey: source.portKey,
              sourceSystem: source.sourceSystem,
              lastHeartbeatAt: source.lastHeartbeatAt,
              timestamp: nowIso,
            })
          }

          const backfillResult = await this.#runBackfillInternal({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            scenarioRunId: this.#resolveScenarioRunId(input.workspaceId, input.epoch, input.scenarioRunId),
            portKey: source.portKey,
            sourceSystem: source.sourceSystem,
            ...(source.gapFromSequence !== null && source.gapToSequence !== null
              ? { fromSequence: source.gapFromSequence, toSequence: source.gapToSequence }
              : {}),
            lockAlreadyHeld: true,
          })

          results[index] = {
            portKey: source.portKey,
            sourceSystem: source.sourceSystem,
            syncStatus: backfillResult.cursor.syncStatus,
            backfillTriggered: true,
            backfillOutcome: backfillResult.outcome,
          }
        } finally {
          this.#inFlightBackfills.delete(lockKey)
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => runWorker()))
    return results.filter((entry): entry is HeartbeatCheckEntry => entry !== undefined)
  }

  async checkAllActiveHeartbeatsAndBackfill(options: {
    readonly maxConcurrency?: number | undefined
    readonly shouldStop?: (() => boolean) | undefined
  } = {}): Promise<readonly {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly syncStatus: InboundStatusSyncStatus
    readonly backfillTriggered: boolean
    readonly backfillOutcome?: 'completed' | 'failed' | undefined
  }[]> {
    if (options.shouldStop?.() === true) return []
    const activeScopes = z.array(z.object({
      workspace_id: z.string(),
      epoch: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT DISTINCT c.workspace_id, c.epoch
        FROM inbound_feed_cursor AS c
        INNER JOIN workspace_epoch AS e
          ON e.workspace_id = c.workspace_id
         AND e.epoch = c.epoch
        WHERE e.state = 'active'
        ORDER BY c.workspace_id ASC, c.epoch ASC
      `).all(),
    )

    const aggregated: Array<{
      readonly workspaceId: string
      readonly epoch: string
      readonly portKey: InboundPipelinePortKey
      readonly sourceSystem: string
      readonly syncStatus: InboundStatusSyncStatus
      readonly backfillTriggered: boolean
      readonly backfillOutcome?: 'completed' | 'failed' | undefined
    }> = []

    for (const scope of activeScopes) {
      if (options.shouldStop?.() === true) break
      const checked = await this.checkHeartbeatsAndBackfill({
        workspaceId: scope.workspace_id,
        epoch: scope.epoch,
        ...(options.maxConcurrency === undefined ? {} : { maxConcurrency: options.maxConcurrency }),
        ...(options.shouldStop === undefined ? {} : { shouldStop: options.shouldStop }),
      })
      for (const item of checked) {
        aggregated.push({
          workspaceId: scope.workspace_id,
          epoch: scope.epoch,
          ...item,
        })
      }
    }

    return aggregated
  }

  #resolvePortOrUndefined<K extends InboundPipelinePortKey>(portKey: K) {
    if (this.#ports === undefined) return undefined
    return this.#ports.tryResolve(CAPABILITY_PORT_TOKENS[portKey])
  }

  async #pullFromPort(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly cursorToken?: string | undefined
    readonly afterSequence?: number | undefined
    readonly fromSequence?: number | undefined
    readonly toSequence?: number | undefined
    readonly limit?: number | undefined
  }): Promise<InboundFeedPullResult<unknown>> {
    const port = this.#resolvePortOrUndefined(input.portKey)
    if (port === undefined) {
      return {
        status: 'unconnected',
        provider: 'unconnected',
        reason: `入站端口 "${input.portKey}" 未注册提供方`,
      }
    }
    const pullArg = {
      sourceSystem: input.sourceSystem,
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      ...(input.cursorToken === undefined ? {} : { cursorToken: input.cursorToken }),
      ...(input.afterSequence === undefined ? {} : { afterSequence: input.afterSequence }),
      ...(input.fromSequence === undefined ? {} : { fromSequence: input.fromSequence }),
      ...(input.toSequence === undefined ? {} : { toSequence: input.toSequence }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    }
    if (isDataFeedPortKey(input.portKey)) {
      return (port as InboundDataFeedPort<InboundDataFeedPortKey, unknown>).pullEvents(pullArg)
    }
    if (input.portKey === 'critical-alert-status' || input.portKey === 'external-clinical-write') {
      return (port as {
        pollStatusUpdates(arg: typeof pullArg): Promise<
          InboundFeedPullResult<CriticalAlertStatusEnvelope | ExternalClinicalWriteStatusEnvelope>
        >
      }).pollStatusUpdates(pullArg)
    }
    return {
      status: 'unconnected',
      provider: 'unconnected',
      reason: `端口 "${input.portKey}" 不支持拉取补拉，仅支持入站回调`,
    }
  }

  async #fetchAuthoritativeFromPort(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly sourceId: string
  }): Promise<InboundAuthoritativeFetchResult<unknown>> {
    if (!isDataFeedPortKey(input.portKey)) {
      return {
        status: 'unconnected',
        provider: 'unconnected',
        reason: `端口 "${input.portKey}" 不支持按编号权威回查`,
      }
    }
    const port = this.#resolvePortOrUndefined(input.portKey)
    if (port === undefined) {
      return {
        status: 'unconnected',
        provider: 'unconnected',
        reason: `入站端口 "${input.portKey}" 未注册提供方`,
      }
    }
    return (port as InboundDataFeedPort<InboundDataFeedPortKey, unknown>).fetchById({
      sourceSystem: input.sourceSystem,
      sourceId: input.sourceId,
      workspaceId: input.workspaceId,
      epoch: input.epoch,
    })
  }

  async pollSource(input: PollSourceInput): Promise<PollSourceResult> {
    const portKey = assertInboundPipelinePortKey(input.portKey)
    const scenarioRunId = this.#resolveScenarioRunId(input.workspaceId, input.epoch, input.scenarioRunId)
    const existingCursor = this.#readCursorRow(input.workspaceId, input.epoch, portKey, input.sourceSystem)
    const pullResult = await this.#pullFromPort({
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      portKey,
      sourceSystem: input.sourceSystem,
      ...(existingCursor?.last_sequence === null || existingCursor?.last_sequence === undefined
        ? {}
        : { afterSequence: existingCursor.last_sequence }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    })

    if (pullResult.status !== 'ready') {
      const nowIso = this.#now().toISOString()
      const errorSummary = sanitizeFailureSummary(pullResult.reason, '拉取入站消息失败')
      const cursorRow = this.#upsertCursorRow({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        lastErrorSummary: errorSummary,
        updatedAt: nowIso,
      })
      return {
        portKey,
        sourceSystem: input.sourceSystem,
        status: pullResult.status,
        processedCount: 0,
        deadLetteredCount: 0,
        duplicateOrStaleCount: 0,
        gapDetected: false,
        backfillTriggered: false,
        cursor: this.#mapCursorRowToView(cursorRow, nowIso),
        errorSummary,
      }
    }

    let processedCount = 0
    let deadLetteredCount = 0
    let duplicateOrStaleCount = 0
    let gapDetected = false
    let backfillTriggered = false
    let backfillOutcome: 'completed' | 'failed' | undefined
    let errorSummary: string | undefined

    for (const rawEvent of pullResult.events) {
      const rawJson = JSON.stringify(rawEvent)
      const meta = extractRawEnvelopeMetadata(rawEvent)
      const currentCursor = this.#readCursorRow(input.workspaceId, input.epoch, portKey, input.sourceSystem)
      let backfillAttemptedForEvent = false

      if (meta.sourceSequence !== undefined) {
        const gapCheck = detectInboundSequenceGap(currentCursor?.last_sequence ?? null, meta.sourceSequence)
        // 不在此按 sequence <= lastSequence 提前跳过：交由 ingestRawMessage 先核对已处理指纹，
        // 同序号／同消息标识但载荷变更的报文必须落入 idempotency-conflict 死信而非静默判重。
        if (gapCheck.kind === 'gap') {
          gapDetected = true
          const nowIso = this.#now().toISOString()
          const unionGapFrom = currentCursor?.gap_from_sequence !== null && currentCursor?.gap_from_sequence !== undefined
            ? Math.min(currentCursor.gap_from_sequence, gapCheck.gapFromSequence)
            : gapCheck.gapFromSequence
          const unionGapTo = currentCursor?.gap_to_sequence !== null && currentCursor?.gap_to_sequence !== undefined
            ? Math.max(currentCursor.gap_to_sequence, gapCheck.gapToSequence)
            : gapCheck.gapToSequence
          this.#upsertCursorRow({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            gapFromSequence: unionGapFrom,
            gapToSequence: unionGapTo,
            updatedAt: nowIso,
          })
          this.#emitTelemetry({
            event: 'inbound.gap-detected',
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            gapFromSequence: gapCheck.gapFromSequence,
            gapToSequence: gapCheck.gapToSequence,
            timestamp: nowIso,
          })

          if (input.autoBackfillGaps !== false) {
            backfillTriggered = true
            backfillAttemptedForEvent = true
            const bf = await this.#runBackfillInternal({
              workspaceId: input.workspaceId,
              epoch: input.epoch,
              scenarioRunId,
              portKey,
              sourceSystem: input.sourceSystem,
              fromSequence: gapCheck.gapFromSequence,
              toSequence: gapCheck.gapToSequence,
            })
            backfillOutcome = bf.outcome
            processedCount += bf.processedCount
            deadLetteredCount += bf.deadLetteredCount
            duplicateOrStaleCount += bf.duplicateOrStaleCount
            if (bf.outcome === 'failed') {
              errorSummary = bf.errorSummary
              // Do not advance past the unrecovered gap; stop this batch so the gap stays visible & retryable.
              break
            }
          }
        }
      }

      const result = await this.ingestRawMessage({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        scenarioRunId,
        portKey,
        sourceSystem: input.sourceSystem,
        rawPayload: rawJson,
        sourceMessageId: meta.sourceMessageId,
        sourceSequence: meta.sourceSequence,
        occurredAt: meta.occurredAt,
        autoBackfillGaps: backfillAttemptedForEvent ? false : input.autoBackfillGaps,
        advanceCursorOnFailure: true,
      })
      if (result.outcome === 'accepted') {
        processedCount += 1
      } else if (result.outcome === 'dead-lettered') {
        deadLetteredCount += 1
      } else if (result.outcome === 'duplicate' || result.outcome === 'ignored-stale') {
        duplicateOrStaleCount += 1
      }
    }

    const finalCursor = this.#readCursorRow(input.workspaceId, input.epoch, portKey, input.sourceSystem)
    return {
      portKey,
      sourceSystem: input.sourceSystem,
      status: 'ready',
      processedCount,
      deadLetteredCount,
      duplicateOrStaleCount,
      gapDetected,
      backfillTriggered,
      ...(backfillOutcome === undefined ? {} : { backfillOutcome }),
      cursor: finalCursor === undefined ? undefined : this.#mapCursorRowToView(finalCursor),
      ...(errorSummary === undefined ? {} : { errorSummary }),
    }
  }

  async ingestRawMessage(input: IngestRawMessageInput): Promise<IngestMessageResult> {
    const portKey = assertInboundPipelinePortKey(input.portKey)
    const scenarioRunId = this.#resolveScenarioRunId(input.workspaceId, input.epoch, input.scenarioRunId)
    const { bytes, sha256 } = computePayloadSha256(input.rawPayload)
    const rawText = typeof input.rawPayload === 'string'
      ? input.rawPayload
      : Buffer.from(bytes).toString('utf8')

    const quarantine = async (
      failureKind: InboundDeadLetterFailureKind,
      failureSummary: string,
      sequenceOverride?: number,
      messageIdOverride?: string,
      options?: {
        readonly canonicalPayloadSha256?: string | undefined
        readonly eventKind?: 'data-event' | 'status-event' | undefined
        readonly recordAsAccounted?: boolean | undefined
      },
    ): Promise<IngestMessageResult> => {
      const effectiveSeq = sequenceOverride ?? input.sourceSequence
      const effectiveMsgId = messageIdOverride ?? input.sourceMessageId
      const enqueued = await this.enqueueDeadLetter({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        sourceMessageId: effectiveMsgId,
        sourceSequence: effectiveSeq,
        failureKind,
        failureSummary,
        rawPayload: bytes,
      })
      if (input.advanceCursorOnFailure === true && effectiveSeq !== undefined) {
        if (options?.recordAsAccounted !== false) {
          this.#recordProcessedMessage({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            sourceMessageId: effectiveMsgId,
            sourceSequence: effectiveSeq,
            eventKind: options?.eventKind ?? 'data-event',
            outcome: 'dead-lettered',
            payloadSha256: sha256,
            canonicalPayloadSha256: options?.canonicalPayloadSha256 ?? sha256,
            overwriteExisting: false,
          })
        }
        this.#advanceCursorAfterSequence({
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          portKey,
          sourceSystem: input.sourceSystem,
          sequence: effectiveSeq,
          occurredAt: input.occurredAt,
        })
      }
      return {
        outcome: 'dead-lettered',
        payloadSha256: sha256,
        deadLetter: enqueued.record,
      }
    }

    // 1. patient-channel inbound callback ALWAYS requires signature verification before parsing/handling (fail-closed).
    let decoded: unknown
    if (portKey === 'patient-channel') {
      if (input.signatureInput === undefined) {
        return quarantine('signature-invalid', '患者通道入站回调缺少验签输入，拒绝未验签入账')
      }
      const patientChannelPort = this.#resolvePortOrUndefined('patient-channel')
      if (patientChannelPort === undefined) {
        return quarantine('signature-invalid', '患者通道端口未注册，无法完成入站回调验签')
      }
      const verification = await patientChannelPort.verifyInboundCallbackSignature({
        sourceSystem: input.sourceSystem,
        rawBody: rawText,
        ...input.signatureInput,
      })
      const parsedCallback = patientChannelPort.parseVerifiedCallback({
        sourceSystem: input.sourceSystem,
        rawBody: rawText,
        verification,
      })
      if (parsedCallback.status === 'rejected') {
        return quarantine(
          parsedCallback.failureKind,
          sanitizeFailureSummary(parsedCallback.reason, `患者通道回调校验失败（${parsedCallback.failureKind}）`),
        )
      }
      decoded = parsedCallback.payload
    } else {
      try {
        decoded = JSON.parse(rawText) as unknown
      } catch {
        return quarantine('parse-error', '入站原始报文不是合法 JSON')
      }
    }

    const rawMeta = extractRawEnvelopeMetadata(decoded)
    const effectiveSequence = input.sourceSequence ?? rawMeta.sourceSequence
    const effectiveMessageId = input.sourceMessageId ?? rawMeta.sourceMessageId

    const parsedResult = parseInboundObjectForPort(portKey, decoded, {
      sourceSystem: input.sourceSystem,
      payloadSha256: sha256,
      sourceMessageId: effectiveMessageId,
      sourceSequence: effectiveSequence,
      occurredAt: input.occurredAt ?? rawMeta.occurredAt,
    })

    if (!parsedResult.ok) {
      return quarantine(
        parsedResult.failureKind,
        parsedResult.failureSummary,
        effectiveSequence,
        effectiveMessageId,
      )
    }

    const parsed = parsedResult.parsed
    const nowIso = this.#now().toISOString()
    const semanticPayloadSha256 = computeSemanticPayloadFingerprint(parsed, sha256)

    // 2. Control envelopes (handshake / heartbeat): always record heartbeat interval;
    //    must run sequence gap detection BEFORE advancing last_sequence so missed events are never skipped!
    if (parsed.kind === 'handshake' || parsed.kind === 'heartbeat') {
      this.#heartbeatIntervalsBySource.set(
        this.#heartbeatKey(input.workspaceId, input.epoch, portKey, input.sourceSystem),
        parsed.heartbeatIntervalMs,
      )
    }

    // 2b. 非控制消息在 sequence <= lastSequence 判重短路前，先按持久化消息标识／序号核对载荷 SHA-256 指纹：
    //     指纹一致方可视为幂等重复；指纹不一致必须路由至 idempotency-conflict 死信，绝不静默丢弃。
    let verifiedProcessedDuplicate = false
    if (parsed.kind === 'data-event' || parsed.kind === 'status-event') {
      const matchedProcessed = this.#findProcessedMessages({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        sourceMessageId: parsed.messageId,
        sourceSequence: parsed.sequence,
      }).filter(row => row.event_kind !== 'control')

      if (matchedProcessed.length > 0) {
        const hasPayloadConflict = matchedProcessed.some(
          row => row.payload_sha256 !== sha256 && row.canonical_payload_sha256 !== semanticPayloadSha256,
        )
        if (hasPayloadConflict) {
          return quarantine(
            'idempotency-conflict',
            '入站消息命中已处理序号或消息标识但载荷指纹不一致，已隔离为幂等冲突死信',
            parsed.sequence,
            parsed.messageId,
            {
              canonicalPayloadSha256: semanticPayloadSha256,
              eventKind: parsed.kind,
              recordAsAccounted: false,
            },
          )
        }
        verifiedProcessedDuplicate = true
      }
    }

    // 3. Sequence duplicate / gap check on ALL non-backfill push messages (including handshake/heartbeat)
    //    when a cursor sequence already exists.
    let backfillSummary: IngestMessageResult['backfill']
    if (input.isBackfill !== true && parsed.sequence !== undefined) {
      const existingCursor = this.#readCursorRow(input.workspaceId, input.epoch, portKey, input.sourceSystem)
      if (existingCursor !== undefined && existingCursor.last_sequence !== null) {
        const gapCheck = detectInboundSequenceGap(existingCursor.last_sequence, parsed.sequence)
        if (gapCheck.kind === 'duplicate-or-stale') {
          if (parsed.kind === 'handshake' || parsed.kind === 'heartbeat') {
            // 重复或旧序号控制帧仅刷新活性与订阅状态，不回退 last_sequence 或破坏既有缺口。
            this.#upsertCursorRow({
              workspaceId: input.workspaceId,
              epoch: input.epoch,
              portKey,
              sourceSystem: input.sourceSystem,
              subscriptionStatus: parsed.kind === 'heartbeat' ? 'active' : parsed.subscriptionStatus,
              ...(parsed.kind === 'heartbeat' || parsed.subscriptionStatus === 'active'
                ? { lastHeartbeatAt: parsed.occurredAt }
                : {}),
              updatedAt: nowIso,
            })
            return { outcome: 'accepted', payloadSha256: sha256 }
          }
          return { outcome: 'duplicate', payloadSha256: sha256 }
        }
        if (gapCheck.kind === 'gap') {
          const isControlEnvelope = parsed.kind === 'handshake' || parsed.kind === 'heartbeat'
          const controlLiveness = isControlEnvelope
            ? {
                subscriptionStatus: parsed.kind === 'heartbeat' ? 'active' as const : parsed.subscriptionStatus,
                ...(parsed.kind === 'heartbeat' || parsed.subscriptionStatus === 'active'
                  ? { lastHeartbeatAt: parsed.occurredAt }
                  : {}),
              }
            : {}
          const unionGapFrom = existingCursor.gap_from_sequence !== null
            ? Math.min(existingCursor.gap_from_sequence, gapCheck.gapFromSequence)
            : gapCheck.gapFromSequence
          const unionGapTo = existingCursor.gap_to_sequence !== null
            ? Math.max(existingCursor.gap_to_sequence, gapCheck.gapToSequence)
            : gapCheck.gapToSequence

          // 无论是否开启自动补拉，所有事件（含业务数据、状态、心跳与握手）检测到序号缺口时都必须按并集登记缺口；
          // autoBackfillGaps 仅控制是否立即自动补拉，后续 #advanceCursorAfterSequence 会依此缺口阻止游标越过未恢复区间。
          this.#upsertCursorRow({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            ...controlLiveness,
            gapFromSequence: unionGapFrom,
            gapToSequence: unionGapTo,
            updatedAt: nowIso,
          })
          const gapChanged =
            existingCursor.gap_from_sequence !== unionGapFrom
            || existingCursor.gap_to_sequence !== unionGapTo
          if (gapChanged || input.autoBackfillGaps !== false) {
            this.#emitTelemetry({
              event: 'inbound.gap-detected',
              workspaceId: input.workspaceId,
              epoch: input.epoch,
              portKey,
              sourceSystem: input.sourceSystem,
              gapFromSequence: gapCheck.gapFromSequence,
              gapToSequence: gapCheck.gapToSequence,
              timestamp: nowIso,
            })
          }

          if (input.autoBackfillGaps !== false) {
            const bf = await this.#runBackfillInternal({
              workspaceId: input.workspaceId,
              epoch: input.epoch,
              scenarioRunId,
              portKey,
              sourceSystem: input.sourceSystem,
              fromSequence: gapCheck.gapFromSequence,
              toSequence: gapCheck.gapToSequence,
            })
            backfillSummary = {
              gapFromSequence: gapCheck.gapFromSequence,
              gapToSequence: gapCheck.gapToSequence,
              outcome: bf.outcome,
              processedCount: bf.processedCount,
              deadLetteredCount: bf.deadLetteredCount,
            }
            if (bf.outcome === 'failed') {
              return {
                outcome: 'gap-backfill-failed',
                payloadSha256: sha256,
                backfill: backfillSummary,
              }
            }
          } else if (isControlEnvelope) {
            return { outcome: 'accepted', payloadSha256: sha256 }
          }
        }
      }
    }

    if (verifiedProcessedDuplicate && (parsed.kind === 'data-event' || parsed.kind === 'status-event')) {
      if (parsed.sequence !== undefined) {
        this.#recordProcessedMessage({
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          portKey,
          sourceSystem: input.sourceSystem,
          sourceMessageId: parsed.messageId,
          sourceSequence: parsed.sequence,
          eventKind: parsed.kind,
          outcome: 'duplicate',
          payloadSha256: sha256,
          canonicalPayloadSha256: semanticPayloadSha256,
          processedAt: nowIso,
        })
        this.#advanceCursorAfterSequence({
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          portKey,
          sourceSystem: input.sourceSystem,
          sequence: parsed.sequence,
          cursorToken: parsed.cursorToken,
          occurredAt: parsed.occurredAt,
        })
      }
      return {
        outcome: 'duplicate',
        payloadSha256: sha256,
        ...(backfillSummary === undefined ? {} : { backfill: backfillSummary }),
      }
    }

    if (parsed.kind === 'handshake') {
      this.#recordProcessedMessage({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        sourceMessageId: parsed.messageId,
        sourceSequence: parsed.sequence,
        eventKind: 'control',
        outcome: 'accepted',
        payloadSha256: sha256,
        canonicalPayloadSha256: semanticPayloadSha256,
        processedAt: nowIso,
      })
      this.#advanceCursorAfterSequence({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        sequence: parsed.sequence,
        cursorToken: parsed.cursorToken,
        occurredAt: parsed.occurredAt,
        heartbeatAt: parsed.subscriptionStatus === 'active' ? parsed.occurredAt : undefined,
        subscriptionStatus: parsed.subscriptionStatus,
      })
      return {
        outcome: 'accepted',
        payloadSha256: sha256,
        ...(backfillSummary === undefined ? {} : { backfill: backfillSummary }),
      }
    }

    if (parsed.kind === 'heartbeat') {
      this.#recordProcessedMessage({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        sourceMessageId: parsed.messageId,
        sourceSequence: parsed.sequence,
        eventKind: 'control',
        outcome: 'accepted',
        payloadSha256: sha256,
        canonicalPayloadSha256: semanticPayloadSha256,
        processedAt: nowIso,
      })
      this.#advanceCursorAfterSequence({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        sequence: parsed.sequence,
        cursorToken: parsed.cursorToken,
        occurredAt: parsed.occurredAt,
        heartbeatAt: parsed.occurredAt,
        subscriptionStatus: 'active',
      })
      return {
        outcome: 'accepted',
        payloadSha256: sha256,
        ...(backfillSummary === undefined ? {} : { backfill: backfillSummary }),
      }
    }

    // 4 & 5. Status stream monotonic stateSequence guard + handler execution + watermark commit:
    //        for status-event, serialize per entity across concurrent ingest and dead-letter retry.
    if (parsed.kind === 'status-event') {
      const statusResult = await this.#withStatusEntityLock({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        entityId: parsed.entityId,
      }, async (): Promise<IngestMessageResult> => {
        const currentStateSeq = this.#readStatusEntityWatermark({
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          portKey,
          sourceSystem: input.sourceSystem,
          entityId: parsed.entityId,
        })
        const comparison = compareMonotonicStateSequence(currentStateSeq, parsed.stateSequence)
        if (comparison === 'duplicate' || comparison === 'regressed') {
          const outcome = comparison === 'duplicate' ? 'duplicate' : 'ignored-stale'
          this.#recordProcessedMessage({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            sourceMessageId: parsed.messageId,
            sourceSequence: parsed.sequence,
            eventKind: 'status-event',
            outcome,
            payloadSha256: sha256,
            canonicalPayloadSha256: semanticPayloadSha256,
            processedAt: nowIso,
          })
          this.#advanceCursorAfterSequence({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            sequence: parsed.sequence,
            cursorToken: parsed.cursorToken,
            occurredAt: parsed.occurredAt,
          })
          return {
            outcome,
            payloadSha256: sha256,
            ...(backfillSummary === undefined ? {} : { backfill: backfillSummary }),
          }
        }

        const execution = await this.#executeParsedEvent({
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          scenarioRunId,
          portKey,
          sourceSystem: input.sourceSystem,
          messageId: parsed.messageId,
          sequence: parsed.sequence,
          occurredAt: parsed.occurredAt,
          revision: undefined,
          diagnosticCategory: undefined,
          payload: parsed.payload,
          payloadSha256: sha256,
          rawBytes: bytes,
          isRetry: false,
          isBackfill: input.isBackfill === true,
        })

        if (execution.outcome === 'dead-letter') {
          const quarantined = await quarantine(
            execution.failureKind,
            execution.failureSummary,
            parsed.sequence,
            parsed.messageId,
            {
              canonicalPayloadSha256: semanticPayloadSha256,
              eventKind: 'status-event',
            },
          )
          return {
            ...quarantined,
            ...(backfillSummary === undefined ? {} : { backfill: backfillSummary }),
          }
        }

        if (execution.outcome === 'accepted') {
          this.#recordStatusEntityWatermark({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            entityId: parsed.entityId,
            stateSequence: parsed.stateSequence,
            updatedAt: nowIso,
          })
        }

        this.#recordProcessedMessage({
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          portKey,
          sourceSystem: input.sourceSystem,
          sourceMessageId: parsed.messageId,
          sourceSequence: parsed.sequence,
          eventKind: 'status-event',
          outcome: execution.outcome,
          payloadSha256: sha256,
          canonicalPayloadSha256: semanticPayloadSha256,
          processedAt: nowIso,
        })

        if (parsed.sequence !== undefined) {
          this.#advanceCursorAfterSequence({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            sequence: parsed.sequence,
            cursorToken: parsed.cursorToken,
            occurredAt: parsed.occurredAt,
          })
        }

        return {
          outcome: execution.outcome,
          payloadSha256: sha256,
          systemActorId: execution.systemActorId,
          systemRoleCode: execution.systemRoleCode,
          ...(backfillSummary === undefined ? {} : { backfill: backfillSummary }),
        }
      })
      return statusResult
    }

    // 5. Execute business handler for non-status data-event under the port/category-selected active system principal.
    const diagnosticCategory = parsed.diagnosticCategory
    const execution = await this.#executeParsedEvent({
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      scenarioRunId,
      portKey,
      sourceSystem: input.sourceSystem,
      messageId: parsed.messageId,
      sequence: parsed.sequence,
      occurredAt: parsed.occurredAt,
      revision: parsed.revision,
      diagnosticCategory,
      payload: parsed.payload,
      payloadSha256: sha256,
      rawBytes: bytes,
      isRetry: false,
      isBackfill: input.isBackfill === true,
    })

    if (execution.outcome === 'dead-letter') {
      const quarantined = await quarantine(
        execution.failureKind,
        execution.failureSummary,
        parsed.sequence,
        parsed.messageId,
        {
          canonicalPayloadSha256: semanticPayloadSha256,
          eventKind: 'data-event',
        },
      )
      return {
        ...quarantined,
        ...(backfillSummary === undefined ? {} : { backfill: backfillSummary }),
      }
    }

    this.#recordProcessedMessage({
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      portKey,
      sourceSystem: input.sourceSystem,
      sourceMessageId: parsed.messageId,
      sourceSequence: parsed.sequence,
      eventKind: 'data-event',
      outcome: execution.outcome,
      payloadSha256: sha256,
      canonicalPayloadSha256: semanticPayloadSha256,
      processedAt: nowIso,
    })

    // Advance cursor after successful / duplicate / ignored-stale processing when sequence is present.
    if (parsed.sequence !== undefined) {
      this.#advanceCursorAfterSequence({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        sequence: parsed.sequence,
        cursorToken: parsed.cursorToken,
        occurredAt: parsed.occurredAt,
      })
    }

    return {
      outcome: execution.outcome,
      payloadSha256: sha256,
      systemActorId: execution.systemActorId,
      systemRoleCode: execution.systemRoleCode,
      ...(backfillSummary === undefined ? {} : { backfill: backfillSummary }),
    }
  }

  async #executeParsedEvent(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly messageId?: string | undefined
    readonly sequence?: number | undefined
    readonly occurredAt?: string | undefined
    readonly revision?: InboundRevisionMetadata | undefined
    readonly diagnosticCategory?: DiagnosticReportCategory | undefined
    readonly payload: unknown
    readonly payloadSha256: string
    readonly rawBytes: Uint8Array
    readonly isRetry: boolean
    readonly isBackfill: boolean
    readonly deadLetterId?: string | undefined
  }): Promise<
    | {
        readonly outcome: 'accepted' | 'duplicate' | 'ignored-stale'
        readonly systemActorId: string
        readonly systemRoleCode: string
      }
    | {
        readonly outcome: 'dead-letter'
        readonly failureKind: InboundDeadLetterFailureKind
        readonly failureSummary: string
      }
  > {
    const principalSpec = resolveInboundSystemPrincipal({
      portKey: input.portKey,
      diagnosticCategory: input.diagnosticCategory,
    })

    let systemActor: ActorContext
    try {
      systemActor = this.#resolveSystemActorOrThrow({
        actorId: principalSpec.actorId,
        epoch: input.epoch,
        operation: principalSpec.commandOperation,
        resource: principalSpec.resource,
        scenarioRunId: input.scenarioRunId,
        workspaceId: input.workspaceId,
      })
    } catch (error) {
      const errorType = safeTelemetryErrorType(error)
      return {
        outcome: 'dead-letter',
        failureKind: 'handler-error',
        failureSummary: sanitizeFailureSummary(
          `系统主体 ${principalSpec.actorId} 解析或授权失败（${errorType}）`,
          `系统主体 ${principalSpec.actorId} 解析或授权失败`,
        ),
      }
    }

    // 对完整 (portKey, sourceSystem, messageId/payloadSha256) 元组计算定长 SHA-256 幂等键，
    // 彻底避免超长来源系统名或报文编号截断导致的误碰撞与不可恢复 idempotency-conflict。
    const identityDigest = createHash('sha256')
      .update(JSON.stringify([input.portKey, input.sourceSystem, input.messageId ?? input.payloadSha256]))
      .digest('hex')
    const defaultIdempotencyKey = `inbound:${identityDigest}`
    const executeAsSystem: InboundMessageHandlerContext['executeAsSystem'] = (options, work) => (
      this.#commands.execute({
        context: systemActor,
        dataSchema: options.dataSchema,
        expectedVersions: options.expectedVersions ?? {},
        idempotencyKey: options.idempotencyKey ?? defaultIdempotencyKey,
        input: options.input ?? {
          portKey: input.portKey,
          sourceSystem: input.sourceSystem,
          payloadSha256: input.payloadSha256,
        },
        operation: options.operation ?? principalSpec.commandOperation,
      }, work)
    )

    const handler = this.#handlersBySource.get(this.#sourceMapKey(input.portKey, input.sourceSystem))
      ?? this.#handlersByPort.get(input.portKey)

    try {
      let handlerResult: InboundMessageHandlerOutcome
      if (handler !== undefined) {
        handlerResult = await handler({
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          scenarioRunId: input.scenarioRunId,
          portKey: input.portKey,
          sourceSystem: input.sourceSystem,
          systemActor,
          messageId: input.messageId,
          sequence: input.sequence,
          occurredAt: input.occurredAt,
          revision: input.revision,
          payload: input.payload,
          payloadSha256: input.payloadSha256,
          isRetry: input.isRetry,
          isBackfill: input.isBackfill,
          deadLetterId: input.deadLetterId,
          executeAsSystem,
        })
      } else {
        // Default kernel execution verifies the system principal and enforces deterministic idempotency via CommandExecutor.
        const receiptKey = defaultIdempotencyKey
        const existingReceipt = this.#commands.replayIfExists({
          context: systemActor,
          dataSchema: defaultInboundReceiptDataSchema,
          expectedVersions: {},
          idempotencyKey: receiptKey,
          input: {
            portKey: input.portKey,
            sourceSystem: input.sourceSystem,
            payloadSha256: input.payloadSha256,
          },
          operation: principalSpec.commandOperation,
        })
        if (existingReceipt !== null) {
          handlerResult = { outcome: 'duplicate' }
        } else {
          executeAsSystem({
            dataSchema: defaultInboundReceiptDataSchema,
            idempotencyKey: receiptKey,
          }, () => ({
            data: {
              accepted: true,
              portKey: input.portKey,
              sourceSystem: input.sourceSystem,
              payloadSha256: input.payloadSha256,
            },
            effects: [{
              kind: 'created',
              reference: `InboundEvent/${input.portKey}/${input.payloadSha256.slice(0, 16)}`,
              versionId: '1',
            }],
          }))
          handlerResult = { outcome: 'accepted' }
        }
      }

      if (handlerResult.outcome === 'dead-letter') {
        return {
          outcome: 'dead-letter',
          failureKind: handlerResult.failureKind,
          failureSummary: sanitizeFailureSummary(
            handlerResult.failureSummary,
            `入站处理转入死信（${handlerResult.failureKind}）`,
          ),
        }
      }

      const messageIdFingerprint = input.messageId === undefined
        ? undefined
        : pseudonymizeTelemetryIdentifier(input.messageId, this.#telemetryPseudonymKey)
      this.#emitTelemetry({
        event: 'inbound.message.processed',
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey: input.portKey,
        sourceSystem: input.sourceSystem,
        ...(messageIdFingerprint === undefined ? {} : { messageIdFingerprint }),
        ...(input.sequence === undefined ? {} : { sourceSequence: input.sequence }),
        payloadSha256: input.payloadSha256,
        systemActorId: systemActor.actorId,
        systemRoleCode: systemActor.roleCode,
        outcome: handlerResult.outcome,
        timestamp: this.#now().toISOString(),
      })

      return {
        outcome: handlerResult.outcome,
        systemActorId: systemActor.actorId,
        systemRoleCode: systemActor.roleCode,
      }
    } catch (error) {
      if (error instanceof InboundMessageProcessingError) {
        return {
          outcome: 'dead-letter',
          failureKind: error.failureKind,
          failureSummary: error.safeSummary,
        }
      }
      if (error instanceof CommandConflictError) {
        return {
          outcome: 'dead-letter',
          failureKind: 'idempotency-conflict',
          failureSummary: '命中既有幂等键但报文内容不一致，已转入冲突死信',
        }
      }
      return {
        outcome: 'dead-letter',
        failureKind: 'handler-error',
        failureSummary: sanitizeFailureSummary(
          `处理器异常（${safeTelemetryErrorType(error)}）`,
          '入站业务处理器执行异常',
        ),
      }
    }
  }

  async enqueueDeadLetter(input: EnqueueDeadLetterInput): Promise<EnqueueDeadLetterResult> {
    const portKey = assertInboundPipelinePortKey(input.portKey)
    const { bytes, sha256 } = computePayloadSha256(input.rawPayload)
    const safeSummary = sanitizeFailureSummary(input.failureSummary, `入站消息处理失败（${input.failureKind}）`)
    const nowIso = this.#now().toISOString()
    const retainUntil = this.#computeRetainUntil(nowIso)

    const readActiveRow = (): DeadLetterRow | undefined => {
      const raw = this.#database.driver.prepare(`
        SELECT workspace_id, epoch, dead_letter_id, port_key, source_system,
               source_message_id, source_sequence, failure_kind, failure_summary,
               payload_sha256, payload_blob_ref, retain_until, status, attempt_count,
               first_failed_at, last_failed_at, resolved_at, resolved_by_actor_id, resolution_note
        FROM inbound_dead_letter
        WHERE workspace_id = ? AND epoch = ? AND port_key = ? AND source_system = ? AND payload_sha256 = ?
          AND status IN ('open', 'retrying')
      `).get(input.workspaceId, input.epoch, portKey, input.sourceSystem, sha256)
      return raw === undefined ? undefined : deadLetterRowSchema.parse(raw)
    }

    // Check active (open/retrying) row first using partial index inbound_dead_letter_active_dedup_idx.
    // 若原活跃死信在等待互斥或 blobStore.head/put 期间被并发解决／丢弃，循环将释放旧锁并分配全新 deadLetterId 与独立 blobKey。
    let resultRecord: InboundDeadLetterRecord | undefined
    let deduplicated = false
    const MAX_CONCURRENT_CLOSE_ATTEMPTS = 4

    for (let attempt = 0; attempt < MAX_CONCURRENT_CLOSE_ATTEMPTS; attempt += 1) {
      const freshDeadLetterId = uuidv7()
      const freshBlobKey = buildDeadLetterBlobKey(freshDeadLetterId, sha256)
      const activeSnapshot = readActiveRow()
      const lockKey = activeSnapshot === undefined
        ? freshBlobKey
        : (activeSnapshot.payload_blob_ref ?? buildDeadLetterBlobKey(activeSnapshot.dead_letter_id, sha256))

      const outcome = await this.#withBlobKeyLock(lockKey, async () => {
        const currentActiveBeforeWrite = readActiveRow()
        if (currentActiveBeforeWrite !== undefined) {
          const canonicalExistingKey = currentActiveBeforeWrite.payload_blob_ref
            ?? buildDeadLetterBlobKey(currentActiveBeforeWrite.dead_letter_id, sha256)
          if (canonicalExistingKey !== lockKey) {
            return { kind: 'retry' as const }
          }
        } else if (lockKey !== freshBlobKey) {
          return { kind: 'retry' as const }
        }

        const desiredBlobKey = currentActiveBeforeWrite === undefined
          ? freshBlobKey
          : (currentActiveBeforeWrite.payload_blob_ref ?? buildDeadLetterBlobKey(currentActiveBeforeWrite.dead_letter_id, sha256))

        // Ensure raw payload bytes physically exist in BlobStorePort (NEVER SQLite),
        // even if a prior sweep or crash removed the file before this renewal acquired the lock.
        let newlyWrittenBlobKey: string | undefined
        const needsPut = currentActiveBeforeWrite === undefined
          || currentActiveBeforeWrite.payload_blob_ref === null
          || (await this.#blobStore.head(desiredBlobKey)) === undefined

        if (needsPut) {
          await this.#blobStore.put(desiredBlobKey, bytes, {
            contentType: 'application/octet-stream',
            expectedSha256: sha256,
          })
          if (currentActiveBeforeWrite === undefined || currentActiveBeforeWrite.payload_blob_ref === null) {
            newlyWrittenBlobKey = desiredBlobKey
          }
        }

        try {
          const txResult = this.#database.driver.transaction(() => {
            const current = readActiveRow()
            if (current !== undefined) {
              const effectiveBlobRef = current.payload_blob_ref ?? desiredBlobKey
              this.#database.driver.prepare(`
                UPDATE inbound_dead_letter
                SET attempt_count = attempt_count + 1,
                    failure_kind = ?,
                    failure_summary = ?,
                    payload_blob_ref = ?,
                    retain_until = ?,
                    last_failed_at = CASE WHEN status = 'retrying' THEN last_failed_at ELSE ? END,
                    source_message_id = COALESCE(source_message_id, ?),
                    source_sequence = COALESCE(source_sequence, ?)
                WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
                  AND status IN ('open', 'retrying')
              `).run(
                input.failureKind,
                safeSummary,
                effectiveBlobRef,
                retainUntil,
                nowIso,
                input.sourceMessageId ?? null,
                input.sourceSequence ?? null,
                current.workspace_id,
                current.epoch,
                current.dead_letter_id,
              )
              const updated = deadLetterRowSchema.parse(
                this.#database.driver.prepare(`
                  SELECT workspace_id, epoch, dead_letter_id, port_key, source_system,
                         source_message_id, source_sequence, failure_kind, failure_summary,
                         payload_sha256, payload_blob_ref, retain_until, status, attempt_count,
                         first_failed_at, last_failed_at, resolved_at, resolved_by_actor_id, resolution_note
                  FROM inbound_dead_letter
                  WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
                `).get(current.workspace_id, current.epoch, current.dead_letter_id),
              )
              return {
                kind: 'done' as const,
                record: mapDeadLetterRowToRecord(updated),
                deduplicated: true,
                usedNewBlob: current.payload_blob_ref === null && effectiveBlobRef === newlyWrittenBlobKey,
              }
            }

            if (currentActiveBeforeWrite !== undefined) {
              // 原活跃死信在等待 blobStore.head/put 期间已被并发关闭：不可复用其已占用的终态主键或原文引用。
              return {
                kind: 'retry' as const,
                usedNewBlob: false,
              }
            }

            this.#database.driver.prepare(`
              INSERT INTO inbound_dead_letter (
                workspace_id, epoch, dead_letter_id, port_key, source_system,
                source_message_id, source_sequence, failure_kind, failure_summary,
                payload_sha256, payload_blob_ref, retain_until, status, attempt_count,
                first_failed_at, last_failed_at, resolved_at, resolved_by_actor_id, resolution_note
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, NULL, NULL, NULL)
            `).run(
              input.workspaceId,
              input.epoch,
              freshDeadLetterId,
              portKey,
              input.sourceSystem,
              input.sourceMessageId ?? null,
              input.sourceSequence ?? null,
              input.failureKind,
              safeSummary,
              sha256,
              freshBlobKey,
              retainUntil,
              nowIso,
              nowIso,
            )

            const inserted = deadLetterRowSchema.parse(
              this.#database.driver.prepare(`
                SELECT workspace_id, epoch, dead_letter_id, port_key, source_system,
                       source_message_id, source_sequence, failure_kind, failure_summary,
                       payload_sha256, payload_blob_ref, retain_until, status, attempt_count,
                       first_failed_at, last_failed_at, resolved_at, resolved_by_actor_id, resolution_note
                FROM inbound_dead_letter
                WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
              `).get(input.workspaceId, input.epoch, freshDeadLetterId),
            )
            return {
              kind: 'done' as const,
              record: mapDeadLetterRowToRecord(inserted),
              deduplicated: false,
              usedNewBlob: true,
            }
          }).immediate()

          if (newlyWrittenBlobKey !== undefined && !txResult.usedNewBlob) {
            await this.#blobStore.delete(newlyWrittenBlobKey).catch(() => undefined)
          }
          if (txResult.kind === 'retry') {
            return { kind: 'retry' as const }
          }
          return {
            kind: 'done' as const,
            record: txResult.record,
            deduplicated: txResult.deduplicated,
          }
        } catch (error) {
          if (newlyWrittenBlobKey !== undefined) {
            await this.#blobStore.delete(newlyWrittenBlobKey).catch(() => undefined)
          }
          throw error
        }
      })

      if (outcome.kind === 'done') {
        resultRecord = outcome.record
        deduplicated = outcome.deduplicated
        break
      }
    }

    if (resultRecord === undefined) {
      throw new InboundReliabilityError(
        'INBOUND_PORT_UNAVAILABLE',
        '入站死信入队期间活跃记录连续发生并发关闭冲突，请重试',
        409,
      )
    }

    const deadLetterMsgFingerprint = resultRecord.sourceMessageId === null
      ? undefined
      : pseudonymizeTelemetryIdentifier(resultRecord.sourceMessageId, this.#telemetryPseudonymKey)
    this.#emitTelemetry({
      event: 'inbound.dead-letter.enqueued',
      workspaceId: resultRecord.workspaceId,
      epoch: resultRecord.epoch,
      deadLetterId: resultRecord.deadLetterId,
      portKey: resultRecord.portKey,
      sourceSystem: resultRecord.sourceSystem,
      ...(deadLetterMsgFingerprint === undefined ? {} : { messageIdFingerprint: deadLetterMsgFingerprint }),
      ...(resultRecord.sourceSequence === null ? {} : { sourceSequence: resultRecord.sourceSequence }),
      failureKind: resultRecord.failureKind,
      payloadSha256: resultRecord.payloadSha256,
      attemptCount: resultRecord.attemptCount,
      isDuplicateFailure: deduplicated,
      retainUntil: resultRecord.retainUntil,
      timestamp: nowIso,
    })

    return { record: resultRecord, deduplicated }
  }

  getDeadLetter(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly deadLetterId: string
  }): InboundDeadLetterRecord | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT workspace_id, epoch, dead_letter_id, port_key, source_system,
             source_message_id, source_sequence, failure_kind, failure_summary,
             payload_sha256, payload_blob_ref, retain_until, status, attempt_count,
             first_failed_at, last_failed_at, resolved_at, resolved_by_actor_id, resolution_note
      FROM inbound_dead_letter
      WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
    `).get(input.workspaceId, input.epoch, input.deadLetterId)
    return raw === undefined ? undefined : mapDeadLetterRowToRecord(deadLetterRowSchema.parse(raw))
  }

  listDeadLetters(
    scope: InboundWorkspaceScope,
    filter?: Partial<InboundDeadLettersListInput>,
  ): InboundDeadLettersListResponse {
    const parsed = inboundDeadLettersListInputSchema.parse(filter ?? {})
    const statusFilter: InboundDeadLetterQueueFilter = parsed.status
    const conditions: string[] = ['workspace_id = ?', 'epoch = ?']
    const params: unknown[] = [scope.workspaceId, scope.epoch]

    if (parsed.portKey !== undefined) {
      conditions.push('port_key = ?')
      params.push(parsed.portKey)
    }
    if (parsed.sourceSystem !== undefined) {
      conditions.push('source_system = ?')
      params.push(parsed.sourceSystem)
    }

    // Strict partial-index alignment: pending queue predicate MUST be `status IN ('open', 'retrying')`.
    if (statusFilter === 'pending') {
      conditions.push("status IN ('open', 'retrying')")
    } else if (statusFilter !== 'all') {
      conditions.push('status = ?')
      params.push(statusFilter)
    }

    const whereSql = conditions.join(' AND ')
    const orderSql = parsed.portKey !== undefined && parsed.sourceSystem !== undefined
      ? 'ORDER BY first_failed_at ASC, dead_letter_id ASC'
      : 'ORDER BY first_failed_at ASC, port_key ASC, source_system ASC, dead_letter_id ASC'

    const countRow = this.#database.driver.prepare(`
      SELECT COUNT(*) AS count
      FROM inbound_dead_letter
      WHERE ${whereSql}
    `).get(...params) as { count: number }

    const rows = z.array(deadLetterRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT workspace_id, epoch, dead_letter_id, port_key, source_system,
               source_message_id, source_sequence, failure_kind, failure_summary,
               payload_sha256, payload_blob_ref, retain_until, status, attempt_count,
               first_failed_at, last_failed_at, resolved_at, resolved_by_actor_id, resolution_note
        FROM inbound_dead_letter
        WHERE ${whereSql}
        ${orderSql}
        LIMIT ? OFFSET ?
      `).all(...params, parsed.limit, parsed.offset),
    )

    return inboundDeadLettersListResponseSchema.parse({
      items: rows.map(row => mapDeadLetterRecordToView(mapDeadLetterRowToRecord(row))),
      total: countRow.count,
      limit: parsed.limit,
      offset: parsed.offset,
    })
  }

  async #runBackfillInternal(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId: string
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly fromSequence?: number | undefined
    readonly toSequence?: number | undefined
    readonly sourceId?: string | undefined
    readonly lockAlreadyHeld?: boolean | undefined
  }): Promise<InboundBackfillTriggerData> {
    const portKey = assertInboundPipelinePortKey(input.portKey)
    const lockKey = this.#backfillLockKey(input.workspaceId, input.epoch, portKey, input.sourceSystem)
    let acquiredLock = false
    if (input.lockAlreadyHeld !== true) {
      if (this.#inFlightBackfills.has(lockKey)) {
        const nowIso = this.#now().toISOString()
        const existingRow = this.#readCursorRow(input.workspaceId, input.epoch, portKey, input.sourceSystem)
          ?? this.#upsertCursorRow({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            updatedAt: nowIso,
          })
        const mode: 'sequence-range' | 'fetch-by-id' | 'catch-up' =
          input.sourceId !== undefined
            ? 'fetch-by-id'
            : (input.fromSequence !== undefined && input.toSequence !== undefined ? 'sequence-range' : 'catch-up')
        return inboundBackfillTriggerDataSchema.parse({
          portKey,
          sourceSystem: input.sourceSystem,
          mode,
          outcome: 'failed',
          processedCount: 0,
          deadLetteredCount: 0,
          duplicateOrStaleCount: 0,
          cursor: this.#mapCursorRowToView(existingRow, nowIso),
          errorSummary: '该数据源已有进行中的补拉任务，跳过重叠补拉',
        })
      }
      this.#inFlightBackfills.add(lockKey)
      acquiredLock = true
    }

    try {
      const startedAt = this.#now().toISOString()
      const existing = this.#readCursorRow(input.workspaceId, input.epoch, portKey, input.sourceSystem)

      const effectiveFromSeq = input.fromSequence ?? (input.sourceId === undefined ? existing?.gap_from_sequence ?? undefined : undefined)
      const effectiveToSeq = input.toSequence ?? (input.sourceId === undefined ? existing?.gap_to_sequence ?? undefined : undefined)
      const mode: 'sequence-range' | 'fetch-by-id' | 'catch-up' =
        input.sourceId !== undefined
          ? 'fetch-by-id'
          : (effectiveFromSeq !== undefined && effectiveToSeq !== undefined ? 'sequence-range' : 'catch-up')

      // Mark backfill running (CHECK constraint requires backfill_started_at IS NOT NULL).
      // 若游标已登记更宽缺口，局部补拉启动时绝不缩小或覆盖原缺口，仅在无既有缺口且目标超出当前水位时登记。
      const existingGapFrom = existing?.gap_from_sequence ?? null
      const existingGapTo = existing?.gap_to_sequence ?? null
      const hasExistingGap = existingGapFrom !== null && existingGapTo !== null
      const startupGapUpdate =
        effectiveFromSeq !== undefined && effectiveToSeq !== undefined
          ? (hasExistingGap
              ? {
                  gapFromSequence: Math.min(existingGapFrom, effectiveFromSeq),
                  gapToSequence: Math.max(existingGapTo, effectiveToSeq),
                }
              : (existing?.last_sequence === null || existing?.last_sequence === undefined || effectiveToSeq > existing.last_sequence
                  ? { gapFromSequence: effectiveFromSeq, gapToSequence: effectiveToSeq }
                  : {}))
          : {}

      this.#upsertCursorRow({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        backfillStatus: 'running',
        backfillStartedAt: startedAt,
        ...startupGapUpdate,
        updatedAt: startedAt,
      })

      let processedCount = 0
      let deadLetteredCount = 0
      let duplicateOrStaleCount = 0

      const finishFailed = (reason: string): InboundBackfillTriggerData => {
        const failedAt = this.#now().toISOString()
        const errorSummary = sanitizeFailureSummary(reason, '入站补拉失败')
        // Preserve backfill_started_at and record error summary!
        const failedCursor = this.#upsertCursorRow({
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          portKey,
          sourceSystem: input.sourceSystem,
          backfillStatus: 'failed',
          backfillStartedAt: startedAt,
          lastErrorSummary: errorSummary,
          updatedAt: failedAt,
        })
        const view = this.#mapCursorRowToView(failedCursor, failedAt)
        this.#emitTelemetry({
          event: 'inbound.backfill',
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          portKey,
          sourceSystem: input.sourceSystem,
          mode,
          outcome: 'failed',
          processedCount,
          deadLetteredCount,
          duplicateOrStaleCount,
          errorSummary,
          timestamp: failedAt,
        })
        return inboundBackfillTriggerDataSchema.parse({
          portKey,
          sourceSystem: input.sourceSystem,
          mode,
          outcome: 'failed',
          processedCount,
          deadLetteredCount,
          duplicateOrStaleCount,
          cursor: view,
          errorSummary,
        })
      }

      let paginationExhausted = false
      let nextFromSeq = effectiveFromSeq
      const backfillAccountedSeqs = new Set<number>()
      const updateRemainingGap = (nextFrom: number | undefined): void => {
        if (
          mode === 'sequence-range'
          && nextFrom !== undefined
          && effectiveToSeq !== undefined
          && nextFrom <= effectiveToSeq
        ) {
          const latestRow = this.#readCursorRow(input.workspaceId, input.epoch, portKey, input.sourceSystem)
          const curGapFrom = latestRow?.gap_from_sequence ?? null
          const curGapTo = latestRow?.gap_to_sequence ?? null
          if (curGapFrom !== null && curGapTo !== null) {
            const preservedTo = Math.max(curGapTo, effectiveToSeq)
            const preservedFrom = effectiveFromSeq !== undefined && effectiveFromSeq <= curGapFrom
              ? Math.max(curGapFrom, nextFrom)
              : curGapFrom
            if (preservedFrom <= preservedTo) {
              this.#upsertCursorRow({
                workspaceId: input.workspaceId,
                epoch: input.epoch,
                portKey,
                sourceSystem: input.sourceSystem,
                gapFromSequence: preservedFrom,
                gapToSequence: preservedTo,
                updatedAt: this.#now().toISOString(),
              })
            }
          } else if (latestRow?.last_sequence === null || latestRow?.last_sequence === undefined || effectiveToSeq > latestRow.last_sequence) {
            this.#upsertCursorRow({
              workspaceId: input.workspaceId,
              epoch: input.epoch,
              portKey,
              sourceSystem: input.sourceSystem,
              gapFromSequence: nextFrom,
              gapToSequence: effectiveToSeq,
              updatedAt: this.#now().toISOString(),
            })
          }
        }
      }

      try {
        if (mode === 'fetch-by-id' && input.sourceId !== undefined) {
          const fetched = await this.#fetchAuthoritativeFromPort({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            sourceId: input.sourceId,
          })
          if (fetched.status !== 'found') {
            const reason = 'reason' in fetched && fetched.reason !== undefined
              ? fetched.reason
              : `按编号回查未获取到记录（${fetched.status}）`
            return finishFailed(reason)
          }
          const rawJson = JSON.stringify(fetched.payload)
          const result = await this.ingestRawMessage({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            scenarioRunId: input.scenarioRunId,
            portKey,
            sourceSystem: input.sourceSystem,
            rawPayload: rawJson,
            sourceMessageId: fetched.sourceId,
            occurredAt: fetched.retrievedAt,
            isBackfill: true,
            autoBackfillGaps: false,
          })
          if (result.outcome === 'accepted') processedCount += 1
          else if (result.outcome === 'dead-lettered') deadLetteredCount += 1
          else duplicateOrStaleCount += 1
          paginationExhausted = true
        } else {
          const MAX_BACKFILL_PAGES = 200
          let pagesFetched = 0
          let nextCursorToken: string | undefined
          let nextAfterSeq = existing?.last_sequence ?? undefined

          while (true) {
            if (pagesFetched >= MAX_BACKFILL_PAGES) {
              updateRemainingGap(nextFromSeq)
              return finishFailed(`入站补拉超过最大分页上限（${MAX_BACKFILL_PAGES} 页），仍有未恢复缺口`)
            }

            const pullResult = await this.#pullFromPort({
              workspaceId: input.workspaceId,
              epoch: input.epoch,
              portKey,
              sourceSystem: input.sourceSystem,
              ...(mode === 'sequence-range'
                ? {
                    fromSequence: nextFromSeq,
                    toSequence: effectiveToSeq,
                    ...(nextCursorToken === undefined ? {} : { cursorToken: nextCursorToken }),
                  }
                : (nextCursorToken !== undefined
                    ? { cursorToken: nextCursorToken }
                    : (nextAfterSeq !== undefined ? { afterSequence: nextAfterSeq } : {}))),
            })
            if (pullResult.status !== 'ready') {
              updateRemainingGap(nextFromSeq)
              return finishFailed(pullResult.reason)
            }
            pagesFetched += 1

            let pageMaxSeq: number | undefined
            for (const rawEvent of pullResult.events) {
              const meta = extractRawEnvelopeMetadata(rawEvent)
              if (meta.sourceSequence !== undefined) {
                if (pageMaxSeq === undefined || meta.sourceSequence > pageMaxSeq) {
                  pageMaxSeq = meta.sourceSequence
                }
              }
              const result = await this.ingestRawMessage({
                workspaceId: input.workspaceId,
                epoch: input.epoch,
                scenarioRunId: input.scenarioRunId,
                portKey,
                sourceSystem: input.sourceSystem,
                rawPayload: JSON.stringify(rawEvent),
                sourceMessageId: meta.sourceMessageId,
                sourceSequence: meta.sourceSequence,
                occurredAt: meta.occurredAt,
                isBackfill: true,
                autoBackfillGaps: false,
                advanceCursorOnFailure: true,
              })
              if (
                meta.sourceSequence !== undefined
                && (result.outcome === 'accepted'
                  || result.outcome === 'duplicate'
                  || result.outcome === 'ignored-stale'
                  || result.outcome === 'dead-lettered')
              ) {
                backfillAccountedSeqs.add(meta.sourceSequence)
              }
              if (result.outcome === 'accepted') processedCount += 1
              else if (result.outcome === 'dead-lettered') deadLetteredCount += 1
              else duplicateOrStaleCount += 1
            }

            const returnedCursorToken = pullResult.nextCursorToken
            if (returnedCursorToken !== undefined) {
              const rowForToken = this.#readCursorRow(input.workspaceId, input.epoch, portKey, input.sourceSystem)
              const hasEarlierUncoveredGap =
                mode === 'sequence-range'
                && effectiveFromSeq !== undefined
                && rowForToken?.gap_from_sequence !== null
                && rowForToken?.gap_from_sequence !== undefined
                && rowForToken.gap_from_sequence < effectiveFromSeq
              if (!hasEarlierUncoveredGap) {
                this.#upsertCursorRow({
                  workspaceId: input.workspaceId,
                  epoch: input.epoch,
                  portKey,
                  sourceSystem: input.sourceSystem,
                  cursorToken: returnedCursorToken,
                  updatedAt: this.#now().toISOString(),
                })
              }
            }

            if (pullResult.hasMore !== true) {
              paginationExhausted = true
              break
            }

            const candidateNextFrom = pageMaxSeq !== undefined ? pageMaxSeq + 1 : undefined
            if (
              mode === 'sequence-range'
              && candidateNextFrom !== undefined
              && effectiveToSeq !== undefined
              && candidateNextFrom > effectiveToSeq
            ) {
              paginationExhausted = true
              break
            }

            const advancedSeq = pageMaxSeq !== undefined && (
              mode === 'sequence-range'
                ? (nextFromSeq === undefined || pageMaxSeq >= nextFromSeq)
                : (nextAfterSeq === undefined || pageMaxSeq > nextAfterSeq)
            )
            const advancedCursor = returnedCursorToken !== undefined && returnedCursorToken !== nextCursorToken
            if (!advancedSeq && !advancedCursor) {
              updateRemainingGap(candidateNextFrom ?? nextFromSeq)
              return finishFailed('入站补拉分页未推进且对端仍声明存在更多数据（hasMore=true）')
            }

            if (returnedCursorToken !== undefined) {
              nextCursorToken = returnedCursorToken
            }
            if (candidateNextFrom !== undefined) {
              nextFromSeq = candidateNextFrom
            }
            if (pageMaxSeq !== undefined) {
              nextAfterSeq = pageMaxSeq
            }
          }
        }
      } catch (error) {
        updateRemainingGap(nextFromSeq)
        // 绝不透传或落盘未知异常的原始 error.message，仅记录受控错误类别与安全错误码
        const errorType = safeTelemetryErrorType(error)
        const errorCode = safeTelemetryErrorCode(error)
        return finishFailed(
          errorCode === undefined
            ? `入站补拉执行异常（${errorType}）`
            : `入站补拉执行异常（${errorType}:${errorCode}）`,
        )
      }

      const completedAt = this.#now().toISOString()
      const currentAfterEvents = this.#readCursorRow(input.workspaceId, input.epoch, portKey, input.sourceSystem)
      const curLastSeq = currentAfterEvents?.last_sequence ?? null
      const curGapFrom = currentAfterEvents?.gap_from_sequence ?? null
      const curGapTo = currentAfterEvents?.gap_to_sequence ?? null
      let finalGapUpdate: { gapFromSequence: number | null; gapToSequence: number | null } | undefined
      let finalSequenceUpdate: { lastSequence: number; cursorToken: string } | undefined

      if (
        paginationExhausted
        && mode === 'sequence-range'
        && effectiveFromSeq !== undefined
        && effectiveToSeq !== undefined
      ) {
        // 严禁按请求上界盲目推进水位：仅统计本次补拉与持久化记录中实际已入账／已验重／已入死信的序号，
        // 若对端返回空终页或不完整页，必须保留未确认的剩余缺口，绝不越过首个缺失序号推进 last_sequence。
        const persistedInRange = this.#loadAccountedSequencesInRange({
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          portKey,
          sourceSystem: input.sourceSystem,
          fromSequence: effectiveFromSeq,
          toSequence: effectiveToSeq,
        })
        const accountedSet = new Set<number>(persistedInRange)
        for (const seq of backfillAccountedSeqs) {
          if (seq >= effectiveFromSeq && seq <= effectiveToSeq) {
            accountedSet.add(seq)
          }
        }
        const sortedAccounted = [...accountedSet].toSorted((left, right) => left - right)

        let expectedHead = effectiveFromSeq
        let prefixEnd: number | undefined
        for (const seq of sortedAccounted) {
          if (seq < expectedHead) continue
          if (seq === expectedHead) {
            prefixEnd = seq
            expectedHead += 1
            if (expectedHead > effectiveToSeq) break
          } else {
            break
          }
        }

        let expectedTail = effectiveToSeq
        let suffixStart: number | undefined
        for (let idx = sortedAccounted.length - 1; idx >= 0; idx -= 1) {
          const seq = sortedAccounted[idx]!
          if (seq > expectedTail) continue
          if (seq === expectedTail) {
            suffixStart = seq
            expectedTail -= 1
            if (expectedTail < effectiveFromSeq) break
          } else {
            break
          }
        }

        if (curGapFrom !== null && curGapTo !== null) {
          let nextGapFrom = curGapFrom
          let nextGapTo = curGapTo
          if (prefixEnd !== undefined && effectiveFromSeq <= nextGapFrom && prefixEnd >= nextGapFrom) {
            nextGapFrom = prefixEnd + 1
          }
          if (suffixStart !== undefined && effectiveToSeq >= nextGapTo && suffixStart <= nextGapTo) {
            nextGapTo = suffixStart - 1
          }

          if (nextGapFrom > nextGapTo) {
            // 缺口区间内全部序号均已实际确认：清除缺口并沿已确认记录连续推进水位。
            const baseSeq = curLastSeq !== null ? Math.max(curLastSeq, curGapTo) : curGapTo
            const contiguous = this.#advanceContiguousSequencesFrom({
              workspaceId: input.workspaceId,
              epoch: input.epoch,
              portKey,
              sourceSystem: input.sourceSystem,
              startSequence: baseSeq,
              gapFrom: null,
              gapTo: null,
            })
            finalGapUpdate = { gapFromSequence: null, gapToSequence: null }
            if (curLastSeq === null || contiguous.lastSequence > curLastSeq) {
              finalSequenceUpdate = { lastSequence: contiguous.lastSequence, cursorToken: `seq:${contiguous.lastSequence}` }
            }
          } else {
            // 仍存在未确认缺口 [nextGapFrom, nextGapTo]：保留剩余缺口，绝不越过 nextGapFrom 推进水位。
            if (nextGapFrom > curGapFrom) {
              const baseSeq = curLastSeq !== null ? Math.max(curLastSeq, nextGapFrom - 1) : (nextGapFrom - 1)
              const contiguous = this.#advanceContiguousSequencesFrom({
                workspaceId: input.workspaceId,
                epoch: input.epoch,
                portKey,
                sourceSystem: input.sourceSystem,
                startSequence: baseSeq,
                gapFrom: nextGapFrom,
                gapTo: nextGapTo,
              })
              finalGapUpdate = { gapFromSequence: contiguous.gapFrom, gapToSequence: contiguous.gapTo }
              if (curLastSeq === null || contiguous.lastSequence > curLastSeq) {
                finalSequenceUpdate = { lastSequence: contiguous.lastSequence, cursorToken: `seq:${contiguous.lastSequence}` }
              }
            } else if (nextGapTo !== curGapTo) {
              finalGapUpdate = { gapFromSequence: nextGapFrom, gapToSequence: nextGapTo }
            }
          }
        } else if (curLastSeq !== null) {
          const contiguous = this.#advanceContiguousSequencesFrom({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            startSequence: curLastSeq,
            gapFrom: null,
            gapTo: null,
          })
          if (contiguous.lastSequence > curLastSeq) {
            finalSequenceUpdate = { lastSequence: contiguous.lastSequence, cursorToken: `seq:${contiguous.lastSequence}` }
          }
        } else if (prefixEnd !== undefined) {
          const contiguous = this.#advanceContiguousSequencesFrom({
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            portKey,
            sourceSystem: input.sourceSystem,
            startSequence: prefixEnd,
            gapFrom: null,
            gapTo: null,
          })
          finalSequenceUpdate = { lastSequence: contiguous.lastSequence, cursorToken: `seq:${contiguous.lastSequence}` }
        }
      }

      const finalCursor = this.#upsertCursorRow({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        backfillStatus: 'idle',
        backfillStartedAt: null,
        lastErrorSummary: null,
        ...(finalGapUpdate === undefined ? {} : finalGapUpdate),
        ...(finalSequenceUpdate === undefined ? {} : finalSequenceUpdate),
        updatedAt: completedAt,
      })

      const view = this.#mapCursorRowToView(finalCursor, completedAt)
      this.#emitTelemetry({
        event: 'inbound.backfill',
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        portKey,
        sourceSystem: input.sourceSystem,
        mode,
        outcome: 'completed',
        processedCount,
        deadLetteredCount,
        duplicateOrStaleCount,
        timestamp: completedAt,
      })

      return inboundBackfillTriggerDataSchema.parse({
        portKey,
        sourceSystem: input.sourceSystem,
        mode,
        outcome: 'completed',
        processedCount,
        deadLetteredCount,
        duplicateOrStaleCount,
        cursor: view,
      })
    } finally {
      if (acquiredLock) {
        this.#inFlightBackfills.delete(lockKey)
      }
    }
  }

  #assertAdministratorOrSystem(context: ActorContext, operation: string): void {
    const actorKind = resolveActorKind(context)
    if (actorKind === 'system') {
      return
    }
    if (actorKind === 'agent') {
      if (isVerifiedInProcessAutoProposalContext(context) && context.roleCode === 'administrator') {
        return
      }
      throw new InboundReliabilityError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        `Operation ${operation} is forbidden for agent identities; human administrator or allowlisted system principal required`,
        403,
      )
    }
    if (context.roleCode !== 'administrator') {
      throw new InboundReliabilityError(
        'ROLE_NOT_ALLOWED',
        `Operation ${operation} requires administrator or allowlisted system principal`,
        403,
      )
    }
  }

  async triggerBackfill(input: {
    readonly context: ActorContext
    readonly portKey: InboundPipelinePortKey
    readonly sourceSystem: string
    readonly fromSequence?: number | undefined
    readonly toSequence?: number | undefined
    readonly sourceId?: string | undefined
    readonly reason?: string | undefined
    readonly idempotencyKey: string
  }): Promise<CommandResponse<InboundBackfillTriggerData>> {
    const portKey = assertInboundPipelinePortKey(input.portKey)
    const commandInput = {
      portKey,
      sourceSystem: input.sourceSystem,
      ...(input.fromSequence === undefined ? {} : { fromSequence: input.fromSequence }),
      ...(input.toSequence === undefined ? {} : { toSequence: input.toSequence }),
      ...(input.sourceId === undefined ? {} : { sourceId: input.sourceId }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    }

    // Replay existing receipt first before mutating state or calling external ports.
    const replayed = this.#commands.replayIfExists({
      context: input.context,
      dataSchema: inboundBackfillTriggerDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: commandInput,
      operation: 'inbound.backfill.trigger',
    })
    if (replayed !== null) return replayed

    this.#assertAdministratorOrSystem(input.context, 'inbound.backfill.trigger')
    this.#workspaces.assertActive(input.context, input.context.scenarioRunId)

    const lockKey = this.#backfillLockKey(
      input.context.workspaceId,
      input.context.epoch,
      portKey,
      input.sourceSystem,
    )
    if (this.#inFlightBackfills.has(lockKey)) {
      throw new InboundReliabilityError(
        'BACKFILL_ALREADY_IN_PROGRESS',
        `Backfill for ${portKey}/${input.sourceSystem} is already in progress`,
        409,
      )
    }
    this.#inFlightBackfills.add(lockKey)

    try {
      const data = await this.#runBackfillInternal({
        workspaceId: input.context.workspaceId,
        epoch: input.context.epoch,
        scenarioRunId: input.context.scenarioRunId,
        portKey,
        sourceSystem: input.sourceSystem,
        fromSequence: input.fromSequence,
        toSequence: input.toSequence,
        sourceId: input.sourceId,
        lockAlreadyHeld: true,
      })

      return this.#commands.execute({
        authorize: () => this.#assertAdministratorOrSystem(input.context, 'inbound.backfill.trigger'),
        context: input.context,
        dataSchema: inboundBackfillTriggerDataSchema,
        expectedVersions: {},
        idempotencyKey: input.idempotencyKey,
        input: commandInput,
        operation: 'inbound.backfill.trigger',
      }, () => ({
        data,
        effects: [{
          kind: 'updated',
          reference: `InboundFeedCursor/${portKey}/${input.sourceSystem}`,
          versionId: '1',
        }],
      }))
    } finally {
      this.#inFlightBackfills.delete(lockKey)
    }
  }

  async retryDeadLetter(input: {
    readonly context: ActorContext
    readonly deadLetterId: string
    readonly sourceId?: string | undefined
    readonly note?: string | undefined
    readonly idempotencyKey: string
  }): Promise<CommandResponse<InboundDeadLetterRetryData>> {
    const commandInput = {
      deadLetterId: input.deadLetterId,
      ...(input.sourceId === undefined ? {} : { sourceId: input.sourceId }),
      ...(input.note === undefined ? {} : { note: input.note }),
    }

    // Replay existing receipt first before touching dead-letter row or calling external ports.
    const replayed = this.#commands.replayIfExists({
      context: input.context,
      dataSchema: inboundDeadLetterRetryDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: commandInput,
      operation: 'inbound.dead-letter.retry',
    })
    if (replayed !== null) return replayed

    this.#assertAdministratorOrSystem(input.context, 'inbound.dead-letter.retry')
    this.#workspaces.assertActive(input.context, input.context.scenarioRunId)

    const existing = this.getDeadLetter({
      workspaceId: input.context.workspaceId,
      epoch: input.context.epoch,
      deadLetterId: input.deadLetterId,
    })
    if (existing === undefined) {
      throw new InboundReliabilityError(
        'DEAD_LETTER_NOT_FOUND',
        `Inbound dead letter "${input.deadLetterId}" was not found`,
        404,
      )
    }
    if (existing.status === 'resolved' || existing.status === 'discarded') {
      throw new InboundReliabilityError(
        'DEAD_LETTER_ALREADY_CLOSED',
        `Inbound dead letter "${input.deadLetterId}" is already ${existing.status} and immutable`,
        409,
      )
    }
    const retryKey = this.#retryLockKey(input.context.workspaceId, input.context.epoch, input.deadLetterId)
    const claimNow = this.#now()
    const claimNowIso = claimNow.toISOString()

    if (this.#inFlightRetryIds.has(retryKey)) {
      throw new InboundReliabilityError(
        'DEAD_LETTER_RETRY_IN_PROGRESS',
        `Inbound dead letter "${input.deadLetterId}" is currently being retried`,
        409,
      )
    }

    let claimResult: { readonly changes: number | bigint }
    if (existing.status === 'retrying') {
      // 若持久化 retrying 非本进程在途任务且已超过抢占租约上限，则允许原子回收并续跑，避免进程异常退出导致死信永久卡死。
      const lastAttemptMs = Date.parse(existing.lastFailedAt)
      const leaseExpired = Number.isFinite(lastAttemptMs) && (claimNow.getTime() - lastAttemptMs >= this.#retryLeaseMs)
      if (!leaseExpired) {
        throw new InboundReliabilityError(
          'DEAD_LETTER_RETRY_IN_PROGRESS',
          `Inbound dead letter "${input.deadLetterId}" is currently being retried`,
          409,
        )
      }
      claimResult = this.#database.driver.prepare(`
        UPDATE inbound_dead_letter
        SET status = 'retrying',
            last_failed_at = ?
        WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
          AND status = 'retrying' AND last_failed_at = ?
      `).run(claimNowIso, input.context.workspaceId, input.context.epoch, input.deadLetterId, existing.lastFailedAt)
    } else {
      // Atomic claim: only one caller may transition `open -> retrying`.
      claimResult = this.#database.driver.prepare(`
        UPDATE inbound_dead_letter
        SET status = 'retrying',
            last_failed_at = ?
        WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
          AND status = 'open'
      `).run(claimNowIso, input.context.workspaceId, input.context.epoch, input.deadLetterId)
    }

    if (Number(claimResult.changes) !== 1) {
      const latest = this.getDeadLetter({
        workspaceId: input.context.workspaceId,
        epoch: input.context.epoch,
        deadLetterId: input.deadLetterId,
      })
      if (latest === undefined) {
        throw new InboundReliabilityError(
          'DEAD_LETTER_NOT_FOUND',
          `Inbound dead letter "${input.deadLetterId}" was not found`,
          404,
        )
      }
      if (latest.status === 'resolved' || latest.status === 'discarded') {
        throw new InboundReliabilityError(
          'DEAD_LETTER_ALREADY_CLOSED',
          `Inbound dead letter "${input.deadLetterId}" is already ${latest.status} and immutable`,
          409,
        )
      }
      throw new InboundReliabilityError(
        'DEAD_LETTER_RETRY_IN_PROGRESS',
        `Inbound dead letter "${input.deadLetterId}" is currently being retried`,
        409,
      )
    }

    this.#inFlightRetryIds.add(retryKey)

    let recoverySource: 'blob' | 'fetch-by-id' | 'sequence-backfill' | 'unavailable' = 'unavailable'
    let recoveredBytes: Uint8Array | undefined
    let recoveredSha256 = existing.payloadSha256
    let recoveredDecoded: unknown
    let recoveredFromBlob = false
    let recoveryFailureKind: InboundDeadLetterFailureKind = existing.failureKind
    let recoveryFailureSummary = '死信原文缺失且无法按编号或序号回查补拉'

    let response: CommandResponse<InboundDeadLetterRetryData>
    try {
      // 1. Try reading retained raw payload from BlobStorePort under per-blob mutex so sweep cannot race with read.
      if (existing.payloadBlobRef !== null) {
        const blobRefToRead = existing.payloadBlobRef
        const blobReadOutcome = await this.#withBlobKeyLock(blobRefToRead, async () => {
          try {
            const blobBytes = await this.#blobStore.get(blobRefToRead)
            const computed = computePayloadSha256(blobBytes)
            if (computed.sha256 === existing.payloadSha256.toLowerCase()) {
              return {
                matched: true as const,
                bytes: blobBytes,
                sha256: computed.sha256,
              }
            }
            return {
              matched: false as const,
              failureSummary: '死信原文二进制校验哈希不匹配，尝试按编号补拉',
            }
          } catch (error) {
            return {
              matched: false as const,
              failureSummary: isErrnoNotFound(error) ? undefined : '读取死信二进制原文失败，尝试按编号补拉',
            }
          }
        })
        if (blobReadOutcome.matched) {
          recoveredBytes = blobReadOutcome.bytes
          recoveredSha256 = blobReadOutcome.sha256
          recoverySource = 'blob'
          recoveredFromBlob = true
        } else if (blobReadOutcome.failureSummary !== undefined) {
          recoveryFailureSummary = blobReadOutcome.failureSummary
        }
      }

      // 2. Fallback to authoritative fetchById when blob is purged/missing (e.g. post-30d or backup restore).
      if (recoverySource === 'unavailable' && isDataFeedPortKey(existing.portKey)) {
        const lookupId = input.sourceId ?? existing.sourceMessageId ?? undefined
        if (lookupId !== undefined) {
          try {
            const fetched = await this.#fetchAuthoritativeFromPort({
              workspaceId: existing.workspaceId,
              epoch: existing.epoch,
              portKey: existing.portKey,
              sourceSystem: existing.sourceSystem,
              sourceId: lookupId,
            })
            if (fetched.status === 'found') {
              const serialized = JSON.stringify(fetched.payload)
              const computed = computePayloadSha256(serialized)
              recoveredBytes = computed.bytes
              recoveredSha256 = computed.sha256
              recoveredDecoded = fetched.payload
              recoverySource = 'fetch-by-id'
            }
          } catch (error) {
            const errorType = safeTelemetryErrorType(error)
            const errorCode = safeTelemetryErrorCode(error)
            recoveryFailureKind = 'handler-error'
            recoveryFailureSummary = errorCode === undefined
              ? `按编号回查外部端口异常（${errorType}）`
              : `按编号回查外部端口异常（${errorType}:${errorCode}）`
          }
        }
      }

      // 3. Fallback to sequence range backfill if source_sequence is known and still unrecovered.
      if (recoverySource === 'unavailable' && existing.sourceSequence !== null) {
        try {
          const pulled = await this.#pullFromPort({
            workspaceId: existing.workspaceId,
            epoch: existing.epoch,
            portKey: existing.portKey,
            sourceSystem: existing.sourceSystem,
            fromSequence: existing.sourceSequence,
            toSequence: existing.sourceSequence,
          })
          if (pulled.status === 'ready') {
            const matched = pulled.events.find((event) => {
              const meta = extractRawEnvelopeMetadata(event)
              return meta.sourceSequence === existing.sourceSequence
            })
            if (matched !== undefined) {
              const serialized = JSON.stringify(matched)
              const computed = computePayloadSha256(serialized)
              recoveredBytes = computed.bytes
              recoveredSha256 = computed.sha256
              recoveredDecoded = matched
              recoverySource = 'sequence-backfill'
            }
          }
        } catch (error) {
          const errorType = safeTelemetryErrorType(error)
          const errorCode = safeTelemetryErrorCode(error)
          recoveryFailureKind = 'handler-error'
          recoveryFailureSummary = errorCode === undefined
            ? `按序号补拉外部端口异常（${errorType}）`
            : `按序号补拉外部端口异常（${errorType}:${errorCode}）`
        }
      }

      // 4. Parse & process recovered payload through the inbound pipeline handler.
      let retrySucceeded = false
      let staleStatusResolutionNote: string | undefined
      let recoveredParsedEvent: ParsedInboundEvent | undefined
      let recoveredProcessedOutcome: 'accepted' | 'duplicate' | 'ignored-stale' = 'accepted'
      if (existing.failureKind === 'signature-invalid' && recoverySource === 'blob') {
        // Unverified raw callbacks cannot bypass signature verification by retrying from dead-letter blob.
        recoveryFailureKind = 'signature-invalid'
        recoveryFailureSummary = '签名校验失败的死信原文不可跳过验签直接重放'
      } else if (recoverySource !== 'unavailable' && recoveredBytes !== undefined) {
        if (recoveredFromBlob) {
          const rawText = Buffer.from(recoveredBytes).toString('utf8')
          try {
            recoveredDecoded = JSON.parse(rawText) as unknown
          } catch {
            recoveryFailureKind = 'parse-error'
            recoveryFailureSummary = '重试解析死信原始报文失败：不是合法 JSON'
          }
        }

        if (recoveredDecoded !== undefined) {
          const parsed = parseInboundObjectForPort(existing.portKey, recoveredDecoded, {
            sourceSystem: existing.sourceSystem,
            payloadSha256: recoveredSha256,
            sourceMessageId: existing.sourceMessageId ?? undefined,
            sourceSequence: existing.sourceSequence ?? undefined,
          })
          const assertRetryLeaseStillOwned = (): void => {
            const latest = this.getDeadLetter({
              workspaceId: input.context.workspaceId,
              epoch: input.context.epoch,
              deadLetterId: input.deadLetterId,
            })
            if (latest === undefined) {
              throw new InboundReliabilityError(
                'DEAD_LETTER_NOT_FOUND',
                `Inbound dead letter "${input.deadLetterId}" was not found`,
                404,
              )
            }
            if (latest.status === 'resolved' || latest.status === 'discarded') {
              throw new InboundReliabilityError(
                'DEAD_LETTER_ALREADY_CLOSED',
                `Inbound dead letter "${input.deadLetterId}" is already ${latest.status} and immutable`,
                409,
              )
            }
            if (latest.status !== 'retrying' || latest.lastFailedAt !== claimNowIso) {
              throw new InboundReliabilityError(
                'DEAD_LETTER_RETRY_IN_PROGRESS',
                `Inbound dead letter "${input.deadLetterId}" retry lease is no longer owned by this caller`,
                409,
              )
            }
          }

          if (!parsed.ok) {
            recoveryFailureKind = parsed.failureKind
            recoveryFailureSummary = parsed.failureSummary
          } else if (parsed.parsed.kind === 'handshake' || parsed.parsed.kind === 'heartbeat') {
            assertRetryLeaseStillOwned()
            recoveredParsedEvent = parsed.parsed
            retrySucceeded = true
          } else if (parsed.parsed.kind === 'status-event') {
            const statusEvent = parsed.parsed
            recoveredParsedEvent = statusEvent
            const statusRawBytes = recoveredBytes
            // 与正常入站共享按实体的异步串行化锁 + 持久化单调水位守卫：
            // 覆盖「读取水位 → 执行异步 handler → 推进水位」完整临界区，避免与并发入站交错导致旧状态回退覆盖。
            await this.#withStatusEntityLock({
              workspaceId: existing.workspaceId,
              epoch: existing.epoch,
              portKey: existing.portKey,
              sourceSystem: existing.sourceSystem,
              entityId: statusEvent.entityId,
            }, async () => {
              assertRetryLeaseStillOwned()
              const currentStateSeq = this.#readStatusEntityWatermark({
                workspaceId: existing.workspaceId,
                epoch: existing.epoch,
                portKey: existing.portKey,
                sourceSystem: existing.sourceSystem,
                entityId: statusEvent.entityId,
              })
              const comparison = compareMonotonicStateSequence(currentStateSeq, statusEvent.stateSequence)
              if (comparison === 'duplicate' || comparison === 'regressed') {
                retrySucceeded = true
                recoveredProcessedOutcome = comparison === 'duplicate' ? 'duplicate' : 'ignored-stale'
                staleStatusResolutionNote = comparison === 'duplicate'
                  ? '重试状态事件已被相同状态序号处理，跳过回放并关闭死信'
                  : '重试状态事件状态序号落后于当前最新状态，跳过回放防止状态回退并关闭死信'
                return
              }
              const execResult = await this.#executeParsedEvent({
                workspaceId: existing.workspaceId,
                epoch: existing.epoch,
                scenarioRunId: input.context.scenarioRunId,
                portKey: existing.portKey,
                sourceSystem: existing.sourceSystem,
                messageId: statusEvent.messageId,
                sequence: statusEvent.sequence,
                occurredAt: statusEvent.occurredAt,
                revision: undefined,
                diagnosticCategory: undefined,
                payload: statusEvent.payload,
                payloadSha256: recoveredSha256,
                rawBytes: statusRawBytes,
                isRetry: true,
                isBackfill: recoverySource !== 'blob',
                deadLetterId: existing.deadLetterId,
              })
              if (execResult.outcome === 'dead-letter') {
                recoveryFailureKind = execResult.failureKind
                recoveryFailureSummary = execResult.failureSummary
              } else {
                retrySucceeded = true
                recoveredProcessedOutcome = execResult.outcome
                if (execResult.outcome === 'accepted') {
                  this.#recordStatusEntityWatermark({
                    workspaceId: existing.workspaceId,
                    epoch: existing.epoch,
                    portKey: existing.portKey,
                    sourceSystem: existing.sourceSystem,
                    entityId: statusEvent.entityId,
                    stateSequence: statusEvent.stateSequence,
                  })
                }
              }
            })
          } else {
            assertRetryLeaseStillOwned()
            const dataEvent = parsed.parsed
            recoveredParsedEvent = dataEvent
            const execResult = await this.#executeParsedEvent({
              workspaceId: existing.workspaceId,
              epoch: existing.epoch,
              scenarioRunId: input.context.scenarioRunId,
              portKey: existing.portKey,
              sourceSystem: existing.sourceSystem,
              messageId: dataEvent.messageId,
              sequence: dataEvent.sequence,
              occurredAt: dataEvent.occurredAt,
              revision: dataEvent.revision,
              diagnosticCategory: dataEvent.diagnosticCategory,
              payload: dataEvent.payload,
              payloadSha256: recoveredSha256,
              rawBytes: recoveredBytes,
              isRetry: true,
              isBackfill: recoverySource !== 'blob',
              deadLetterId: existing.deadLetterId,
            })
            if (execResult.outcome === 'dead-letter') {
              recoveryFailureKind = execResult.failureKind
              recoveryFailureSummary = execResult.failureSummary
            } else {
              retrySucceeded = true
              recoveredProcessedOutcome = execResult.outcome
            }
          }
        }
      }

      // 5. Commit resolution or requeue atomically with CommandExecutor receipt & audit.
      try {
        response = this.#commands.execute({
          authorize: () => this.#assertAdministratorOrSystem(input.context, 'inbound.dead-letter.retry'),
          context: input.context,
          dataSchema: inboundDeadLetterRetryDataSchema,
          expectedVersions: {},
          idempotencyKey: input.idempotencyKey,
          input: commandInput,
          operation: 'inbound.dead-letter.retry',
        }, () => {
          const currentRowRaw = this.#database.driver.prepare(`
            SELECT workspace_id, epoch, dead_letter_id, port_key, source_system,
                   source_message_id, source_sequence, failure_kind, failure_summary,
                   payload_sha256, payload_blob_ref, retain_until, status, attempt_count,
                   first_failed_at, last_failed_at, resolved_at, resolved_by_actor_id, resolution_note
            FROM inbound_dead_letter
            WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
          `).get(input.context.workspaceId, input.context.epoch, input.deadLetterId)

          if (currentRowRaw === undefined) {
            throw new InboundReliabilityError(
              'DEAD_LETTER_NOT_FOUND',
              `Inbound dead letter "${input.deadLetterId}" was not found`,
              404,
            )
          }
          const currentRow = deadLetterRowSchema.parse(currentRowRaw)
          if (currentRow.status === 'resolved' || currentRow.status === 'discarded') {
            throw new InboundReliabilityError(
              'DEAD_LETTER_ALREADY_CLOSED',
              `Inbound dead letter "${input.deadLetterId}" is already ${currentRow.status} and immutable`,
              409,
            )
          }
          if (currentRow.status !== 'retrying' || currentRow.last_failed_at !== claimNowIso) {
            throw new InboundReliabilityError(
              'DEAD_LETTER_RETRY_IN_PROGRESS',
              `Inbound dead letter "${input.deadLetterId}" retry lease is no longer owned by this caller`,
              409,
            )
          }

          const nowIso = this.#now().toISOString()
          const nextRetainUntil = this.#computeRetainUntil(nowIso)

          if (retrySucceeded) {
            const resolutionNote = input.note
              ?? staleStatusResolutionNote
              ?? (recoverySource === 'blob'
                ? '重试死信原文成功'
                : `原文缺失，已通过 ${recoverySource} 回查补拉恢复成功`)
            const resolvedUpdate = this.#database.driver.prepare(`
              UPDATE inbound_dead_letter
              SET status = 'resolved',
                  resolved_at = ?,
                  resolved_by_actor_id = ?,
                  resolution_note = ?,
                  retain_until = ?
              WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
                AND status = 'retrying' AND last_failed_at = ?
            `).run(
              nowIso,
              input.context.actorId,
              resolutionNote,
              nextRetainUntil,
              input.context.workspaceId,
              input.context.epoch,
              input.deadLetterId,
              claimNowIso,
            )
            if (Number(resolvedUpdate.changes) !== 1) {
              throw new InboundReliabilityError(
                'DEAD_LETTER_RETRY_IN_PROGRESS',
                `Inbound dead letter "${input.deadLetterId}" retry lease changed concurrently during commit`,
                409,
              )
            }
            if (
              recoveredParsedEvent !== undefined
              && (recoveredParsedEvent.kind === 'data-event' || recoveredParsedEvent.kind === 'status-event')
            ) {
              this.#recordProcessedMessage({
                workspaceId: existing.workspaceId,
                epoch: existing.epoch,
                portKey: existing.portKey,
                sourceSystem: existing.sourceSystem,
                sourceMessageId: recoveredParsedEvent.messageId,
                sourceSequence: recoveredParsedEvent.sequence,
                eventKind: recoveredParsedEvent.kind,
                outcome: recoveredProcessedOutcome,
                payloadSha256: recoveredSha256,
                canonicalPayloadSha256: computeSemanticPayloadFingerprint(recoveredParsedEvent, recoveredSha256),
                processedAt: nowIso,
                overwriteExisting: true,
              })
            }
          } else {
            const requeueUpdate = this.#database.driver.prepare(`
              UPDATE inbound_dead_letter
              SET status = 'open',
                  attempt_count = attempt_count + 1,
                  last_failed_at = ?,
                  retain_until = ?,
                  failure_kind = ?,
                  failure_summary = ?
              WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
                AND status = 'retrying' AND last_failed_at = ?
            `).run(
              nowIso,
              nextRetainUntil,
              recoveryFailureKind,
              sanitizeFailureSummary(recoveryFailureSummary, '死信重试失败'),
              input.context.workspaceId,
              input.context.epoch,
              input.deadLetterId,
              claimNowIso,
            )
            if (Number(requeueUpdate.changes) !== 1) {
              throw new InboundReliabilityError(
                'DEAD_LETTER_RETRY_IN_PROGRESS',
                `Inbound dead letter "${input.deadLetterId}" retry lease changed concurrently during requeue`,
                409,
              )
            }
          }

          const updated = this.getDeadLetter({
            workspaceId: input.context.workspaceId,
            epoch: input.context.epoch,
            deadLetterId: input.deadLetterId,
          })!
          const updatedView = mapDeadLetterRecordToView(updated)

          const retryOutcome: 'resolved' | 'requeued' = retrySucceeded ? 'resolved' : 'requeued'

          return {
            data: {
              deadLetter: updatedView,
              outcome: retryOutcome,
              recoverySource,
              ...(retrySucceeded
                ? {}
                : {
                    failureKind: recoveryFailureKind,
                    failureSummary: updatedView.failureSummary,
                  }),
            },
            effects: [{
              kind: 'updated',
              reference: `InboundDeadLetter/${input.deadLetterId}`,
              versionId: String(updatedView.attemptCount + (retrySucceeded ? 1 : 0)),
            }],
          }
        })
      } catch (error) {
        // 若提交阶段发生非预期异常，仅释放本调用持有的 retrying 租约，确保死信绝不永久滞留于 retrying 状态
        this.#database.driver.prepare(`
          UPDATE inbound_dead_letter
          SET status = 'open'
          WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
            AND status = 'retrying' AND last_failed_at = ?
        `).run(input.context.workspaceId, input.context.epoch, input.deadLetterId, claimNowIso)
        throw error
      }
    } finally {
      this.#inFlightRetryIds.delete(retryKey)
    }

    this.#emitTelemetry({
      event: 'inbound.dead-letter.retried',
      workspaceId: input.context.workspaceId,
      epoch: input.context.epoch,
      deadLetterId: input.deadLetterId,
      portKey: response.data.deadLetter.portKey,
      sourceSystem: response.data.deadLetter.sourceSystem,
      payloadSha256: response.data.deadLetter.payloadSha256,
      outcome: response.data.outcome,
      recoverySource: response.data.recoverySource,
      actorId: input.context.actorId,
      timestamp: this.#now().toISOString(),
    })

    return response
  }

  discardDeadLetter(input: {
    readonly context: ActorContext
    readonly deadLetterId: string
    readonly resolutionNote: string
    readonly idempotencyKey: string
  }): CommandResponse<InboundDeadLetterDiscardData> {
    const resolutionNote = input.resolutionNote.trim()
    const commandInput = {
      deadLetterId: input.deadLetterId,
      resolutionNote,
    }

    const assertHumanAdministrator = (): void => {
      if (resolveActorKind(input.context) !== 'human') {
        throw new InboundReliabilityError(
          'OPERATION_IDENTITY_NOT_ALLOWED',
          'Discarding an inbound dead letter is high-risk-write and requires explicit human administrator confirmation (agents and system principals are forbidden)',
          403,
        )
      }
      if (input.context.roleCode !== 'administrator') {
        throw new InboundReliabilityError(
          'ROLE_NOT_ALLOWED',
          'Only a human administrator may discard an inbound dead letter',
          403,
        )
      }
    }

    const response = this.#commands.execute({
      authorize: assertHumanAdministrator,
      context: input.context,
      dataSchema: inboundDeadLetterDiscardDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: commandInput,
      operation: 'inbound.dead-letter.discard',
    }, () => {
      const currentRaw = this.#database.driver.prepare(`
        SELECT workspace_id, epoch, dead_letter_id, port_key, source_system,
               source_message_id, source_sequence, failure_kind, failure_summary,
               payload_sha256, payload_blob_ref, retain_until, status, attempt_count,
               first_failed_at, last_failed_at, resolved_at, resolved_by_actor_id, resolution_note
        FROM inbound_dead_letter
        WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
      `).get(input.context.workspaceId, input.context.epoch, input.deadLetterId)

      if (currentRaw === undefined) {
        throw new InboundReliabilityError(
          'DEAD_LETTER_NOT_FOUND',
          `Inbound dead letter "${input.deadLetterId}" was not found`,
          404,
        )
      }
      const retryKey = this.#retryLockKey(input.context.workspaceId, input.context.epoch, input.deadLetterId)
      if (this.#inFlightRetryIds.has(retryKey)) {
        throw new InboundReliabilityError(
          'DEAD_LETTER_RETRY_IN_PROGRESS',
          `Inbound dead letter "${input.deadLetterId}" is currently being retried and cannot be discarded`,
          409,
        )
      }

      const current = deadLetterRowSchema.parse(currentRaw)
      if (current.status === 'resolved' || current.status === 'discarded') {
        throw new InboundReliabilityError(
          'DEAD_LETTER_ALREADY_CLOSED',
          `Inbound dead letter "${input.deadLetterId}" is already ${current.status} and immutable`,
          409,
        )
      }

      const discardNow = this.#now()
      const resolvedAt = discardNow.toISOString()
      const retainUntil = this.#computeRetainUntil(resolvedAt)

      let discardResult: { readonly changes: number | bigint }
      if (current.status === 'retrying') {
        // 与 retryDeadLetter 共享同一认领与租约语义：活跃 retrying 死信确定拒绝丢弃，防止与在途重试交错提交；
        // 仅当持久化 retrying 租约已过期且非本进程在途任务时，才按原租约时间戳原子条件回收。
        const lastAttemptMs = Date.parse(current.last_failed_at)
        const leaseExpired = Number.isFinite(lastAttemptMs)
          && (discardNow.getTime() - lastAttemptMs >= this.#retryLeaseMs)
        if (!leaseExpired) {
          throw new InboundReliabilityError(
            'DEAD_LETTER_RETRY_IN_PROGRESS',
            `Inbound dead letter "${input.deadLetterId}" is currently being retried and cannot be discarded`,
            409,
          )
        }
        discardResult = this.#database.driver.prepare(`
          UPDATE inbound_dead_letter
          SET status = 'discarded',
              resolved_at = ?,
              resolved_by_actor_id = ?,
              resolution_note = ?,
              retain_until = ?
          WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
            AND status = 'retrying' AND last_failed_at = ?
        `).run(
          resolvedAt,
          input.context.actorId,
          resolutionNote,
          retainUntil,
          input.context.workspaceId,
          input.context.epoch,
          input.deadLetterId,
          current.last_failed_at,
        )
      } else {
        // 原子条件更新：仅允许 open -> discarded，彻底阻断与并发 retry(open -> retrying) 的交错窗口。
        discardResult = this.#database.driver.prepare(`
          UPDATE inbound_dead_letter
          SET status = 'discarded',
              resolved_at = ?,
              resolved_by_actor_id = ?,
              resolution_note = ?,
              retain_until = ?
          WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
            AND status = 'open'
        `).run(
          resolvedAt,
          input.context.actorId,
          resolutionNote,
          retainUntil,
          input.context.workspaceId,
          input.context.epoch,
          input.deadLetterId,
        )
      }

      if (Number(discardResult.changes) !== 1) {
        const latest = this.getDeadLetter({
          workspaceId: input.context.workspaceId,
          epoch: input.context.epoch,
          deadLetterId: input.deadLetterId,
        })
        if (latest === undefined) {
          throw new InboundReliabilityError(
            'DEAD_LETTER_NOT_FOUND',
            `Inbound dead letter "${input.deadLetterId}" was not found`,
            404,
          )
        }
        if (latest.status === 'resolved' || latest.status === 'discarded') {
          throw new InboundReliabilityError(
            'DEAD_LETTER_ALREADY_CLOSED',
            `Inbound dead letter "${input.deadLetterId}" is already ${latest.status} and immutable`,
            409,
          )
        }
        throw new InboundReliabilityError(
          'DEAD_LETTER_RETRY_IN_PROGRESS',
          `Inbound dead letter "${input.deadLetterId}" is currently being retried and cannot be discarded`,
          409,
        )
      }

      const updated = this.getDeadLetter({
        workspaceId: input.context.workspaceId,
        epoch: input.context.epoch,
        deadLetterId: input.deadLetterId,
      })!
      const updatedView = mapDeadLetterRecordToView(updated)

      return {
        data: { deadLetter: updatedView },
        effects: [{
          kind: 'updated',
          reference: `InboundDeadLetter/${input.deadLetterId}`,
          versionId: String(updatedView.attemptCount + 1),
        }],
      }
    })

    this.#emitTelemetry({
      event: 'inbound.dead-letter.discarded',
      workspaceId: input.context.workspaceId,
      epoch: input.context.epoch,
      deadLetterId: input.deadLetterId,
      portKey: response.data.deadLetter.portKey,
      sourceSystem: response.data.deadLetter.sourceSystem,
      payloadSha256: response.data.deadLetter.payloadSha256,
      resolvedByActorId: input.context.actorId,
      retainUntil: response.data.deadLetter.retainUntil,
      timestamp: this.#now().toISOString(),
    })

    return response
  }

  async sweepExpiredDeadLetterPayloads(
    options: InboundDeadLetterRetentionSweepOptions = {},
  ): Promise<InboundDeadLetterRetentionSweepResult> {
    const nowIso = options.now ?? this.#now().toISOString()
    const batchLimit = Math.max(1, options.batchLimit ?? 500)

    // Matches partial index `inbound_dead_letter_retention_idx (retain_until, workspace_id, epoch) WHERE payload_blob_ref IS NOT NULL`.
    const dueRows = z.array(z.object({
      workspace_id: z.string(),
      epoch: z.string(),
      dead_letter_id: z.string(),
      payload_sha256: z.string(),
      payload_blob_ref: z.string(),
      retain_until: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT workspace_id, epoch, dead_letter_id, payload_sha256, payload_blob_ref, retain_until
        FROM inbound_dead_letter
        WHERE payload_blob_ref IS NOT NULL AND retain_until <= ?
        ORDER BY retain_until ASC, workspace_id ASC, epoch ASC
        LIMIT ?
      `).all(nowIso, batchLimit),
    )

    let blobsDeleted = 0
    let dbRefsCleared = 0
    let failedCount = 0
    const sweptIds: string[] = []
    const sweptHashes: string[] = []

    for (const row of dueRows) {
      await this.#withBlobKeyLock(row.payload_blob_ref, async () => {
        // 取得按 blobKey 的互斥后再复核数据库 retain_until <= now，彻底避免异步删除与同原文续期交错。
        const stillExpired = this.#database.driver.prepare(`
          SELECT 1 AS due
          FROM inbound_dead_letter
          WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
            AND payload_blob_ref = ? AND retain_until <= ?
        `).get(row.workspace_id, row.epoch, row.dead_letter_id, row.payload_blob_ref, nowIso)
        if (stillExpired === undefined) {
          return
        }
        // Step 1: Delete the binary blob FIRST; ENOENT (missing file) counts as success.
        try {
          const deleted = await this.#blobStore.delete(row.payload_blob_ref)
          if (deleted) {
            blobsDeleted += 1
          }
        } catch (error) {
          if (!isErrnoNotFound(error)) {
            failedCount += 1
            this.#logger?.error?.({
              event: 'inbound.dead-letter.retention-sweep.delete-error',
              deadLetterId: row.dead_letter_id,
              payloadSha256: row.payload_sha256,
              timestamp: nowIso,
            })
            return
          }
        }

        // Hook for deterministic crash-recovery testing between file deletion and SQLite ref clearing.
        if (options.onBeforeClearDbRef !== undefined) {
          await options.onBeforeClearDbRef({
            deadLetterId: row.dead_letter_id,
            payloadBlobRef: row.payload_blob_ref,
            payloadSha256: row.payload_sha256,
          })
        }

        // Step 2: Clear payload_blob_ref in SQLite while keeping ALL dead-letter metadata intact.
        const result = this.#database.driver.prepare(`
          UPDATE inbound_dead_letter
          SET payload_blob_ref = NULL
          WHERE workspace_id = ? AND epoch = ? AND dead_letter_id = ?
            AND payload_blob_ref = ? AND retain_until <= ?
        `).run(
          row.workspace_id,
          row.epoch,
          row.dead_letter_id,
          row.payload_blob_ref,
          nowIso,
        )
        if (result.changes > 0) {
          dbRefsCleared += 1
          sweptIds.push(row.dead_letter_id)
          sweptHashes.push(row.payload_sha256)
        }
      })
    }

    // Step 3: Sweep unreferenced orphan blob files under the dead-letter prefix.
    let orphansDeleted = 0
    const allDeadLetterBlobs = await this.#blobStore.list(`${INBOUND_DEAD_LETTER_BLOB_PREFIX}/`)
    if (allDeadLetterBlobs.length > 0) {
      const referencedRows = z.array(z.object({ payload_blob_ref: z.string() })).parse(
        this.#database.driver.prepare(`
          SELECT payload_blob_ref
          FROM inbound_dead_letter
          WHERE payload_blob_ref IS NOT NULL
        `).all(),
      )
      const referencedKeys = new Set(referencedRows.map(item => item.payload_blob_ref))
      for (const entry of allDeadLetterBlobs) {
        if (referencedKeys.has(entry.key)) {
          continue
        }
        await this.#withBlobKeyLock(entry.key, async () => {
          const liveRef = this.#database.driver.prepare(`
            SELECT 1 AS referenced
            FROM inbound_dead_letter
            WHERE payload_blob_ref = ?
            LIMIT 1
          `).get(entry.key)
          if (liveRef !== undefined) {
            return
          }
          try {
            const deleted = await this.#blobStore.delete(entry.key)
            if (deleted) {
              orphansDeleted += 1
            }
          } catch (error) {
            if (!isErrnoNotFound(error)) {
              failedCount += 1
            }
          }
        })
      }
    }

    const summary: InboundDeadLetterRetentionSweepResult = {
      sweptCount: dueRows.length,
      blobsDeleted,
      dbRefsCleared,
      orphansDeleted,
      failedCount,
      deadLetterIds: sweptIds,
      payloadSha256s: sweptHashes,
    }

    this.#emitTelemetry({
      event: 'inbound.dead-letter.retention-sweep',
      ...summary,
      timestamp: nowIso,
    })

    return summary
  }
}

/**
 * 将内核入站可靠性事件桥接到 OpenTelemetry span、Prometheus 指标与脱敏结构化日志。
 * 严格遵循零原文原则：仅转发端口键、来源系统、死信编号与报文 SHA-256 哈希。
 */
export function createInboundReliabilityTelemetryObserver(
  telemetry: ClinMeshTelemetry,
): InboundReliabilityTelemetryObserver {
  return (event: InboundReliabilityTelemetryEvent): void => {
    switch (event.event) {
      case 'inbound.message.processed': {
        telemetry.runInboundPipelineSpan(
          {
            portKey: event.portKey,
            sourceSystem: event.sourceSystem,
            stage: 'ingest',
            ...(event.messageIdFingerprint === undefined ? {} : { messageId: event.messageIdFingerprint }),
            ...(event.sourceSequence === undefined ? {} : { sequence: event.sourceSequence }),
            payloadSha256: event.payloadSha256,
            workspaceId: event.workspaceId,
            epoch: event.epoch,
          },
          (recordMeta) => {
            recordMeta({ outcome: event.outcome })
          },
        )
        break
      }
      case 'inbound.dead-letter.enqueued': {
        telemetry.runInboundPipelineSpan(
          {
            portKey: event.portKey,
            sourceSystem: event.sourceSystem,
            stage: 'dead_letter_enqueue',
            ...(event.messageIdFingerprint === undefined ? {} : { messageId: event.messageIdFingerprint }),
            ...(event.sourceSequence === undefined ? {} : { sequence: event.sourceSequence }),
            deadLetterId: event.deadLetterId,
            payloadSha256: event.payloadSha256,
            failureKind: event.failureKind,
            workspaceId: event.workspaceId,
            epoch: event.epoch,
          },
          (recordMeta) => {
            recordMeta({
              outcome: event.isDuplicateFailure ? 'deduplicated' : 'enqueued',
              deadLetterId: event.deadLetterId,
              failureKind: event.failureKind,
            })
          },
        )
        break
      }
      case 'inbound.dead-letter.retried': {
        telemetry.runInboundPipelineSpan(
          {
            portKey: event.portKey,
            sourceSystem: event.sourceSystem,
            stage: 'dead_letter_retry',
            deadLetterId: event.deadLetterId,
            payloadSha256: event.payloadSha256,
            workspaceId: event.workspaceId,
            epoch: event.epoch,
          },
          (recordMeta) => {
            recordMeta({
              outcome: event.outcome,
              deadLetterId: event.deadLetterId,
            })
          },
        )
        break
      }
      case 'inbound.dead-letter.discarded': {
        telemetry.runInboundPipelineSpan(
          {
            portKey: event.portKey,
            sourceSystem: event.sourceSystem,
            stage: 'dead_letter_discard',
            deadLetterId: event.deadLetterId,
            payloadSha256: event.payloadSha256,
            workspaceId: event.workspaceId,
            epoch: event.epoch,
          },
          (recordMeta) => {
            recordMeta({
              outcome: 'discarded',
              deadLetterId: event.deadLetterId,
            })
          },
        )
        break
      }
      case 'inbound.dead-letter.retention-sweep': {
        telemetry.runInboundPipelineSpan(
          {
            portKey: 'all',
            sourceSystem: 'retention-sweeper',
            stage: 'dead_letter_sweep',
          },
          (recordMeta) => {
            recordMeta({
              outcome: event.failedCount > 0 ? 'partial_failure' : 'completed',
              itemCount: event.sweptCount,
            })
          },
        )
        break
      }
      case 'inbound.backfill': {
        telemetry.runInboundPipelineSpan(
          {
            portKey: event.portKey,
            sourceSystem: event.sourceSystem,
            stage: 'backfill',
            workspaceId: event.workspaceId,
            epoch: event.epoch,
          },
          (recordMeta) => {
            recordMeta({
              outcome: event.outcome,
              itemCount: event.processedCount,
            })
          },
        )
        break
      }
      case 'inbound.gap-detected': {
        telemetry.runInboundPipelineSpan(
          {
            portKey: event.portKey,
            sourceSystem: event.sourceSystem,
            stage: 'backfill',
            sequence: event.gapFromSequence,
            workspaceId: event.workspaceId,
            epoch: event.epoch,
          },
          (recordMeta) => {
            recordMeta({
              outcome: 'gap_detected',
              itemCount: Math.max(0, event.gapToSequence - event.gapFromSequence + 1),
            })
          },
        )
        break
      }
      case 'inbound.handshake': {
        telemetry.runInboundPipelineSpan(
          {
            portKey: event.portKey,
            sourceSystem: event.sourceSystem,
            stage: 'heartbeat',
            workspaceId: event.workspaceId,
            epoch: event.epoch,
          },
          (recordMeta) => {
            recordMeta({ outcome: `handshake_${event.subscriptionStatus}` })
          },
        )
        break
      }
      case 'inbound.heartbeat.interrupted': {
        telemetry.runInboundPipelineSpan(
          {
            portKey: event.portKey,
            sourceSystem: event.sourceSystem,
            stage: 'heartbeat',
            workspaceId: event.workspaceId,
            epoch: event.epoch,
          },
          (recordMeta) => {
            recordMeta({ outcome: 'interrupted' })
          },
        )
        break
      }
    }
  }
}
