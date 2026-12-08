import {
  updateOpenArtifactConfigRequestSchema,
  updateOpenArtifactMetadataRequestSchema,
  type OpenArtifactSseEvent,
  type OpenArtifactStatusResponse,
  type OpenArtifactSummary,
} from '@clinmesh/contracts/open-artifact'
import { Hono, type Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import {
  DeploymentPolicyError,
  type DeploymentPolicyGuard,
} from '../../../kernel/index.ts'
import {
  AgentSessionError,
  OpenArtifactServiceError,
  type AgentRuntimePort,
  type AgentSessionActor,
} from '../../agent-runtime/ports.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import {
  assertCollaborationCanvasExportAllowed,
  assertCollaborationCanvasWriteOutAllowed,
} from '../application/canvas-egress.ts'
import type { CollaborationCanvasPort } from '../ports.ts'

const openArtifactIdParamSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)

function collaborationCanvasErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof IdentityError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof DeploymentPolicyError) {
    const base = apiErrorBody(context, error.code, error.message)
    return context.json({
      ...base,
      error: {
        ...base.error,
        details: {
          policyKey: error.policyKey,
          worldMode: error.worldMode,
          ...(error.roleCode === undefined ? {} : { roleCode: error.roleCode }),
        },
      },
    }, error.status)
  }
  if (error instanceof AgentSessionError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof OpenArtifactServiceError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  throw error
}

export interface CollaborationCanvasRouterDeps {
  readonly identity: IdentityPort
  readonly agentRuntime: AgentRuntimePort
  readonly openArtifact: CollaborationCanvasPort
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
}

