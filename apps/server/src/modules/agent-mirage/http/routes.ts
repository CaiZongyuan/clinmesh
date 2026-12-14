import { type Context, Hono } from 'hono'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import {
  AgentMirageError,
  agentMirageApprovalRequestSchema,
  agentMirageExecRequestSchema,
} from '../domain/schemas.ts'
import type { AgentMiragePort } from '../ports.ts'

function agentMirageErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage, error)
  }
  if (error instanceof IdentityError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof AgentMirageError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, undefined, error.details),
      error.status,
    )
  }
  throw error
}

export interface AgentMirageRouterDeps {
  readonly identity: IdentityPort
  readonly agentMirage: AgentMiragePort
}

export function createAgentMirageRouter(deps: AgentMirageRouterDeps): Hono {
  const router = new Hono()
  const { identity, agentMirage } = deps

  router.get('/api/agent/mirage/v1/status', async (context) => {
    try {
      await identity.resolveSessionContext(context.req.raw.headers)
      return context.json(agentMirage.getStatus())
    } catch (error) {
      return agentMirageErrorResponse(context, error)
    }
  })

  router.post('/api/agent/mirage/v1/approvals', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const body = agentMirageApprovalRequestSchema.parse(await context.req.json())
      const result = agentMirage.issueApproval({
        actor: session.actor,
        request: body,
      })
      return context.json(result, 201)
    } catch (error) {
      return agentMirageErrorResponse(context, error, 'The Agent Mirage approval payload is invalid')
    }
  })

  router.post('/api/agent/mirage/v1/exec', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const body = agentMirageExecRequestSchema.parse(await context.req.json())
      const result = await agentMirage.exec({
        actor: session.actor,
        headers: context.req.raw.headers,
        request: body,
      })
      return context.json(result)
    } catch (error) {
      return agentMirageErrorResponse(context, error, 'The Agent Mirage exec payload is invalid')
    }
  })

  return router
}
