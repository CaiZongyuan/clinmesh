import type { Context, Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { resolveAccessibleDoctorSessionRoles } from '@clinmesh/contracts/agent-sessions'
import {
  updateOpenArtifactConfigRequestSchema,
  updateOpenArtifactMetadataRequestSchema,
  type OpenArtifactSseEvent,
  type OpenArtifactStatusResponse,
  type OpenArtifactSummary,
} from '@clinmesh/contracts/open-artifact'
import { z } from 'zod'
import type { AgentSessionActor, AgentSessionService } from '../application/agent-session-service.ts'
import type { IdentityService } from '../application/identity-service.ts'
import {
  OpenArtifactServiceError,
  type OpenArtifactService,
} from '../application/open-artifact-service.ts'

const artifactIdParamSchema = z.string().trim().min(1).max(160).regex(/^[A-Za-z0-9._-]+$/)

export function registerOpenArtifactRoutes(
  app: Hono,
  options: {
    identity: IdentityService
    agentSessions: AgentSessionService
    openArtifact: OpenArtifactService
    apiErrorResponse: (context: Context, error: unknown, invalidInputMessage?: string) => Response
  },
): void {
  const { identity, agentSessions, openArtifact, apiErrorResponse } = options

  async function resolveActor(context: Context): Promise<AgentSessionActor> {
    const session = await identity.resolveSessionContext(context.req.raw.headers)
    const accessibleRoleCodes = resolveAccessibleDoctorSessionRoles(
      session.actor.roleCode,
      session.availableRoles.map(role => role.code),
    )
    return {
      ...session.actor,
      accessibleRoleCodes,
    }
  }

  async function filterOwnedArtifacts(
    actor: AgentSessionActor,
    artifacts: readonly OpenArtifactSummary[],
  ): Promise<OpenArtifactSummary[]> {
    const accessCache = new Map<string, boolean>()
    const owned: OpenArtifactSummary[] = []
    for (const artifact of artifacts) {
      const sessionId = artifact.sessionId?.trim() ?? ''
      if (sessionId.length === 0) continue
      let allowed = accessCache.get(sessionId)
      if (allowed === undefined) {
        allowed = await agentSessions.canAccessClinicianSession(actor, sessionId)
        accessCache.set(sessionId, allowed)
      }
      if (allowed) {
        owned.push(artifact)
      }
    }
    return owned
  }

  async function scopeStatus(
    actor: AgentSessionActor,
    status: OpenArtifactStatusResponse,
  ): Promise<OpenArtifactStatusResponse> {
    return {
      ...status,
      artifacts: await filterOwnedArtifacts(actor, status.artifacts),
    }
  }

  async function assertArtifactOwned(
    actor: AgentSessionActor,
    artifactId: string,
    options: { startIfStopped?: boolean } = {},
  ): Promise<void> {
    const summary = await openArtifact.getArtifactSummary(artifactId, options)
    if (summary === null) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_NOT_FOUND', '未找到指定的协作画布产物。', 404)
    }
    const sessionId = summary.sessionId?.trim() ?? ''
    if (sessionId.length === 0 || !(await agentSessions.canAccessClinicianSession(actor, sessionId))) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_FORBIDDEN', '无权访问其他账号或未归属当前会话的协作画布产物。', 403)
    }
  }

  app.get('/api/open-artifact/status', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const status = await openArtifact.getStatus()
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return apiErrorResponse(context, error)
    }
  })

  app.patch('/api/open-artifact/config', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const patch = updateOpenArtifactConfigRequestSchema.parse(await context.req.json())
      const status = await agentSessions.updateOpenArtifactConfig(actor, patch)
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return apiErrorResponse(context, error, 'The Open Artifact configuration payload is invalid')
    }
  })

  app.post('/api/open-artifact/config/reset', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const status = await agentSessions.resetOpenArtifactConfig(actor)
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return apiErrorResponse(context, error)
    }
  })

  app.post('/api/open-artifact/daemon/start', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const status = await agentSessions.startOpenArtifactDaemon(actor)
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return apiErrorResponse(context, error)
    }
  })

  app.post('/api/open-artifact/daemon/stop', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const status = await agentSessions.stopOpenArtifactDaemon(actor)
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return apiErrorResponse(context, error)
    }
  })

  app.post('/api/open-artifact/daemon/restart', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const status = await agentSessions.restartOpenArtifactDaemon(actor)
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return apiErrorResponse(context, error)
    }
  })

  app.get('/api/open-artifact/artifacts', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const list = await openArtifact.listArtifactsAndTypes()
      return context.json({
        ...list,
        artifacts: await filterOwnedArtifacts(actor, list.artifacts),
      })
    } catch (error) {
      return apiErrorResponse(context, error)
    }
  })

  app.post('/api/open-artifact/artifacts/:id/open', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const id = artifactIdParamSchema.parse(context.req.param('id'))
      await assertArtifactOwned(actor, id, { startIfStopped: true })
      const opened = await openArtifact.openArtifact(id)
      return context.json(opened)
    } catch (error) {
      return apiErrorResponse(context, error, 'The Open Artifact identifier is invalid')
    }
  })

  app.patch('/api/open-artifact/artifacts/:id', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const id = artifactIdParamSchema.parse(context.req.param('id'))
      const patch = updateOpenArtifactMetadataRequestSchema.parse(await context.req.json())
      await assertArtifactOwned(actor, id, { startIfStopped: true })
      const artifact = await openArtifact.updateArtifactMetadata(id, patch)
      return context.json({ artifact })
    } catch (error) {
      return apiErrorResponse(context, error, 'The Open Artifact update payload is invalid')
    }
  })

  app.delete('/api/open-artifact/artifacts/:id', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const id = artifactIdParamSchema.parse(context.req.param('id'))
      await assertArtifactOwned(actor, id, { startIfStopped: true })
      const result = await openArtifact.deleteArtifact(id)
      return context.json(result)
    } catch (error) {
      return apiErrorResponse(context, error, 'The Open Artifact identifier is invalid')
    }
  })

  app.get('/api/open-artifact/artifacts/:id/thumbnail', async (context) => {
    try {
      const actor = await resolveActor(context)
      const id = artifactIdParamSchema.parse(context.req.param('id'))
      const version = context.req.query('v')
      await assertArtifactOwned(actor, id, { startIfStopped: false })
      const thumb = await openArtifact.fetchArtifactThumbnail(id, version)
      if (!thumb) {
        return context.json({ error: 'No thumbnail available' }, 404)
      }
      return new Response(Buffer.from(thumb.bytes), {
        status: 200,
        headers: {
          'content-type': thumb.contentType,
          'cache-control': 'private, max-age=60',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
        },
      })
    } catch (error) {
      return apiErrorResponse(context, error)
    }
  })

  app.post('/api/open-artifact/sessions/:sessionId/wakes/:wakeId/dismiss', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const sessionId = context.req.param('sessionId')
      const wakeId = context.req.param('wakeId')
      const detail = await agentSessions.dismissPendingOpenArtifactWake(actor, sessionId, wakeId)
      return context.json(detail)
    } catch (error) {
      return apiErrorResponse(context, error)
    }
  })

  app.get('/api/open-artifact/events', async (context) => {
    let actor: AgentSessionActor
    try {
      actor = await resolveActor(context)
    } catch (error) {
      return apiErrorResponse(context, error)
    }

    context.header('Cache-Control', 'no-cache, no-transform')
    context.header('X-Accel-Buffering', 'no')
    return streamSSE(context, async (stream) => {
      const controller = new AbortController()
      const onAbort = () => controller.abort()
      context.req.raw.signal.addEventListener('abort', onAbort, { once: true })
      stream.onAbort(onAbort)

      let writeChain = Promise.resolve()
      const enqueue = (event: OpenArtifactSseEvent) => {
        if (controller.signal.aborted) return
        writeChain = writeChain.then(async () => {
          if (controller.signal.aborted) return
          if (event.type === 'host-open' || event.type === 'artifact-changed') {
            const sessionId = event.sessionId?.trim() ?? ''
            if (sessionId.length === 0) return
            const allowed = await agentSessions.canAccessClinicianSession(actor, sessionId)
            if (!allowed || controller.signal.aborted) return
          }
          await stream.writeSSE({
            event: event.type,
            data: JSON.stringify(event),
          })
        }).catch(() => undefined)
      }

      const initialStatus = await openArtifact.getStatus()
      enqueue({
        type: 'state',
        daemonState: initialStatus.daemonState,
        daemonUrl: initialStatus.daemonUrl,
        daemonError: initialStatus.daemonError,
        embedOrigins: initialStatus.embedOrigins,
      })

      const unsubscribe = openArtifact.subscribe(enqueue)
      const ping = setInterval(() => {
        if (controller.signal.aborted) return
        writeChain = writeChain.then(async () => {
          if (controller.signal.aborted) return
          await stream.writeSSE({ event: 'ping', data: '{}' })
        }).catch(() => undefined)
      }, 20_000)

      await new Promise<void>((resolveDone) => {
        if (controller.signal.aborted) {
          resolveDone()
          return
        }
        controller.signal.addEventListener('abort', () => resolveDone(), { once: true })
      })
      clearInterval(ping)
      unsubscribe()
    })
  })
}
