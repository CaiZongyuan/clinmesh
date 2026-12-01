/**
 * Zero-dependency in-memory RouterHistory compatible with `@tanstack/react-router` / `@tanstack/history`.
 * Keeps `WebApp` routing isolated inside the `/sandbox/` iframe without mutating `window.location.pathname`.
 */

const STATE_INDEX_KEY = '__TSR_index'

export interface SandboxHistoryState {
  key?: string
  __TSR_key?: string
  [STATE_INDEX_KEY]: number
  [extra: string]: unknown
}

export interface SandboxHistoryLocation {
  href: string
  pathname: string
  search: string
  hash: string
  state: SandboxHistoryState
}

export interface SandboxHistoryAction {
  type: 'PUSH' | 'REPLACE' | 'FORWARD' | 'BACK' | 'GO'
  index?: number
}

export type SandboxHistorySubscriber = (args: {
  location: SandboxHistoryLocation
  action: SandboxHistoryAction
}) => void

export interface SandboxNavigationBlocker {
  blockerFn: (args: {
    currentLocation: SandboxHistoryLocation
    nextLocation: SandboxHistoryLocation
    action: 'PUSH' | 'REPLACE' | 'FORWARD' | 'BACK' | 'GO'
  }) => boolean | Promise<boolean>
  enableBeforeUnload?: (() => boolean) | boolean
}

export interface SandboxMemoryHistory {
  readonly location: SandboxHistoryLocation
  readonly length: number
  readonly subscribers: Set<SandboxHistorySubscriber>
  subscribe: (cb: SandboxHistorySubscriber) => () => void
  push: (path: string, state?: Record<string, unknown>, navigateOpts?: { ignoreBlocker?: boolean }) => void
  replace: (path: string, state?: Record<string, unknown>, navigateOpts?: { ignoreBlocker?: boolean }) => void
  go: (index: number, navigateOpts?: { ignoreBlocker?: boolean }) => void
  back: (navigateOpts?: { ignoreBlocker?: boolean }) => void
  forward: (navigateOpts?: { ignoreBlocker?: boolean }) => void
  canGoBack: () => boolean
  createHref: (str: string) => string
  block: (blocker: SandboxNavigationBlocker) => () => void
  flush: () => void
  destroy: () => void
  notify: (action: SandboxHistoryAction) => void
}

function createRandomKey(): string {
  return (Math.random() + 1).toString(36).slice(2, 9)
}

function sanitizePath(path: string): string {
  let sanitized = ''
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i)
    if (code >= 0x20 && code !== 0x7f) sanitized += path[i]
  }
  if (sanitized.startsWith('//')) {
    return `/${sanitized.replace(/^\/+/, '')}`
  }
  return sanitized.length > 0 ? sanitized : '/'
}

function assignKeyAndIndex(index: number, rawState?: Record<string, unknown>): SandboxHistoryState {
  const key = createRandomKey()
  return {
    ...rawState,
    key,
    __TSR_key: key,
    [STATE_INDEX_KEY]: index,
  }
}

function parseHref(href: string, state?: SandboxHistoryState): SandboxHistoryLocation {
  const sanitizedHref = sanitizePath(href)
  const hashIndex = sanitizedHref.indexOf('#')
  const searchIndex = sanitizedHref.indexOf('?')
  const pathEnd = hashIndex > 0
    ? (searchIndex > 0 ? Math.min(hashIndex, searchIndex) : hashIndex)
    : (searchIndex > 0 ? searchIndex : sanitizedHref.length)
  const pathname = sanitizedHref.slice(0, pathEnd) || '/'
  const hash = hashIndex > -1 ? sanitizedHref.slice(hashIndex) : ''
  const search = searchIndex > -1 ? sanitizedHref.slice(searchIndex, hashIndex === -1 ? undefined : hashIndex) : ''
  const resolvedState = state ?? assignKeyAndIndex(0)

  return {
    href: sanitizedHref,
    pathname,
    search,
    hash,
    state: resolvedState,
  }
}

export function createSandboxMemoryHistory(initialEntries: readonly string[] = ['/chat']): SandboxMemoryHistory {
  const entries = initialEntries.length > 0 ? [...initialEntries] : ['/chat']
  let index = entries.length - 1
  const states: SandboxHistoryState[] = entries.map((_entry, i) => assignKeyAndIndex(i))
  let blockers: SandboxNavigationBlocker[] = []
  const subscribers = new Set<SandboxHistorySubscriber>()

  const getLocation = (): SandboxHistoryLocation => parseHref(entries[index] ?? '/chat', states[index])
  let location = getLocation()

  const notify = (action: SandboxHistoryAction): void => {
    location = getLocation()
    for (const subscriber of subscribers) {
      subscriber({ location, action })
    }
  }

  return {
    get location() {
      return location
    },
    get length() {
      return entries.length
    },
    subscribers,
    subscribe(cb) {
      subscribers.add(cb)
      return () => {
        subscribers.delete(cb)
      }
    },
    push(path, state) {
      const currentIndex = location.state[STATE_INDEX_KEY]
      const nextState = assignKeyAndIndex(currentIndex + 1, state)
      if (index < entries.length - 1) {
        entries.splice(index + 1)
        states.splice(index + 1)
      }
      entries.push(sanitizePath(path))
      states.push(nextState)
      index = Math.max(entries.length - 1, 0)
      notify({ type: 'PUSH' })
    },
    replace(path, state) {
      const currentIndex = location.state[STATE_INDEX_KEY]
      const nextState = assignKeyAndIndex(currentIndex, state)
      entries[index] = sanitizePath(path)
      states[index] = nextState
      notify({ type: 'REPLACE' })
    },
    go(delta) {
      index = Math.min(Math.max(index + delta, 0), entries.length - 1)
      notify({ type: 'GO', index: delta })
    },
    back() {
      index = Math.max(index - 1, 0)
      notify({ type: 'BACK' })
    },
    forward() {
      index = Math.min(index + 1, entries.length - 1)
      notify({ type: 'FORWARD' })
    },
    canGoBack() {
      return location.state[STATE_INDEX_KEY] !== 0
    },
    createHref(str) {
      return str
    },
    block(blocker) {
      blockers = [...blockers, blocker]
      return () => {
        blockers = blockers.filter(item => item !== blocker)
      }
    },
    flush() {},
    destroy() {
      subscribers.clear()
      blockers = []
    },
    notify,
  }
}
