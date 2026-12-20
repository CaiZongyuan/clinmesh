import { z } from 'zod'
import { commandResponseSchema } from './his.ts'
import {
  INBOUND_DEAD_LETTER_FAILURE_KINDS,
  INBOUND_PIPELINE_PORT_KEYS,
  INBOUND_STATUS_SYNC_STATUSES,
  INBOUND_SUBSCRIPTION_STATUSES,
  inboundDeadLetterFailureKindSchema,
  inboundPipelinePortKeySchema,
  inboundStatusSyncStatusSchema,
  inboundSubscriptionStatusSchema,
  type InboundDeadLetterFailureKind,
  type InboundPipelinePortKey,
  type InboundStatusSyncStatus,
  type InboundSubscriptionStatus,
} from './narrow-ports.ts'

export {
  INBOUND_DEAD_LETTER_FAILURE_KINDS,
  INBOUND_PIPELINE_PORT_KEYS,
  INBOUND_STATUS_SYNC_STATUSES,
  INBOUND_SUBSCRIPTION_STATUSES,
  inboundDeadLetterFailureKindSchema,
  inboundPipelinePortKeySchema,
  inboundStatusSyncStatusSchema,
  inboundSubscriptionStatusSchema,
  type InboundDeadLetterFailureKind,
  type InboundPipelinePortKey,
  type InboundStatusSyncStatus,
  type InboundSubscriptionStatus,
}

const nonBlankStringSchema = z.string().trim().min(1)
const isoDatetimeSchema = z.iso.datetime({ offset: true })
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/i, 'Expected 64-character SHA-256 hex digest')

export const INBOUND_BACKFILL_STATUSES = ['idle', 'running', 'failed'] as const
export const inboundBackfillStatusSchema = z.enum(INBOUND_BACKFILL_STATUSES)
export type InboundBackfillStatus = z.infer<typeof inboundBackfillStatusSchema>

export const INBOUND_DEAD_LETTER_STATUSES = ['open', 'retrying', 'resolved', 'discarded'] as const
export const inboundDeadLetterStatusSchema = z.enum(INBOUND_DEAD_LETTER_STATUSES)
export type InboundDeadLetterStatus = z.infer<typeof inboundDeadLetterStatusSchema>

export const INBOUND_DEAD_LETTER_PENDING_STATUSES = ['open', 'retrying'] as const
export const inboundDeadLetterQueueFilterSchema = z.enum([
  'pending',
  'open',
  'retrying',
  'resolved',
  'discarded',
  'all',
])
export type InboundDeadLetterQueueFilter = z.infer<typeof inboundDeadLetterQueueFilterSchema>

export const inboundFeedCursorViewSchema = z.object({
  workspaceId: nonBlankStringSchema,
  epoch: nonBlankStringSchema,
  portKey: inboundPipelinePortKeySchema,
  sourceSystem: nonBlankStringSchema,
  subscriptionStatus: inboundSubscriptionStatusSchema,
  syncStatus: inboundStatusSyncStatusSchema,
  cursorToken: nonBlankStringSchema.nullable(),
  lastSequence: z.number().int().nonnegative().nullable(),
  lastEventAt: isoDatetimeSchema.nullable(),
  lastHeartbeatAt: isoDatetimeSchema.nullable(),
  gapFromSequence: z.number().int().nonnegative().nullable(),
  gapToSequence: z.number().int().nonnegative().nullable(),
  backfillStatus: inboundBackfillStatusSchema,
  backfillStartedAt: isoDatetimeSchema.nullable(),
  lastErrorSummary: z.string().nullable(),
  updatedAt: isoDatetimeSchema,
  pendingDeadLetterCount: z.number().int().nonnegative(),
}).strict()

export type InboundFeedCursorView = z.infer<typeof inboundFeedCursorViewSchema>

export const inboundDeadLetterViewSchema = z.object({
  workspaceId: nonBlankStringSchema,
  epoch: nonBlankStringSchema,
  deadLetterId: nonBlankStringSchema,
  portKey: inboundPipelinePortKeySchema,
  sourceSystem: nonBlankStringSchema,
  sourceMessageId: z.string().nullable(),
  sourceSequence: z.number().int().nonnegative().nullable(),
  failureKind: inboundDeadLetterFailureKindSchema,
  failureSummary: nonBlankStringSchema,
  payloadSha256: sha256HexSchema,
  hasPayloadBlob: z.boolean(),
  retainUntil: isoDatetimeSchema,
  status: inboundDeadLetterStatusSchema,
  attemptCount: z.number().int().positive(),
  firstFailedAt: isoDatetimeSchema,
  lastFailedAt: isoDatetimeSchema,
  resolvedAt: isoDatetimeSchema.nullable(),
  resolvedByActorId: z.string().nullable(),
  resolutionNote: z.string().nullable(),
}).strict()

export type InboundDeadLetterView = z.infer<typeof inboundDeadLetterViewSchema>

export const inboundSourcesListInputSchema = z.object({
  portKey: inboundPipelinePortKeySchema.optional(),
  sourceSystem: nonBlankStringSchema.optional(),
}).strict()

