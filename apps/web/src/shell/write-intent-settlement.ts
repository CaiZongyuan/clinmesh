import type { SessionContext } from '@clinmesh/contracts/his'
import { startSyntheticCaseRequestSchema } from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import { ApiClientError } from './api-client.ts'
import type { IssueDraftOutcome } from './inpatient-issue-draft-settlement.ts'

const targetSchema = z.object({
  profileId: z.string().min(1),
  caseId: z.string().min(1),
  name: z.string().min(1),
}).strict()

const nextSchema = targetSchema.extend({
  profileRevision: z.number().int().positive(),
  caseRevision: z.number().int().positive(),
  activeBriefRevision: z.number().int().positive(),
}).strict()

export const patientLibraryContinuationSchema = z.object({
  current: targetSchema,
  next: nextSchema.nullable(),
  page: z.number().int().positive(),
  search: z.string().max(200),
  hasMore: z.boolean(),
  queueReady: z.boolean(),
}).strict()

export const outpatientStartCommandSchema = z.object({
  operation: z.literal('registration.synthetic-case.start'),
  input: startSyntheticCaseRequestSchema.extend({ caseId: z.string().min(1).max(128) }).strict(),
  continuation: patientLibraryContinuationSchema,
}).strict().refine(command => command.input.caseId === command.continuation.current.caseId)

export type PatientLibraryContinuation = z.infer<typeof patientLibraryContinuationSchema>

/** 已证明原收款成功，但原范围私稿尚未完成可靠清理。 */
export class CollectedMultiChargeDraftUnreadable extends ApiClientError {
  constructor(readonly idempotencyKey: string) {
    super(
      0,
      'INPATIENT_INTENT_STORAGE_UNAVAILABLE',
      'The original collection succeeded; its private draft cannot be read',
    )
  }
}

export class OriginalContinuationUnreadable extends ApiClientError {
  constructor(readonly idempotencyKey: string) {
    super(
      0,
      'INPATIENT_INTENT_STORAGE_UNAVAILABLE',
      'The original operation succeeded; its draft or continuation cannot be read',
    )
  }
}

export function writeIntentStorageError(): ApiClientError {
  return new ApiClientError(0, 'INPATIENT_INTENT_STORAGE_UNAVAILABLE', 'Inpatient intent storage unavailable')
}

export interface WriteIntentCompleteContext {
  readonly command: {
    readonly operation: string
    readonly input: unknown
    readonly [key: string]: unknown
  }
  readonly idempotencyKey: string
  readonly session: SessionContext
  readonly binding: {
    readonly accountId: string
    readonly actor: SessionContext['actor']
  }
  readonly response: unknown
  readonly recovered: boolean
  readonly receiptProven: boolean
  readonly discardUnreadContinuationDraft: boolean
  readonly discardUnreadMultiChargeDraft: boolean
  readonly keepContinuation: boolean
  readonly issueOutcome: IssueDraftOutcome
}

export interface WriteIntentRejectContext {
  readonly command: {
    readonly operation: string
    readonly input: unknown
    readonly [key: string]: unknown
  }
  readonly idempotencyKey: string
  readonly session: SessionContext
  readonly error: ApiClientError
  readonly recovered: boolean
  readonly issueFailure: IssueDraftOutcome
}

export interface WriteIntentSettler {
  readonly id: string
  readonly phase?: 'before-review' | 'after-review'
  readonly onComplete?: (ctx: WriteIntentCompleteContext) => void
  readonly onReject?: (ctx: WriteIntentRejectContext) => void
}

const settlers = new Map<string, WriteIntentSettler>()

/**
 * Registers a feature-owned draft settler for durable write-intent completion/rejection.
 * Keeps `shell/inpatient-write-intent.ts` independent of `features/*`.
 */
export function registerWriteIntentSettler(settler: WriteIntentSettler): void {
  settlers.set(settler.id, settler)
}

export function runWriteIntentCompleteSettlers(
  phase: 'before-review' | 'after-review',
  ctx: WriteIntentCompleteContext,
): void {
  for (const settler of settlers.values()) {
    if ((settler.phase ?? 'before-review') !== phase) continue
    settler.onComplete?.(ctx)
  }
}

export function runWriteIntentRejectSettlers(ctx: WriteIntentRejectContext): void {
  for (const settler of settlers.values()) {
    settler.onReject?.(ctx)
  }
}
