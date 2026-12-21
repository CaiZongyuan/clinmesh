import { PRACTITIONER_ROLE_HEADER, workspaceCursorPosition, workspaceEventFrameSchema, type SessionContext } from '@clinmesh/contracts/his'
import { WEB_BUILD_VERSION_HEADER } from '@clinmesh/contracts/workspace-error'
import type { QueryClient } from '@tanstack/react-query'
import { observeServerBuildVersion } from '../../shell/web-version-sync.ts'

export function careOperationsListQueryKey(actor: SessionContext['actor']) {
  return ['care-operations-work-items', actor.workspaceId, actor.epoch, actor.actorId, actor.practitionerRoleId] as const
}

export function careOperationsClockQueryKey(actor: SessionContext['actor']) {
  return ['care-operations-clock', actor.workspaceId, actor.epoch, actor.actorId, actor.practitionerRoleId] as const
}

export function careOperationsOutreachQueryPrefix(actor: SessionContext['actor']) {
  return ['care-operations-outreach', actor.workspaceId, actor.epoch, actor.actorId, actor.practitionerRoleId] as const
}

export function careOperationsOutreachQueryKey(actor: SessionContext['actor'], workItemId: string) {
  return [...careOperationsOutreachQueryPrefix(actor), workItemId] as const
}

export function subscribeCareOperationsEvents(
  client: QueryClient,
  actor: SessionContext['actor'],
): () => void {
  const role = actor.practitionerRoleId
  if (!role) return () => {}
  const controller = new AbortController()
  const { signal } = controller
  let timer: ReturnType<typeof setTimeout> | undefined
  let cursor: string | undefined
  let delay = 500

  function consume(line: string) {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    const frame = workspaceEventFrameSchema.parse(JSON.parse(trimmed))
    if (frame.type !== 'gap' && cursor && workspaceCursorPosition(frame.cursor) <= workspaceCursorPosition(cursor)) return
    cursor = frame.cursor
    delay = 500
    if (frame.type === 'heartbeat' || frame.type === 'ready') return
    if (frame.type === 'gap') {
      void client.invalidateQueries({ queryKey: careOperationsListQueryKey(actor) })
      void client.invalidateQueries({ queryKey: careOperationsOutreachQueryPrefix(actor) })
      void client.invalidateQueries({ queryKey: careOperationsClockQueryKey(actor) })
      return
    }
    if (frame.type === 'invalidate' && (frame.event.family === 'longitudinal' || frame.event.family === 'clock')) {
      void client.invalidateQueries({ queryKey: careOperationsListQueryKey(actor) })
      if (frame.event.family === 'longitudinal') {
        void client.invalidateQueries({ queryKey: careOperationsOutreachQueryPrefix(actor) })
      }
      if (frame.event.family === 'clock') {
        void client.invalidateQueries({ queryKey: careOperationsClockQueryKey(actor) })
      }
    }
  }

  async function connect() {
    try {
      const headers = new Headers({ [PRACTITIONER_ROLE_HEADER]: role! })
      if (cursor) headers.set('last-event-id', cursor)
      const response = await fetch('/api/his/v1/workspace/events', { headers, signal, credentials: 'same-origin' })
      observeServerBuildVersion(response.headers.get(WEB_BUILD_VERSION_HEADER))
      if ([400, 401, 403, 404].includes(response.status)) return
      if (!response.ok || !response.body) throw new Error('Event stream unavailable')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffered = ''
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read()
          if (done || signal.aborted) break
          const lines = (buffered + decoder.decode(value, { stream: true })).split('\n')
          buffered = lines.pop() ?? ''
          for (const line of lines) consume(line)
          if (buffered.length > 8192) throw new Error('Invalid event frame')
        }
      } finally {
        await reader.cancel()
      }
    } catch {
      // Partial or invalid frame never advances cursor.
    }
    if (!signal.aborted) {
      timer = setTimeout(() => { void connect() }, delay)
      delay = Math.min(delay * 2, 10000)
    }
  }

  void connect()
  return () => {
    clearTimeout(timer)
    controller.abort()
  }
}
