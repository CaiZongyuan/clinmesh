import type { SessionContext } from '@clinmesh/contracts/his'
import { useSyncExternalStore } from 'react'
import { registerSignOutCleanup } from './sign-out-cleanup.ts'

export interface MedicalSpatialWorkbenchHandoffTarget {
  readonly nonce: number
  readonly sessionScopeKey: string | null
  readonly projectId: string
  readonly volumeRef: string
  readonly title: string
  readonly alreadyImported: boolean
}

let pendingTarget: MedicalSpatialWorkbenchHandoffTarget | null = null
let nextNonce = 1
let hostSessionScopeKey: string | null = null
let hostNavigateToImaging: (() => void) | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) {
    listener()
  }
}

export function getMedicalSpatialSessionScopeKey(session: SessionContext | undefined): string | null {
  if (session === undefined) return null
  return [
    session.user.id,
    session.actor.workspaceId,
    session.actor.epoch,
    session.actor.actorId,
    session.actor.practitionerRoleId ?? session.actor.roleCode,
  ].join('::')
}

export function clearPendingMedicalSpatialHandoff(): void {
  if (pendingTarget === null) return
  pendingTarget = null
  emit()
}

registerSignOutCleanup(clearPendingMedicalSpatialHandoff, { priority: 'before' })

export function syncMedicalSpatialHandoffHost(
  sessionScopeKey: string | null,
  navigateToImaging: (() => void) | null,
): void {
  const scopeChanged = hostSessionScopeKey !== sessionScopeKey
  hostSessionScopeKey = sessionScopeKey
  hostNavigateToImaging = navigateToImaging
  if (scopeChanged && pendingTarget !== null && pendingTarget.sessionScopeKey !== sessionScopeKey) {
    pendingTarget = null
    emit()
  }
}

export function openMedicalSpatialWorkbenchWithHandoff(target: {
  readonly projectId: string
  readonly volumeRef: string
  readonly title: string
  readonly alreadyImported: boolean
  readonly sessionScopeKey?: string | null | undefined
}): void {
  pendingTarget = {
    nonce: nextNonce++,
    sessionScopeKey: target.sessionScopeKey === undefined ? hostSessionScopeKey : target.sessionScopeKey,
    projectId: target.projectId,
    volumeRef: target.volumeRef,
    title: target.title,
    alreadyImported: target.alreadyImported,
  }
  emit()
  hostNavigateToImaging?.()
}

export function consumePendingMedicalSpatialHandoff(nonce: number): void {
  if (pendingTarget === null || pendingTarget.nonce !== nonce) return
  pendingTarget = null
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): MedicalSpatialWorkbenchHandoffTarget | null {
  return pendingTarget
}

export function usePendingMedicalSpatialHandoff(
  expectedSessionScopeKey: string | null,
): MedicalSpatialWorkbenchHandoffTarget | null {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  if (current === null) return null
  if (current.sessionScopeKey !== null && current.sessionScopeKey !== expectedSessionScopeKey) {
    return null
  }
  return current
}
