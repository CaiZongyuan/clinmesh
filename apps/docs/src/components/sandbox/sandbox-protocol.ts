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

export function sanitizeSandboxRoute(raw: string | null | undefined): string {
  if (!raw) return '/chat'
  const trimmed = raw.trim()
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/chat'
  return trimmed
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