export function createCollaborationCanvasRouter(deps: CollaborationCanvasRouterDeps): Hono {
  const router = new Hono()
  const { identity, agentRuntime, openArtifact, deploymentPolicy } = deps
  const { agentSessions } = agentRuntime

  const resolveAgentActor = async (context: Context): Promise<AgentSessionActor> => {
    const [actor, sessionContext] = await Promise.all([
      identity.resolveRequestActor(context.req.raw.headers, context.req.raw.method, context.req.path),
      identity.resolveSessionContext(context.req.raw.headers).catch(() => undefined),
    ])
    const accessibleRoleCodes = sessionContext === undefined
      ? undefined
      : [...new Set(sessionContext.availableRoles.map(role => role.code))]
    return {
      ...actor,
      ...(accessibleRoleCodes === undefined ? {} : { accessibleRoleCodes }),
    }
  }

  const filterOwnedArtifacts = async (
    actor: AgentSessionActor,
    list: readonly OpenArtifactSummary[],
  ): Promise<OpenArtifactSummary[]> => {
    const accessCache = new Map<string, boolean>()
    const owned: OpenArtifactSummary[] = []
    for (const item of list) {
      const sessionId = item.sessionId?.trim() ?? ''
      if (sessionId.length === 0) continue
      let allowed = accessCache.get(sessionId)
      if (allowed === undefined) {
        allowed = await agentSessions.canAccessClinicianSession(actor, sessionId)
        accessCache.set(sessionId, allowed)
      }
      if (allowed) owned.push(item)
    }
    return owned
  }

  const scopeStatus = async (
    actor: AgentSessionActor,
    status: OpenArtifactStatusResponse,
  ): Promise<OpenArtifactStatusResponse> => ({
    ...status,
    artifacts: await filterOwnedArtifacts(actor, status.artifacts),
  })

  const assertArtifactOwned = async (
    actor: AgentSessionActor,
    artifactId: string,
    options: { startIfStopped?: boolean } = {},
  ): Promise<void> => {
    const summary = await openArtifact.getArtifactSummary(artifactId, options)
    if (summary === null) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_NOT_FOUND', '未找到指定的协作画布产物。', 404)
    }
    const sessionId = summary.sessionId?.trim() ?? ''
    if (sessionId.length === 0 || !(await agentSessions.canAccessClinicianSession(actor, sessionId))) {
      throw new OpenArtifactServiceError('OPEN_ARTIFACT_FORBIDDEN', '无权访问其他账号或未归属当前会话的协作画布产物。', 403)
    }
  }

  router.get('/api/open-artifact/status', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const status = await openArtifact.getStatus()
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error)
    }
  })

  router.patch('/api/open-artifact/config', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const patch = updateOpenArtifactConfigRequestSchema.parse(await context.req.json())
      const status = await agentSessions.updateOpenArtifactConfig(actor, patch)
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error, 'The Open Artifact configuration payload is invalid')
    }
  })

  router.post('/api/open-artifact/config/reset', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const status = await agentSessions.resetOpenArtifactConfig(actor)
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error)
    }
  })

  router.post('/api/open-artifact/daemon/start', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const status = await agentSessions.startOpenArtifactDaemon(actor)
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error)
    }
  })

  router.post('/api/open-artifact/daemon/stop', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const status = await agentSessions.stopOpenArtifactDaemon(actor)
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error)
    }
  })

  router.post('/api/open-artifact/daemon/restart', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const status = await agentSessions.restartOpenArtifactDaemon(actor)
      return context.json(await scopeStatus(actor, status))
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error)
    }
  })

  router.get('/api/open-artifact/artifacts', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveAgentActor(context)
      const list = await openArtifact.listArtifactsAndTypes()
      return context.json({
        ...list,
        artifacts: await filterOwnedArtifacts(actor, list.artifacts),
      })
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error)
    }
  })

  router.post('/api/open-artifact/artifacts/:id/open', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const id = openArtifactIdParamSchema.parse(context.req.param('id'))
      assertCollaborationCanvasExportAllowed({
        operation: 'artifact.open',
        artifactId: id,
        roleCode: actor.roleCode,
      }, deploymentPolicy)
      await assertArtifactOwned(actor, id, { startIfStopped: true })
      return context.json(await openArtifact.openArtifact(id, { roleCode: actor.roleCode }))
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error, 'The Open Artifact identifier is invalid')
    }
  })

  router.patch('/api/open-artifact/artifacts/:id', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const id = openArtifactIdParamSchema.parse(context.req.param('id'))
      const patch = updateOpenArtifactMetadataRequestSchema.parse(await context.req.json())
      assertCollaborationCanvasWriteOutAllowed({
        operation: 'artifact.update-metadata',
        artifactId: id,
        roleCode: actor.roleCode,
      }, deploymentPolicy)
      await assertArtifactOwned(actor, id, { startIfStopped: true })
      const artifact = await openArtifact.updateArtifactMetadata(id, patch)
      return context.json({ artifact })
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error, 'The Open Artifact update payload is invalid')
    }
  })

  router.delete('/api/open-artifact/artifacts/:id', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const id = openArtifactIdParamSchema.parse(context.req.param('id'))
      assertCollaborationCanvasWriteOutAllowed({
        operation: 'artifact.delete',
        artifactId: id,
        roleCode: actor.roleCode,
      }, deploymentPolicy)
      await assertArtifactOwned(actor, id, { startIfStopped: true })
      return context.json(await openArtifact.deleteArtifact(id))
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error, 'The Open Artifact identifier is invalid')
    }
  })

  router.get('/api/open-artifact/artifacts/:id/thumbnail', async (context) => {
    try {
      const actor = await resolveAgentActor(context)
      const id = openArtifactIdParamSchema.parse(context.req.param('id'))
      const version = context.req.query('v')
      assertCollaborationCanvasExportAllowed({
        operation: 'artifact.thumbnail',
        artifactId: id,
        roleCode: actor.roleCode,
      }, deploymentPolicy)
      await assertArtifactOwned(actor, id, { startIfStopped: false })
      const thumb = await openArtifact.fetchArtifactThumbnail(id, version, { roleCode: actor.roleCode })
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
      return collaborationCanvasErrorResponse(context, error)
    }
  })

  router.post('/api/open-artifact/sessions/:sessionId/wakes/:wakeId/dismiss', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveAgentActor(context)
      const detail = await agentSessions.dismissPendingOpenArtifactWake(
        actor,
        context.req.param('sessionId'),
        context.req.param('wakeId'),
      )
      return context.json(detail)
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error)
    }
  })

  router.get('/api/open-artifact/events', async (context) => {
    let actor: AgentSessionActor
    try {
      actor = await resolveAgentActor(context)
    } catch (error) {
      return collaborationCanvasErrorResponse(context, error)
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

  return router
}
