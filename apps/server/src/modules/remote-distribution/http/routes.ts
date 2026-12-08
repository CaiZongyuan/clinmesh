import { safeSingleSegmentIdSchema } from '@clinmesh/contracts/data-foundation'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { DeploymentPolicyError } from '../../../kernel/index.ts'
import {
  DataGovernanceError,
  remotePullRequestSchema,
  remotePushRequestSchema,
  remoteUpsertRequestSchema,
  type RemoteDistributionPort,
} from '../../data-governance/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'

async function requireAdministrator(identity: IdentityPort, context: Context) {
  const actor = await identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )
  if (actor.roleCode !== 'administrator') {
    throw new DataGovernanceError(
      'ROLE_NOT_ALLOWED',
      'Only an administrator can access remote distribution endpoints',
      403,
    )
  }
  return actor
}

function remoteDistributionErrorResponse(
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
  if (error instanceof DataGovernanceError) {
    const base = apiErrorBody(context, error.code, error.message)
    return context.json(
      error.details === undefined
        ? base
        : {
            ...base,
            error: {
              ...base.error,
              details: error.details,
            },
          },
      error.status,
    )
  }
  throw error
}

export interface RemoteDistributionRouterDeps {
  readonly identity: IdentityPort
  readonly remoteDistribution: RemoteDistributionPort
}

export function createRemoteDistributionRouter(deps: RemoteDistributionRouterDeps): Hono {
  const router = new Hono()
  const { identity, remoteDistribution } = deps

  router.get('/api/data/v1/remotes', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const items = await remoteDistribution.listRemotes()
      return context.json({ items, total: items.length })
    } catch (error) {
      return remoteDistributionErrorResponse(context, error)
    }
  })

  router.post('/api/data/v1/remotes', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const body = remoteUpsertRequestSchema.parse(await context.req.json())
      return context.json(await remoteDistribution.upsertRemote(body), 201)
    } catch (error) {
      return remoteDistributionErrorResponse(context, error, 'The artifact remote configuration is invalid')
    }
  })

  router.delete('/api/data/v1/remotes/:id', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const remoteId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      return context.json(await remoteDistribution.deleteRemote(remoteId))
    } catch (error) {
      return remoteDistributionErrorResponse(context, error)
    }
  })

  router.post('/api/data/v1/remotes/:id/test', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const remoteId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      return context.json(await remoteDistribution.testRemote(remoteId))
    } catch (error) {
      return remoteDistributionErrorResponse(context, error)
    }
  })

  router.get('/api/data/v1/remotes/:id/packs', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const remoteId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      const items = await remoteDistribution.listRemotePacks(remoteId)
      return context.json({ items, total: items.length })
    } catch (error) {
      return remoteDistributionErrorResponse(context, error)
    }
  })

  router.post('/api/data/v1/remotes/:id/push', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const remoteId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      const body = remotePushRequestSchema.parse(await context.req.json())
      return context.json(await remoteDistribution.pushPack(remoteId, body))
    } catch (error) {
      return remoteDistributionErrorResponse(context, error, 'The pack push request is invalid')
    }
  })

  router.post('/api/data/v1/remotes/:id/pull', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const remoteId = safeSingleSegmentIdSchema.parse(context.req.param('id'))
      const body = remotePullRequestSchema.parse(await context.req.json())
      return context.json(await remoteDistribution.pullPack(remoteId, body))
    } catch (error) {
      return remoteDistributionErrorResponse(context, error, 'The pack pull request is invalid')
    }
  })

  return router
}
