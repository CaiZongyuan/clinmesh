import {
  retrievalIdentifiersSchema,
  retrievalProviderIdSchema,
  retrievalRetentionTierSchema,
  retrievalSearchRequestSchema,
  updateSearchSourceProviderRequestSchema,
} from '@clinmesh/contracts/retrieval'
import { detectSmartSearchInput } from '@clinmesh/retrieval'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { z, ZodError } from 'zod'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { RetrievalError, type RetrievalActorContext, type RetrievalPort } from '../ports.ts'

async function parseJsonBody(context: Context): Promise<unknown> {
  const raw = await context.req.text()
  if (raw.trim().length === 0) return {}
  return JSON.parse(raw)
}

function handleRetrievalError(context: Context, error: unknown) {
  if (error instanceof RetrievalError) {
    return context.json({ error: { code: error.code, message: error.message } }, error.status)
  }
  if (error instanceof IdentityError) {
    return context.json({ error: { code: error.code, message: error.message } }, error.status)
  }
  if (error instanceof SyntaxError) {
    return context.json({ error: { code: 'INVALID_JSON', message: '请求体不是合法 JSON 格式。' } }, 400)
  }
  if (error instanceof ZodError) {
    return context.json({
      error: {
        code: 'INVALID_REQUEST',
        message: error.issues.slice(0, 3).map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      },
    }, 400)
  }
  return context.json({
    error: { code: 'RETRIEVAL_ERROR', message: '医学检索服务发生内部错误，请稍后重试。' },
  }, 500)
}

const fetchRequestSchema = z.object({
  itemId: z.string().trim().min(1).max(256).optional(),
  identifiers: retrievalIdentifiersSchema.optional(),
  url: z.string().trim().url().optional(),
  providerId: retrievalProviderIdSchema.optional(),
  title: z.string().trim().min(1).max(1_000).optional(),
}).strict()

const retainRequestSchema = z.object({
  itemId: z.string().trim().min(1).max(256).optional(),
  identifiers: retrievalIdentifiersSchema.optional(),
  url: z.string().trim().url().optional(),
  rawContent: z.string().max(2_000_000).optional(),
}).strict()

const discoverRequestSchema = z.object({
  query: z.string().trim().min(1).max(512),
}).strict()

const citationFormatSchema = z.enum(['gbt7714', 'vancouver', 'bibtex'])

export function createRetrievalRouter(options: {
  readonly identity: IdentityPort
  readonly retrieval: RetrievalPort
}): Hono {
  const router = new Hono()
  const { identity, retrieval } = options

  async function resolveActor(context: Context): Promise<RetrievalActorContext> {
    const resolved = await identity.resolveRequestActor(
      context.req.raw.headers,
      context.req.raw.method,
      context.req.path,
    )
    if (!resolved) {
      throw new RetrievalError('UNAUTHORIZED', '请先登录后访问医学检索服务。', 401)
    }
    return {
      actorId: resolved.actorId,
      workspaceId: resolved.workspaceId,
      epoch: resolved.epoch,
      roleCode: resolved.roleCode,
    }
  }

  router.post('/api/retrieval/v1/search', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = retrievalSearchRequestSchema.parse(await parseJsonBody(context))
      const detectedInput = detectSmartSearchInput(body.query)
      const result = await retrieval.search(actor, body)
      return context.json({ ...result, detectedInput })
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.post('/api/retrieval/v1/fetch', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = fetchRequestSchema.parse(await parseJsonBody(context))
      const result = await retrieval.fetchItem(actor, body)
      return context.json(result)
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.post('/api/retrieval/v1/retain', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = retainRequestSchema.parse(await parseJsonBody(context))
      const result = await retrieval.retainItem(actor, body)
      return context.json(result, result.retained ? 200 : 403)
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.get('/api/retrieval/v1/items', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const rawRetention = context.req.query('retention')?.trim()
      const retention = rawRetention ? retrievalRetentionTierSchema.parse(rawRetention) : undefined
      const rawLimit = context.req.query('limit')
      const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 50
      const items = retrieval.listItems(actor.workspaceId, {
        limit: Number.isFinite(limit) ? limit : 50,
        retention,
      })
      return context.json({ items })
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.get('/api/retrieval/v1/items/:itemId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const itemId = context.req.param('itemId')
      const locator = context.req.query('locator')?.trim() || undefined
      const section = retrieval.getItemSection(actor, itemId, locator)
      if (!section) {
        throw new RetrievalError('ITEM_NOT_FOUND', '未找到指定文献记录。', 404)
      }
      return context.json(section)
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.get('/api/retrieval/v1/items/:itemId/related', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const items = await retrieval.fetchRelated(actor, context.req.param('itemId'))
      return context.json({ items })
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.get('/api/retrieval/v1/items/:itemId/citation', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const format = citationFormatSchema.parse(context.req.query('format') ?? 'gbt7714')
      const citation = retrieval.formatCitation(actor, context.req.param('itemId'), format)
      return context.json({ format, citation })
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.get('/api/retrieval/v1/sources', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const sources = retrieval.listSources(actor.workspaceId)
      const diagnostics = retrieval.getIndexDiagnostics(actor.workspaceId)
      return context.json({ sources, diagnostics })
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.post('/api/retrieval/v1/sources/discover', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const { query } = discoverRequestSchema.parse(await parseJsonBody(context))
      const candidates = await retrieval.discoverSources(actor, query)
      return context.json({ candidates })
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.post('/api/retrieval/v1/sources/:sourceId/sync', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const result = await retrieval.syncSourceById(actor.workspaceId, context.req.param('sourceId'))
      return context.json({
        source: result.source,
        status: result.sync.outcome.status,
        newItemCount: result.sync.newItemIds.length,
        updatedItemCount: result.sync.updatedItemIds.length,
        ...(result.sync.outcome.message ? { message: result.sync.outcome.message } : {}),
      })
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.get('/api/retrieval/v1/settings/providers', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const providers = retrieval.listProviderSettings(actor.workspaceId)
      const diagnostics = retrieval.getIndexDiagnostics(actor.workspaceId)
      return context.json({ providers, diagnostics })
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.patch('/api/retrieval/v1/settings/providers/:providerId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const providerId = retrievalProviderIdSchema.parse(context.req.param('providerId'))
      const rawBody = await parseJsonBody(context) as Record<string, unknown>
      const body = updateSearchSourceProviderRequestSchema.parse({ ...rawBody, providerId })
      const updated = retrieval.updateProviderSetting(actor, body)
      return context.json({ provider: updated })
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.post('/api/retrieval/v1/settings/providers/:providerId/probe', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const providerId = retrievalProviderIdSchema.parse(context.req.param('providerId'))
      const probe = await retrieval.probeProvider(actor, providerId)
      return context.json(probe)
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  router.post('/api/retrieval/v1/index/rebuild', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const result = retrieval.rebuildIndex(actor.workspaceId)
      return context.json(result)
    } catch (error) {
      return handleRetrievalError(context, error)
    }
  })

  return router
}
