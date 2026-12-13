import type { SessionContext } from '@clinmesh/contracts/his'
import { actionOperations } from '@clinmesh/contracts/longitudinal-care'
import { z } from 'zod'
import { inpatientIntentBinding, inpatientIntentBindingSchema as bindingSchema, inpatientIntentKey } from './inpatient-intent-storage.ts'

const actionScope = z.object({ patientId: z.string().min(1), closureId: z.string().min(1) }).strict()
export const closureScopeSchema = z.union([
  z.object({ patientId: z.string().min(1), encounterId: z.string().min(1) }).strict(),
  actionScope,
])

export function intentKey(binding: z.infer<typeof bindingSchema>, closureScope?: z.infer<typeof closureScopeSchema>) {
  return inpatientIntentKey(binding) + (closureScope ? `:closure:${encodeURIComponent(JSON.stringify(closureScopeSchema.parse(closureScope)))}` : '')
}

export const closureActionCommandSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('longitudinal.action.edit'), input: actionOperations.edit }).strict(),
  z.object({ operation: z.literal('longitudinal.action.preview'), input: actionOperations.preview }).strict(),
  z.object({ operation: z.literal('longitudinal.action.apply'), input: actionOperations.apply }).strict(),
])
const pendingAction = z.object({ version: z.literal(1), binding: bindingSchema, closureScope: actionScope,
  idempotencyKey: z.uuid(), command: closureActionCommandSchema }).strict()

export function hasPendingClosureAction(session: SessionContext, patientId: string, closureId: string) {
  const key = intentKey(inpatientIntentBinding(session), { patientId, closureId })
  try {
    const raw = sessionStorage.getItem(key)
    if (raw === null) return false
    const intent = pendingAction.parse(JSON.parse(raw))
    return intentKey(intent.binding, intent.closureScope) === key
      && intent.command.input.patientId === patientId && intent.command.input.closureId === closureId
  } catch { return false }
}
