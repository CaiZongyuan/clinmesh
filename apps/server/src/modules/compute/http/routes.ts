import {
  getComputeJobLogsQuerySchema,
  listComputeJobsQuerySchema,
  publishComputeJobRequestSchema,
  submitComputeJobRequestSchema,
  updateComputeConfigRequestSchema,
} from '@clinmesh/contracts/compute-job'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { ZodError } from 'zod'
import { apiErrorBody } from '../../../http/http-helpers.ts'
import { DataGovernanceError } from '../../data-governance/ports.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { ComputeError } from '../domain/compute-provider.ts'
import type { ComputeActorContext, ComputePort } from '../ports.ts'

async function parseJsonBody(context: Context): Promise<unknown> {
  const raw = await context.req.text()
  if (raw.trim().length === 0) return {}
  return JSON.parse(raw)
}

function handleComputeError(context: Context, error: unknown) {
  if (error instanceof ComputeError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, undefined, error.details),
      error.status,
    )
  }
  if (error instanceof DataGovernanceError) {
    return context.json(
      apiErrorBody(context, error.code, error.message, undefined, undefined, undefined, error.details),
      error.status,
    )
  }
  if (error instanceof IdentityError) {
    return context.json(
      apiErrorBody(context, error.code, error.message),
      error.status,
    )
  }
  if (error instanceof SyntaxError) {
    return context.json(
      apiErrorBody(context, 'INVALID_JSON', 'Request body is not valid JSON'),
      400,
    )
  }
  if (error instanceof ZodError) {
    const message = error.issues
      .slice(0, 3)
      .map(issue => `${issue.path.join('.') || 'body'}: ${issue.message}`)
      .join('; ')
    return context.json(
      apiErrorBody(context, 'INVALID_REQUEST', message),
      400,
    )
  }
  return context.json(
    apiErrorBody(
      context,
      'COMPUTE_INTERNAL_ERROR',
      'An unexpected internal error occurred while processing the compute request',
    ),
    500,
  )
}

export interface ComputeRouterDeps {
  readonly identity: IdentityPort
  readonly compute: ComputePort
}

export function createComputeRouter(deps: ComputeRouterDeps): Hono {
  const router = new Hono()
  const { identity, compute } = deps

  async function resolveActor(context: Context): Promise<ComputeActorContext> {
    const resolved = await identity.resolveRequestActor(
      context.req.raw.headers,
      context.req.raw.method,
      context.req.path,
    )
    if (!resolved) {
      throw new ComputeError('UNAUTHORIZED', 'Authentication is required to access compute endpoints', 401)
    }
    return {
      actorId: resolved.actorId,
      workspaceId: resolved.workspaceId,
      epoch: resolved.epoch,
      roleCode: resolved.roleCode,
    }
  }

  router.get('/api/compute/v1/providers', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const data = await compute.listProviders(actor)
      return context.json(data)
    } catch (error) {
      return handleComputeError(context, error)
    }
  })

  router.put('/api/compute/v1/config', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = updateComputeConfigRequestSchema.parse(await parseJsonBody(context))
      const config = compute.updateConfig(actor, body)
      return context.json(config)
    } catch (error) {
      return handleComputeError(context, error)
    }
  })

  router.get('/api/compute/v1/jobs', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const query = listComputeJobsQuerySchema.parse(context.req.query())
      const result = compute.listJobs(actor, query)
      return context.json(result)
    } catch (error) {
      return handleComputeError(context, error)
    }
  })

  router.post('/api/compute/v1/jobs', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = submitComputeJobRequestSchema.parse(await parseJsonBody(context))
      const waitParam = context.req.query('wait')
      const result = await compute.submitJob(actor, body, {
        waitForCompletion: waitParam === 'true' || waitParam === '1',
      })
      return context.json(result, result.deduplicated ? 200 : 201)
    } catch (error) {
      return handleComputeError(context, error)
    }
  })

  router.get('/api/compute/v1/jobs/:jobId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const result = compute.getJob(actor, context.req.param('jobId'))
      return context.json(result)
    } catch (error) {
      return handleComputeError(context, error)
    }
  })

  router.get('/api/compute/v1/jobs/:jobId/logs', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const query = getComputeJobLogsQuerySchema.parse(context.req.query())
      const batch = await compute.getJobLogs(actor, context.req.param('jobId'), {
        cursor: query.cursor,
        limit: query.limit,
        stream: query.stream,
      })
      return context.json(batch)
    } catch (error) {
      return handleComputeError(context, error)
    }
  })

  router.post('/api/compute/v1/jobs/:jobId/cancel', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const result = await compute.cancelJob(actor, context.req.param('jobId'))
      return context.json(result)
    } catch (error) {
      return handleComputeError(context, error)
    }
  })

  router.post('/api/compute/v1/jobs/:jobId/publish', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = publishComputeJobRequestSchema.parse(await parseJsonBody(context))
      const result = await compute.publishJob(actor, context.req.param('jobId'), {
        overwriteExisting: body.overwriteExisting,
      })
      return context.json(result)
    } catch (error) {
      return handleComputeError(context, error)
    }
  })

  return router
}
