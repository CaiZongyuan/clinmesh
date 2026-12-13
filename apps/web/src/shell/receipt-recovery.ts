import type { SessionContext } from '@clinmesh/contracts/his'
import { useSyncExternalStore } from 'react'
import { inpatientIntentBinding } from './inpatient-intent-storage.ts'

const recoveries = new Map<symbol, string>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function trackReceiptRecovery(scope: string) {
  const recovery = Symbol()
  recoveries.set(recovery, scope)
  for (const listener of listeners) listener()
  return () => {
    if (recoveries.delete(recovery)) for (const listener of listeners) listener()
  }
}

export function useInpatientReceiptRecoveryPending(session?: SessionContext): boolean {
  const scope = session === undefined ? undefined : JSON.stringify(inpatientIntentBinding(session))
  return useSyncExternalStore(subscribe, () => scope !== undefined && [...recoveries.values()].includes(scope), () => false)
}
