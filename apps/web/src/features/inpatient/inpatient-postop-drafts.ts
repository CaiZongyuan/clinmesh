import { IssueDraftUnreadable } from '../../shell/inpatient-issue-draft-settlement.ts'
import { registerSignOutCleanup, workspaceDraftPrefixes } from '../../shell/sign-out-cleanup.ts'
import { OriginalContinuationUnreadable, registerWriteIntentSettler, writeIntentStorageError } from '../../shell/write-intent-settlement.ts'
import { z } from 'zod'
import { sessionContextSchema, type SessionContext } from '@clinmesh/contracts/his'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import {
  inpatientFullClinicalResponseSchema,
} from '@clinmesh/contracts/inpatient-clinical'
import {
  inpatientInvestigationResponseSchema,
} from '@clinmesh/contracts/inpatient-investigations'
import {
  orderSetTemplateIdSchema,
} from '@clinmesh/contracts/order-set-templates'
import { createDraftDiscard } from '../../shell/draft-discard.ts'
import {
  notifyIssueDraftSettled,
  readIssueDraftForSettlement,
  type IssueDraftOutcome,
} from '../../shell/inpatient-issue-draft-settlement.ts'
import {
  investigationAttemptSchema,
  investigationDraftRowSchema,
} from '../diagnostics/index.ts'
import {
  orderAttemptSchema,
  orderDraftRowSchema,
} from '../pharmacy/index.ts'

export const postopDraftPrefix = workspaceDraftPrefixes.postop
const discard = createDraftDiscard(postopDraftPrefix)
export const postopOrderLimit = 20
export const postopInvestigationLimit = 20

export const postopDraftSchema = z.object({
  templateId: orderSetTemplateIdSchema.optional(),
  templateFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  orders: z.array(orderDraftRowSchema).max(postopOrderLimit),
  investigations: z.array(investigationDraftRowSchema).max(postopInvestigationLimit),
  successes: z.array(z.object({
    id: z.uuid(),
    kind: z.enum(['order', 'investigation']),
    display: z.string(),
  }).strict()).max(postopOrderLimit + postopInvestigationLimit),
}).strict()

export type PostopDraft = z.infer<typeof postopDraftSchema>

export function emptyPostopDraft(): PostopDraft {
  return { orders: [], investigations: [], successes: [] }
}

export function postopDraftKey(
  session: SessionContext,
  admission: Pick<InpatientAdmission, 'id' | 'patientId'>,
  surgeryExecutionId: string,
): string {
  return postopDraftPrefix + encodeURIComponent(JSON.stringify([
    session.user.id,
    session.actor,
    admission.patientId,
    admission.id,
    surgeryExecutionId,
  ]))
}

export function clearPostopDrafts(): void {
  discard.clear()
}

export function readPostopDraft(key: string, admissionId: string): PostopDraft {
  const raw = discard.read(key)
  const draft = raw === null ? emptyPostopDraft() : postopDraftSchema.parse(JSON.parse(raw))
  if (
    draft.orders.some(row => row.attempt && row.attempt.input.admissionId !== admissionId)
    || draft.investigations.some(row => row.attempt && row.attempt.input.admissionId !== admissionId)
  ) {
    throw new Error('Postop draft admission mismatch')
  }
  return draft
}

const postopScopeSchema = z.tuple([
  z.string().min(1),
  sessionContextSchema.shape.actor.strict(),
  z.string().min(1),
  z.string().min(1),
  z.string().min(1),
])

function postopKeysForAdmission(session: SessionContext, admissionId: string): string[] {
  const prefix = postopDraftPrefix
  const expectedActor = JSON.stringify(sessionContextSchema.shape.actor.parse(session.actor))
  return Object.keys(sessionStorage).filter(key => {
    if (!key.startsWith(prefix)) return false
    try {
      const [account, actor, , admission] = postopScopeSchema.parse(JSON.parse(decodeURIComponent(key.slice(prefix.length))))
      return account === session.user.id
        && admission === admissionId
        && JSON.stringify(actor) === expectedActor
    } catch {
      return false
    }
  })
}

export function readLegacyPostopDrafts(session: SessionContext, admission: Pick<InpatientAdmission, 'id' | 'patientId'>) {
  const invalidKeys: string[] = []
  const drafts = postopKeysForAdmission(session, admission.id).flatMap(key => {
    const scope = postopScopeSchema.parse(JSON.parse(decodeURIComponent(key.slice(postopDraftPrefix.length))))
    if (scope[2] !== admission.patientId) return []
    try {
      const draft = readPostopDraft(key, admission.id)
      return [{ key, draft: { ...draft, orders: draft.orders.map(row => ({ ...row, surgeryExecutionId: row.surgeryExecutionId ?? scope[4] })), investigations: draft.investigations.map(row => ({ ...row, surgeryExecutionId: row.surgeryExecutionId ?? scope[4] })) } }]
    } catch { invalidKeys.push(key); return [] }
  })
  return { drafts, invalidKeys }
}

