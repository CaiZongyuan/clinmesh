import {
  analyticalBatchQueryRequestSchema,
  materializeSyntheticBenchmarkRequestSchema,
  mosaicQueryRequestSchema,
  perspectiveVirtualRequestSchema,
} from '@clinmesh/contracts/analytics'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { ZodError } from 'zod'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { AnalyticsError } from '../domain/errors.ts'
import type { AnalyticsActorContext, AnalyticsPort } from '../ports.ts'

const ARROW_IPC_MIME = 'application/vnd.apache.arrow.stream'

async function parseJsonBody(context: Context): Promise<unknown> {
  const raw = await context.req.text()
  if (raw.trim().length === 0) return {}
  return JSON.parse(raw)
}

function wantsBinaryArrowStream(context: Context): boolean {
  const accept = context.req.header('accept') ?? ''
  return accept.toLowerCase().includes(ARROW_IPC_MIME)
}

function handleAnalyticsError(context: Context, error: unknown) {
  context.header('Cache-Control', 'private, no-store')
  if (error instanceof AnalyticsError) {
    return context.json(
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      },
      error.status,
    )
  }
  if (error instanceof IdentityError) {
    return context.json(
      { error: { code: error.code, message: error.message } },
      error.status,
    )
  }
  if (error instanceof SyntaxError) {
    return context.json(
      { error: { code: 'INVALID_JSON', message: '请求体不是合法 JSON 格式。' } },
      400,
    )
  }
  if (error instanceof ZodError) {
    return context.json(
      {
        error: {
          code: 'INVALID_REQUEST',
          message: error.issues
            .slice(0, 3)
            .map(i => `${i.path.join('.') || 'body'}: ${i.message}`)
            .join('; '),
        },
      },
      400,
    )
  }
  return context.json(
    {
      error: {
        code: 'ANALYTICS_INTERNAL_ERROR',
        message: '共享分析网关发生内部错误，请稍后重试。',
      },
    },
    500,
  )
}

export function createAnalyticsRouter(options: {
  readonly identity: IdentityPort
  readonly analytics: AnalyticsPort
}): Hono {
  const router = new Hono()
  const { identity, analytics } = options

  async function resolveActor(context: Context): Promise<AnalyticsActorContext> {
    const resolved = await identity.resolveRequestActor(
      context.req.raw.headers,
      context.req.raw.method,
      context.req.path,
    )
    if (resolved === null) {
      throw new AnalyticsError('UNAUTHORIZED', '请先登录后访问共享分析网关。', 401)
    }
    return {
      actorId: resolved.actorId,
      workspaceId: resolved.workspaceId,
      epoch: resolved.epoch,
      roleCode: resolved.roleCode,
    }
  }

  router.get('/api/analytics/v1/models', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const models = await analytics.listModels(actor)
      return context.json({ models })
    } catch (error) {
      return handleAnalyticsError(context, error)
    }
  })

  router.get('/api/analytics/v1/datasets', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const result = await analytics.listDatasets(actor)
      return context.json(result)
    } catch (error) {
      return handleAnalyticsError(context, error)
    }
  })

  router.get('/api/analytics/v1/datasets/:datasetKey/inspect', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const datasetKey = decodeURIComponent(context.req.param('datasetKey'))
      const result = await analytics.inspectDataset(actor, { datasetKey })
      return context.json(result)
    } catch (error) {
      return handleAnalyticsError(context, error)
    }
  })

  router.get('/api/analytics/v1/datasets/:datasetKey/profile', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const datasetKey = decodeURIComponent(context.req.param('datasetKey'))
      const forceRefresh = context.req.query('forceRefresh') === 'true'
      const result = await analytics.profileDataset(actor, datasetKey, { forceRefresh })
      return context.json(result)
    } catch (error) {
      return handleAnalyticsError(context, error)
    }
  })

  router.post('/api/analytics/v1/semantic/batch', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = analyticalBatchQueryRequestSchema.parse(await parseJsonBody(context))
      const result = await analytics.executeBatch(actor, {
        queries: body.queries,
        includeProfile: body.includeProfile,
      })
      return context.json(result)
    } catch (error) {
      return handleAnalyticsError(context, error)
    }
  })

  router.post('/api/analytics/v1/perspective/virtual', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = perspectiveVirtualRequestSchema.parse(await parseJsonBody(context))
      const binaryArrow = wantsBinaryArrowStream(context)
      const executed = await analytics.executePerspectiveVirtual(actor, body, {
        wantBinaryArrow: binaryArrow,
      })
      if (binaryArrow && executed.arrowIpcBytes !== undefined) {
        const buffer = new ArrayBuffer(executed.arrowIpcBytes.byteLength)
        new Uint8Array(buffer).set(executed.arrowIpcBytes)
        return new Response(buffer, {
          status: 200,
          headers: {
            'Content-Type': ARROW_IPC_MIME,
            'Cache-Control': 'private, no-store',
            'X-Analytics-Dataset-Key': executed.response.datasetKey,
            'X-Analytics-Row-Count': String(executed.response.rowCount),
            'X-Analytics-Total-Rows': String(executed.response.totalRowsEstimate),
            'X-Analytics-Truncated': String(executed.response.truncated),
            'X-Analytics-Duration-Ms': String(executed.response.durationMs),
            'X-Analytics-Cache-Hit': String(executed.response.cacheHit),
          },
        })
      }
      return context.json(executed.response)
    } catch (error) {
      return handleAnalyticsError(context, error)
    }
  })

  router.post('/api/analytics/v1/mosaic/query', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = mosaicQueryRequestSchema.parse(await parseJsonBody(context))
      const binaryArrow = wantsBinaryArrowStream(context)
      const executed = await analytics.executeMosaicQuery(actor, body, {
        wantBinaryArrow: binaryArrow,
      })
      if (binaryArrow && executed.arrowIpcBytes !== undefined) {
        const buffer = new ArrayBuffer(executed.arrowIpcBytes.byteLength)
        new Uint8Array(buffer).set(executed.arrowIpcBytes)
        return new Response(buffer, {
          status: 200,
          headers: {
            'Content-Type': ARROW_IPC_MIME,
            'Cache-Control': 'private, no-store',
            'X-Analytics-Dataset-Key': executed.response.datasetKey,
            'X-Analytics-Row-Count': String(executed.response.rowCount),
            'X-Analytics-Truncated': String(executed.response.truncated),
            'X-Analytics-Duration-Ms': String(executed.response.durationMs),
            'X-Analytics-Sandbox-Enforced': 'true',
          },
        })
      }
      return context.json(executed.response)
    } catch (error) {
      return handleAnalyticsError(context, error)
    }
  })

  router.post('/api/analytics/v1/benchmark/synthetic-table', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = materializeSyntheticBenchmarkRequestSchema.parse(await parseJsonBody(context))
      const result = await analytics.materializeSyntheticBenchmark(actor, body)
      return context.json(result, result.cached ? 200 : 201)
    } catch (error) {
      return handleAnalyticsError(context, error)
    }
  })

  return router
}
