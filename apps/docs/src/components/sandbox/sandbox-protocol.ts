export const SANDBOX_PROTOCOL_CHANNEL = 'clinmesh-live-sandbox-v1' as const

export type SandboxColorMode = 'light' | 'dark'

export type ParentToSandboxMessage =
  | {
      readonly channel: typeof SANDBOX_PROTOCOL_CHANNEL
      readonly type: 'navigate'
      readonly route: string
    }
  | {
      readonly channel: typeof SANDBOX_PROTOCOL_CHANNEL
      readonly type: 'set-mode'
      readonly mode: SandboxColorMode
    }
  | {
      readonly channel: typeof SANDBOX_PROTOCOL_CHANNEL
      readonly type: 'autoplay'
      readonly action: 'start' | 'stop'
    }

export type SandboxToParentMessage =
  | {
      readonly channel: typeof SANDBOX_PROTOCOL_CHANNEL
      readonly type: 'ready'
      readonly route: string
      readonly playing: boolean
    }
  | {
      readonly channel: typeof SANDBOX_PROTOCOL_CHANNEL
      readonly type: 'route-change'
      readonly route: string
    }
  | {
      readonly channel: typeof SANDBOX_PROTOCOL_CHANNEL
      readonly type: 'autoplay-state'
      readonly playing: boolean
    }

export const SANDBOX_ALLOWED_ROUTES = [
  '/chat',
  '/consultation',
  '/agents',
  '/research',
  '/settings',
  '/settings/models',
] as const

export type SandboxAllowedRoute = (typeof SANDBOX_ALLOWED_ROUTES)[number]

const SANDBOX_ALLOWED_ROUTE_SET: ReadonlySet<string> = new Set(SANDBOX_ALLOWED_ROUTES)

export function sanitizeSandboxRoute(raw: string | null | undefined): SandboxAllowedRoute {
  if (!raw) return '/chat'
  const trimmed = raw.trim()
  if (trimmed.length === 0 || !trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return '/chat'
  }
  if (/[\\?#%\0\r\n\t]/.test(trimmed) || trimmed.includes('..')) {
    return '/chat'
  }
  const normalized = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
  if (SANDBOX_ALLOWED_ROUTE_SET.has(normalized)) {
    return normalized as SandboxAllowedRoute
  }
  return '/chat'
}

export function isSandboxToParentMessage(data: unknown): data is SandboxToParentMessage {
  if (typeof data !== 'object' || data === null) return false
  const record = data as Record<string, unknown>
  if (record.channel !== SANDBOX_PROTOCOL_CHANNEL) return false
  return record.type === 'ready' || record.type === 'route-change' || record.type === 'autoplay-state'
}

export function isParentToSandboxMessage(data: unknown): data is ParentToSandboxMessage {
  if (typeof data !== 'object' || data === null) return false
  const record = data as Record<string, unknown>
  if (record.channel !== SANDBOX_PROTOCOL_CHANNEL) return false
  return record.type === 'navigate' || record.type === 'set-mode' || record.type === 'autoplay'
}
