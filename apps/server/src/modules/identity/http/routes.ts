import {
  createAgentCapabilityGrantInputSchema,
  createAgentClientInputSchema,
} from '@clinmesh/contracts/agent'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import {
  CommandConflictError,
  CommandReceiptNotFoundError,
  DeploymentPolicyError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  WorkspaceContextError,
} from '../../../kernel/index.ts'
import {
  apiErrorBody,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import { IdentityError, type IdentityPort } from '../ports.ts'

function identityErrorResponse(context: Context, error: unknown) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context)
  }
  if (error instanceof IdentityError || error instanceof CommandReceiptNotFoundError) {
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
        },
      },
    }, error.status)
  }
  if (
    error instanceof CommandConflictError
    || error instanceof ExpectedVersionConflictError
    || error instanceof FhirRepositoryError
    || error instanceof WorkspaceContextError
  ) {
    return context.json(apiErrorBody(context, error.code, error.message), 409)
  }
  throw error
}

export function createIdentityRouter(deps: { readonly identity: IdentityPort }): Hono {
  const { identity } = deps
  const router = new Hono()

  router.post('/api/auth/sign-up/email', context => context.json(apiErrorBody(
    context,
    'PUBLIC_SIGN_UP_DISABLED',
    'Public account registration is disabled',
  ), 403))

  router.get('/api/auth/context', async (context) => {
    try {
      return context.json(await identity.resolveSessionContext(context.req.raw.headers))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/auth/role', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      // Explicitly strip untrusted extra fields (e.g. client-forged actorId/workspaceId)
      // while validating practitionerRoleId, matching auth-scenario-http.test.ts contract.
      const input = z.object({
        practitionerRoleId: z.string().min(1),
      }).strip().parse(await context.req.json())
      return context.json(await identity.selectRole(
        context.req.raw.headers,
        input.practitionerRoleId,
      ))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/agent/v1/clients', async (context) => {
    try {
      return context.json(await identity.listAgentClients(context.req.raw.headers))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/agent/v1/clients/:agentClientId', async (context) => {
    try {
      const agentClientId = z.string().uuid().parse(context.req.param('agentClientId'))
      return context.json(await identity.getAgentClient(context.req.raw.headers, agentClientId))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/agent/v1/clients', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const input = createAgentClientInputSchema.parse(await context.req.json())
      return context.json(await identity.createAgentClient(
        context.req.raw.headers,
        input,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/agent/v1/clients/:agentClientId/actions/disable', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      z.object({}).strict().parse(await context.req.json())
      const agentClientId = z.string().uuid().parse(context.req.param('agentClientId'))
      return context.json(await identity.disableAgentClient(
        context.req.raw.headers,
        agentClientId,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/agent/v1/grants', async (context) => {
    try {
      return context.json(await identity.listAgentGrants(context.req.raw.headers))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/agent/v1/grants/:grantId', async (context) => {
    try {
      const grantId = z.string().uuid().parse(context.req.param('grantId'))
      return context.json(await identity.getAgentGrant(context.req.raw.headers, grantId))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/agent/v1/grants', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const input = createAgentCapabilityGrantInputSchema.parse(await context.req.json())
      return context.json(await identity.createAgentGrant(
        context.req.raw.headers,
        input,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/agent/v1/grants/:grantId/actions/revoke', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      z.object({}).strict().parse(await context.req.json())
      const grantId = z.string().uuid().parse(context.req.param('grantId'))
      return context.json(await identity.revokeAgentGrant(
        context.req.raw.headers,
        grantId,
        requestIdempotencyKey(context),
      ))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.get('/api/agent/v1/context', async (context) => {
    try {
      return context.json(await identity.resolveAgentCapabilityContext(context.req.raw.headers))
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.all('/api/auth/*', context => identity.handle(context.req.raw))

  return router
}
