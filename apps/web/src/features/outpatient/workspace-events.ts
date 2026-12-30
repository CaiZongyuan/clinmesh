import { workspaceClockQueryKey } from '../../shell/api-client.ts'
import { observeServerBuildVersion } from '../../shell/web-version-sync.ts'
import { PRACTITIONER_ROLE_HEADER, workspaceCursorPosition, workspaceEventFrameSchema, type SessionContext } from '@clinmesh/contracts/his'
import { WEB_BUILD_VERSION_HEADER } from '@clinmesh/contracts/workspace-error'
import type { QueryClient } from '@tanstack/react-query'
import { invalidateReportedFactQueries } from '../cds/index.ts'
import { clinicalProposalQueryKeys } from '../clinical-proposal/index.ts'
import { encounterReviewQueryKey } from './encounter-review-store.ts'

export function completedDownstreamKey(userId: string, actor: SessionContext['actor'], caseId: string) {
  return ['completed-downstream', userId, actor, caseId] as const
}

export function subscribeDoctorEvents(
  client: QueryClient,
  userId: string,
  actor: SessionContext['actor'],
  getActiveCaseId: () => string | undefined,
) {
  const role = actor.practitionerRoleId
  const scope = [actor.workspaceId, actor.epoch, actor.actorId, role]
  if (!role) return () => {}
  const controller = new AbortController()
  const { signal } = controller
  let timer: ReturnType<typeof setTimeout> | undefined
  let cursor: string | undefined
  let delay = 500

  function consume(line: string) {
    const frame = workspaceEventFrameSchema.parse(JSON.parse(line))
    if (frame.type !== 'gap' && cursor && workspaceCursorPosition(frame.cursor) <= workspaceCursorPosition(cursor)) return
    cursor = frame.cursor
    delay = 500
    if (frame.type === 'heartbeat') return
    const isClockEvent = frame.type === 'invalidate' && frame.event.family === 'clock'
    if (frame.type === 'gap' || isClockEvent) void client.invalidateQueries({ queryKey: workspaceClockQueryKey })
    for (const family of ['doctor-queue', 'doctor-completed-cases', 'personal-items']) {
      void client.invalidateQueries({ queryKey: [family, ...scope] })
    }
    const caseId = getActiveCaseId()
    if (!caseId || (frame.type === 'invalidate' && !isClockEvent && frame.event.subjectId !== caseId)) return
    void client.invalidateQueries({ queryKey: completedDownstreamKey(userId, actor, caseId), exact: true })
    void client.invalidateQueries({ queryKey: ['doctor-completed-case', ...scope, caseId] })
    void client.invalidateQueries({ queryKey: ['doctor-case', ...scope, caseId] })
    void client.invalidateQueries({ queryKey: ['encounter-completion', ...scope] })
    // 常规 60 秒时钟心跳不改动临床事实与外院资料；仅在真实业务变更或 SSE gap 断线补齐时刷新草稿与右侧建议缓存。
    if (isClockEvent) return
    void client.invalidateQueries({ queryKey: clinicalProposalQueryKeys.changeset('outpatient', caseId) })
    void client.invalidateQueries({ queryKey: encounterReviewQueryKey(caseId) })
    const pageScope = JSON.stringify([userId, actor.workspaceId, actor.epoch, actor.actorId, role, caseId])
    void client.invalidateQueries({ queryKey: ['external-documents', pageScope, caseId] })
    void invalidateReportedFactQueries(client, pageScope, { kind: 'outpatient', caseId })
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
      // A partial or invalid frame never advances the resume point.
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