/** 先持久消费原术后医嘱/检查行，再解除共享写意图；同键重读可安全重复。 */
export function settlePostopAttempt(
  operation: 'inpatient.order.issue' | 'inpatient.investigation.issue',
  input: unknown,
  idempotencyKey: string,
  session: SessionContext,
  outcome: IssueDraftOutcome,
): void {
  const isOrder = operation === 'inpatient.order.issue'
  const parsedOrder = isOrder ? orderAttemptSchema.parse({ input, idempotencyKey }) : undefined
  const parsedInv = isOrder ? undefined : investigationAttemptSchema.parse({ input, idempotencyKey })
  const admissionId = parsedOrder ? parsedOrder.input.admissionId : parsedInv!.input.admissionId
  if ('response' in outcome) {
    const responseAdmissionId = isOrder
      ? inpatientFullClinicalResponseSchema.parse(outcome.response).data.admissionId
      : inpatientInvestigationResponseSchema.parse(outcome.response).data.admissionId
    if (responseAdmissionId !== admissionId) throw new Error('Postop issue response admission changed')
  }
  discard.ensureCleared()
  const keys = postopKeysForAdmission(session, admissionId)
  for (const key of keys) {
    const draft = readIssueDraftForSettlement(keys, key, outcome, () => readPostopDraft(key, admissionId))
    if (!draft) continue
    if (isOrder && parsedOrder) {
      const row = draft.orders.find(item => item.attempt?.idempotencyKey === idempotencyKey)
      if (!row) continue
      if (JSON.stringify(row.attempt) !== JSON.stringify(parsedOrder)) {
        throw new Error('Postop order draft does not match the original command')
      }
      const next = postopDraftSchema.parse(
        'failure' in outcome
          ? {
              ...draft,
              orders: draft.orders.map(item =>
                item.id === row.id ? { ...item, attempt: undefined, error: outcome.failure } : item),
            }
          : {
              ...draft,
              orders: draft.orders.filter(item => item.id !== row.id),
              successes: [...draft.successes, { id: row.id, kind: 'order' as const, display: row.pick.item.display }]
                .slice(-(postopOrderLimit + postopInvestigationLimit)),
            },
      )
      discard.ensureCleared()
      sessionStorage.setItem(key, JSON.stringify(next))
      notifyIssueDraftSettled(key)
      return
    }
    if (!isOrder && parsedInv) {
      const row = draft.investigations.find(item => item.attempt?.idempotencyKey === idempotencyKey)
      if (!row) continue
      if (JSON.stringify(row.attempt) !== JSON.stringify(parsedInv)) {
        throw new Error('Postop investigation draft does not match the original command')
      }
      const next = postopDraftSchema.parse(
        'failure' in outcome
          ? {
              ...draft,
              investigations: draft.investigations.map(item =>
                item.id === row.id ? { ...item, attempt: undefined, error: outcome.failure } : item),
            }
          : {
              ...draft,
              investigations: draft.investigations.filter(item => item.id !== row.id),
              successes: [...draft.successes, { id: row.id, kind: 'investigation' as const, display: row.item.display }]
                .slice(-(postopOrderLimit + postopInvestigationLimit)),
            },
      )
      discard.ensureCleared()
      sessionStorage.setItem(key, JSON.stringify(next))
      notifyIssueDraftSettled(key)
      return
    }
  }
}
registerSignOutCleanup(clearPostopDrafts)
registerWriteIntentSettler({
  id: 'inpatient-postop-drafts',
  onComplete(ctx) {
    if (ctx.command.operation !== 'inpatient.order.issue' && ctx.command.operation !== 'inpatient.investigation.issue') return
    try { settlePostopAttempt(ctx.command.operation, ctx.command.input, ctx.idempotencyKey, ctx.session, ctx.issueOutcome) }
    catch (error) {
      if (error instanceof IssueDraftUnreadable) throw new OriginalContinuationUnreadable(ctx.idempotencyKey)
      throw writeIntentStorageError()
    }
  },
  onReject(ctx) {
    if (ctx.command.operation !== 'inpatient.order.issue' && ctx.command.operation !== 'inpatient.investigation.issue') return
    try { settlePostopAttempt(ctx.command.operation, ctx.command.input, ctx.idempotencyKey, ctx.session, ctx.issueFailure) }
    catch (error) {
      if (error instanceof IssueDraftUnreadable) throw new OriginalContinuationUnreadable(ctx.idempotencyKey)
      throw writeIntentStorageError()
    }
  },
})
