import { Hono } from 'hono'
import { z } from 'zod'
import {
  updatePrevisitServiceModelsRequestSchema,
  validatePrevisitServiceModelRequestSchema,
} from '@clinmesh/contracts/previsit-monitor'
import { apiErrorBody, deploymentPolicyErrorResponse, invalidInputResponse } from '../../../http/http-helpers.ts'
import { ByokSsrfError } from '../../../infrastructure/agents/byok-ssrf-guard.ts'
import {
  CredentialStoreError,
  DeploymentPolicyError,
  OutboundProxyError,
  WorkspaceContextError,
} from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { PrevisitMonitorError, type PrevisitMonitorService } from '../infra/monitoring.ts'

export interface PrevisitMonitoringRoutesDeps {
  readonly identity: IdentityPort
  readonly monitor: PrevisitMonitorService
}

export function createPrevisitMonitoringRoutes(deps: PrevisitMonitoringRoutesDeps): Hono {
  const { identity, monitor } = deps
  const router = new Hono()

  router.onError((error, c) => {
    if (error instanceof IdentityError) {
      return c.json(apiErrorBody(c, error.code, error.message), error.status)
    }
    if (error instanceof PrevisitMonitorError) {
      return c.json(apiErrorBody(c, error.code, error.message), error.status)
    }
    if (error instanceof ByokSsrfError) {
      return c.json(apiErrorBody(c, error.code, error.message), 400)
    }
    if (error instanceof OutboundProxyError) {
      return c.json(apiErrorBody(c, error.code, error.message), error.status)
    }
    if (error instanceof DeploymentPolicyError) {
      return deploymentPolicyErrorResponse(c, error)
    }
    if (error instanceof CredentialStoreError) {
      return c.json(apiErrorBody(c, error.code, error.message), error.status)
    }
    if (error instanceof WorkspaceContextError) {
      return c.json(apiErrorBody(c, error.code, error.message), 403)
    }
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      return invalidInputResponse(c)
    }
    throw error
  })

  router.get('/api/his/v1/previsit/monitor/sessions', async c => {
    c.header('Cache-Control', 'no-store')
    const { actor } = await identity.resolveSessionContext(c.req.raw.headers)
    const query = c.req.query('q') ?? ''
    const result = await monitor.listSessions(actor, query)
    return c.json(result)
  })

  router.get('/api/his/v1/previsit/monitor/sessions/:sessionId', async c => {
    c.header('Cache-Control', 'no-store')
    const { actor } = await identity.resolveSessionContext(c.req.raw.headers)
    const sessionId = c.req.param('sessionId')
    const detail = await monitor.getSessionDetail(actor, sessionId)
    return c.json(detail)
  })

  router.get('/api/his/v1/previsit/monitor/sessions/:sessionId/context', async c => {
    c.header('Cache-Control', 'no-store')
    const { actor } = await identity.resolveSessionContext(c.req.raw.headers)
    const sessionId = c.req.param('sessionId')
    const callId = c.req.query('callId')
    const context = await monitor.getSessionContext(actor, sessionId, callId || undefined)
    return c.json(context)
  })

  router.get('/api/his/v1/previsit/service-models', async c => {
    c.header('Cache-Control', 'no-store')
    const { actor } = await identity.resolveSessionContext(c.req.raw.headers)
    return c.json(monitor.getServiceModels(actor))
  })

  router.put('/api/his/v1/previsit/service-models', async c => {
    c.header('Cache-Control', 'no-store')
    identity.assertTrustedMutation(c.req.raw.headers)
    const { actor } = await identity.resolveSessionContext(c.req.raw.headers)
    const parsed = updatePrevisitServiceModelsRequestSchema.parse(await c.req.json())
    return c.json(monitor.updateServiceModels(actor, parsed.services))
  })

  router.post('/api/his/v1/previsit/service-models', async c => {
    c.header('Cache-Control', 'no-store')
    identity.assertTrustedMutation(c.req.raw.headers)
    const { actor } = await identity.resolveSessionContext(c.req.raw.headers)
    const parsed = validatePrevisitServiceModelRequestSchema.parse(await c.req.json())
    const result = await monitor.validateServiceModel(actor, parsed, c.req.raw.signal)
    return c.json(result)
  })

  return router
}