export type InboundSourcesListInput = z.infer<typeof inboundSourcesListInputSchema>

export const inboundSourcesListResponseSchema = z.object({
  items: z.array(inboundFeedCursorViewSchema),
  portSyncStatuses: z.partialRecord(inboundPipelinePortKeySchema, inboundStatusSyncStatusSchema),
}).strict()

export type InboundSourcesListResponse = z.infer<typeof inboundSourcesListResponseSchema>

export const inboundDeadLettersListInputSchema = z.object({
  portKey: inboundPipelinePortKeySchema.optional(),
  sourceSystem: nonBlankStringSchema.optional(),
  status: inboundDeadLetterQueueFilterSchema.default('pending'),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0),
}).strict()

export type InboundDeadLettersListInput = z.infer<typeof inboundDeadLettersListInputSchema>

export const inboundDeadLettersListResponseSchema = z.object({
  items: z.array(inboundDeadLetterViewSchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(200),
  offset: z.number().int().min(0),
}).strict()

export type InboundDeadLettersListResponse = z.infer<typeof inboundDeadLettersListResponseSchema>

export const inboundBackfillTriggerInputSchema = z.object({
  portKey: inboundPipelinePortKeySchema,
  sourceSystem: nonBlankStringSchema,
  fromSequence: z.number().int().nonnegative().optional(),
  toSequence: z.number().int().nonnegative().optional(),
  sourceId: nonBlankStringSchema.optional(),
  reason: z.string().trim().min(1).max(500).optional(),
}).strict().refine(
  input => (input.fromSequence === undefined) === (input.toSequence === undefined),
  { message: 'fromSequence and toSequence must be provided together' },
).refine(
  input => input.fromSequence === undefined
    || input.toSequence === undefined
    || input.fromSequence <= input.toSequence,
  { message: 'fromSequence must be less than or equal to toSequence' },
)

export type InboundBackfillTriggerInput = z.infer<typeof inboundBackfillTriggerInputSchema>

export const inboundBackfillTriggerRequestSchema = z.object({
  input: inboundBackfillTriggerInputSchema,
}).strict()

export const inboundBackfillTriggerDataSchema = z.object({
  portKey: inboundPipelinePortKeySchema,
  sourceSystem: nonBlankStringSchema,
  mode: z.enum(['sequence-range', 'fetch-by-id', 'catch-up']),
  outcome: z.enum(['completed', 'failed']),
  processedCount: z.number().int().nonnegative(),
  deadLetteredCount: z.number().int().nonnegative(),
  duplicateOrStaleCount: z.number().int().nonnegative(),
  cursor: inboundFeedCursorViewSchema,
  errorSummary: z.string().optional(),
}).strict()

export type InboundBackfillTriggerData = z.infer<typeof inboundBackfillTriggerDataSchema>

export const inboundBackfillTriggerResponseSchema = commandResponseSchema(
  inboundBackfillTriggerDataSchema,
)

export const inboundDeadLetterRetryBodyInputSchema = z.object({
  sourceId: nonBlankStringSchema.optional(),
  note: z.string().trim().min(1).max(500).optional(),
}).strict()

export const inboundDeadLetterRetryRequestSchema = z.object({
  input: inboundDeadLetterRetryBodyInputSchema,
}).strict()

export const inboundDeadLetterRetryInputSchema = inboundDeadLetterRetryBodyInputSchema.extend({
  deadLetterId: nonBlankStringSchema,
}).strict()

export type InboundDeadLetterRetryInput = z.infer<typeof inboundDeadLetterRetryInputSchema>

export const inboundDeadLetterRetryDataSchema = z.object({
  deadLetter: inboundDeadLetterViewSchema,
  outcome: z.enum(['resolved', 'requeued']),
  recoverySource: z.enum(['blob', 'fetch-by-id', 'sequence-backfill', 'unavailable']),
  failureKind: inboundDeadLetterFailureKindSchema.optional(),
  failureSummary: z.string().optional(),
}).strict()

export type InboundDeadLetterRetryData = z.infer<typeof inboundDeadLetterRetryDataSchema>

export const inboundDeadLetterRetryResponseSchema = commandResponseSchema(
  inboundDeadLetterRetryDataSchema,
)

export const inboundDeadLetterDiscardBodyInputSchema = z.object({
  resolutionNote: z.string().trim().min(1).max(500),
}).strict()

export const inboundDeadLetterDiscardRequestSchema = z.object({
  input: inboundDeadLetterDiscardBodyInputSchema,
}).strict()

export const inboundDeadLetterDiscardInputSchema = inboundDeadLetterDiscardBodyInputSchema.extend({
  deadLetterId: nonBlankStringSchema,
}).strict()

export type InboundDeadLetterDiscardInput = z.infer<typeof inboundDeadLetterDiscardInputSchema>

export const inboundDeadLetterDiscardDataSchema = z.object({
  deadLetter: inboundDeadLetterViewSchema,
}).strict()

export type InboundDeadLetterDiscardData = z.infer<typeof inboundDeadLetterDiscardDataSchema>

export const inboundDeadLetterDiscardResponseSchema = commandResponseSchema(
  inboundDeadLetterDiscardDataSchema,
)
