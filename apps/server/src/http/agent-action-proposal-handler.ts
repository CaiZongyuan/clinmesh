import {
  agentActionApproveInputSchema,
  agentActionListQuerySchema,
  agentActionProposeInputSchema,
  agentActionRejectInputSchema,
} from '@clinmesh/contracts/agent-actions'
import type { Context } from 'hono'
import { z } from 'zod'
import {
  AgentActionProposalError,
  CommandConflictError,
  WorkspaceContextError,
  type AgentActionProposalService,
} from '../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../modules/identity/ports.ts'
import { apiErrorBody, invalidInputResponse, requestIdempotencyKey } from './http-helpers.ts'

const proposeRequestBodySchema = z.object({
  input: agentActionProposeInputSchema,
}).strict()

const approveRequestBodySchema = z.object({
  input: agentActionApproveInputSchema,
}).strict()

const rejectRequestBodySchema = z.object({
  input: agentActionRejectInputSchema.omit({ proposalId: true }),
}).strict()

function proposalErrorResponse(context: Context, error: unknown) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context)
  }
  if (error instanceof IdentityError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof AgentActionProposalError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof CommandConflictError || error instanceof WorkspaceContextError) {
    return context.json(apiErrorBody(context, error.code, error.message), 409)
  }
  throw error
}

export function createAgentActionProposeHandler(
  identity: IdentityPort,
  proposals: AgentActionProposalService,
) {
  return async (context: Context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveActorContext(
        context.req.raw.headers,
        'agent-action.propose',
      )
      const idempotencyKey = requestIdempotencyKey(context)
      const { input } = proposeRequestBodySchema.parse(await context.req.json())
      return context.json(await proposals.propose(actor, input, idempotencyKey))
    } catch (error) {
      return proposalErrorResponse(context, error)
    }
  }
}

export function createAgentActionListHandler(
  identity: IdentityPort,
  proposals: AgentActionProposalService,
) {
  return async (context: Context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await identity.resolveActorContext(
        context.req.raw.headers,
        'agent-action.list',
      )
      const query = agentActionListQuerySchema.parse(context.req.query())
      return context.json(proposals.list(actor, query))
    } catch (error) {
      return proposalErrorResponse(context, error)
    }
  }
}

export function createAgentActionApproveHandler(
  identity: IdentityPort,
  proposals: AgentActionProposalService,
) {
  return async (context: Context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveActorContext(
        context.req.raw.headers,
        'agent-action.approve',
      )
      const idempotencyKey = requestIdempotencyKey(context)
      const { input } = approveRequestBodySchema.parse(await context.req.json())
      return context.json(await proposals.approve(actor, input, idempotencyKey))
    } catch (error) {
      return proposalErrorResponse(context, error)
    }
  }
}

export function createAgentActionRejectHandler(
  identity: IdentityPort,
  proposals: AgentActionProposalService,
) {
  return async (context: Context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveActorContext(
        context.req.raw.headers,
        'agent-action.reject',
      )
      const idempotencyKey = requestIdempotencyKey(context)
      const proposalId = z.uuid().parse(context.req.param('proposalId'))
      const { input } = rejectRequestBodySchema.parse(await context.req.json())
      return context.json(proposals.reject(actor, { ...input, proposalId }, idempotencyKey))
    } catch (error) {
      return proposalErrorResponse(context, error)
    }
  }
}
