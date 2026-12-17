import {
  createAgentCapabilityGrantInputSchema,
  createAgentClientInputSchema,
} from '@clinmesh/contracts/agent'
import { exchangeEntrySchema, type PatientChannelScope } from '@clinmesh/contracts/patient-channel'
import { issueEntryRequestSchema, type IssueEntryResponse } from '@clinmesh/contracts/patient-channel-issue'
import { getConnInfo } from '@hono/node-server/conninfo'
import { Hono, type Context } from 'hono'
import { setCookie } from 'hono/cookie'
import { z } from 'zod'
import {
  CommandConflictError,
  CommandReceiptNotFoundError,
  ExpectedVersionConflictError,
  FhirRepositoryError,
  WorkspaceContextError,
  type ActorContext,
} from '../../../kernel/index.ts'
import {
  apiErrorBody,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import { IdentityError, type IdentityPort, type PatientChannelPort } from '../ports.ts'

function identityErrorResponse(context: Context, error: unknown) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, undefined, error)
  }
  if (error instanceof IdentityError || error instanceof CommandReceiptNotFoundError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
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

function safeRemoteAddress(context: Context): string {
  try {
    return context.env ? (getConnInfo(context).remote.address ?? 'unknown') : 'unknown'
  } catch {
    return 'unknown'
  }
}

export interface PatientChannelEntryIssuedEvent {
  readonly actor: ActorContext
  readonly input: PatientChannelScope
  readonly result: IssueEntryResponse
  readonly headers: Headers
}

export function createIdentityRouter(deps: {
  readonly identity: IdentityPort
  readonly channel?: PatientChannelPort
  readonly onPatientChannelEntryIssued?: (event: PatientChannelEntryIssuedEvent) => void
}): Hono {
  const { identity } = deps
  const router = new Hono()
  const channel = (): PatientChannelPort => {
    if (deps.channel === undefined) {
      throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '患者通道不可用')
    }
    return deps.channel
  }

  router.post('/api/his/v1/identity/patient-channel/entries', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveActorContext(context.req.raw.headers, 'identity.patient-channel.entry.issue')
      const { input } = issueEntryRequestSchema.parse(await context.req.json())
      const result = channel().issue(actor, input, requestIdempotencyKey(context))
      if (deps.onPatientChannelEntryIssued !== undefined) {
        try {
          deps.onPatientChannelEntryIssued({
            actor,
            input,
            result,
            headers: context.req.raw.headers,
          })
        } catch {
          // Non-critical binding hooks must never block QR entry issuance.
        }
      }
      return context.json(result)
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

  router.post('/api/patient-channel/exchange', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const origin = context.req.header('origin') ?? ''
      identity.assertTrustedMutation(new Headers({ origin }))
      const parsed = exchangeEntrySchema.safeParse(await context.req.json())
      if (!parsed.success) return invalidInputResponse(context, undefined, parsed.error)
      const { cookie, cookieName, pageId, data } = channel().exchange(parsed.data.entryToken, safeRemoteAddress(context))
      context.header('X-Patient-Page', pageId)
      setCookie(context, cookieName ?? 'cm_patient', cookie, {
        path: '/api/patient-channel',
        httpOnly: true,
        sameSite: 'Strict',
        secure: origin.startsWith('https://'),
      })
      return context.json(data)
    } catch (error) {
      return identityErrorResponse(context, error)
    }
  })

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
