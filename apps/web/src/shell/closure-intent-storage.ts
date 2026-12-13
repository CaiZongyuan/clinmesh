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

export function pendingClosureActions(session: SessionContext) {
  const prefix = inpatientIntentKey(inpatientIntentBinding(session)) + ':closure:'
  const actions: z.infer<typeof pendingAction>[] = []
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i)
      if (!key?.startsWith(prefix)) continue
      try {
        const intent = pendingAction.parse(JSON.parse(sessionStorage.getItem(key) ?? 'null'))
        const { patientId, closureId } = intent.closureScope
        if (intentKey(intent.binding, intent.closureScope) === key
          && intent.command.input.patientId === patientId && intent.command.input.closureId === closureId) actions.push(intent)
      } catch { /* A damaged record must not shadow the other original receipts. */ }
    }
  } catch { return [] }
  return actions
}
