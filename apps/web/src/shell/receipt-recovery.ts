import type { SessionContext } from '@clinmesh/contracts/his'
import { useSyncExternalStore } from 'react'
import { inpatientIntentBindingSchema } from './inpatient-intent-storage.ts'

const recoveries = new Map<symbol, string>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function trackReceiptRecovery(recovery: symbol, scope: string | undefined) {
  if (scope === undefined) recoveries.delete(recovery)
  else recoveries.set(recovery, scope)
  for (const listener of listeners) listener()
}

export function useInpatientReceiptRecoveryPending(session?: SessionContext): boolean {
  const scope = session === undefined ? undefined : JSON.stringify(inpatientIntentBindingSchema.parse({ accountId: session.user.id, actor: session.actor }))
  return useSyncExternalStore(subscribe, () => scope !== undefined && [...recoveries.values()].includes(scope), () => false)
}
