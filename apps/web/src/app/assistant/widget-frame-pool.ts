import { useSyncExternalStore } from 'react'

export const MAX_ACTIVE_INLINE_WIDGET_FRAMES = 3

const activeInlineIds: string[] = []
const listeners = new Set<() => void>()
let snapshotIds: readonly string[] = []

function emitChange(): void {
  snapshotIds = [...activeInlineIds]
  for (const listener of listeners) {
    listener()
  }
}

export function acquireInlineWidgetFrameSlot(id: string): void {
  const existingIdx = activeInlineIds.indexOf(id)
  if (existingIdx >= 0) {
    // Move to most-recently-used tail
    if (existingIdx !== activeInlineIds.length - 1) {
      activeInlineIds.splice(existingIdx, 1)
      activeInlineIds.push(id)
      emitChange()
    }
    return
  }
  activeInlineIds.push(id)
  while (activeInlineIds.length > MAX_ACTIVE_INLINE_WIDGET_FRAMES) {
    activeInlineIds.shift()
  }
  emitChange()
}

export function releaseInlineWidgetFrameSlot(id: string): void {
  const idx = activeInlineIds.indexOf(id)
  if (idx < 0) return
  activeInlineIds.splice(idx, 1)
  emitChange()
}

export function resetInlineWidgetFramePoolForTest(): void {
  activeInlineIds.length = 0
  emitChange()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): readonly string[] {
  return snapshotIds
}

export function useIsInlineWidgetFrameActive(id: string): boolean {
  const ids = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return ids.includes(id)
}
