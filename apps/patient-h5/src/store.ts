import { useSyncExternalStore, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'

export interface Cell<T> {
  get value(): T
  set value(next: T)
  subscribe(listener: () => void): () => void
}

export function createCell<T>(initial: T): Cell<T> {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    get value() {
      return current
    },
    set value(next: T) {
      if (Object.is(current, next)) return
      current = next
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function useCell<T>(cell: Cell<T>): T {
  return useSyncExternalStore(cell.subscribe, () => cell.value, () => cell.value)
}

const roots = new WeakMap<HTMLElement, Root>()

export function renderTree(node: ReactNode, container: HTMLElement): void {
  if (node === null) {
    const existing = roots.get(container)
    if (existing) existing.render(null)
    return
  }
  let root = roots.get(container)
  if (!root) {
    root = createRoot(container)
    roots.set(container, root)
  }
  root.render(node)
}

export function unmountTree(container: HTMLElement): void {
  const existing = roots.get(container)
  if (existing) {
    existing.unmount()
    roots.delete(container)
  }
}
