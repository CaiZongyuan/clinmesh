import {
  academicApiSourceKindSchema,
  acquireWebRequestSchema,
  createEvidenceRecordRequestSchema,
  createResearchTopicRequestSchema,
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
  researchEvidenceReviewStatusSchema,
  researchReadingStatusSchema,
  saveResearchPaperRequestSchema,
  updateEvidenceRecordRequestSchema,
  updatePaperStatusRequestSchema,
  updateResearchSourceConfigRequestSchema,
  updateResearchTopicRequestSchema,
  upsertLlmWikiPageRequestSchema,
} from '@clinmesh/contracts/research'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { z, ZodError } from 'zod'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { ResearchError } from '../domain/errors.ts'
import { slugifyWikiTitle } from '../domain/wiki-search.ts'
import type { ResearchRadarService } from '../application/research-radar-service.ts'
import type { ResearchActorContext, ResearchPort } from '../ports.ts'
import { registerResearchRadarRoutes } from './radar-routes.ts'
import { registerResearchStudioRoutes } from './studio-routes.ts'

const booleanQueryFlagSchema = z.enum(['true', 'false']).transform(v => v === 'true')

const unifiedSearchQuerySchema = z.object({
  q: z.string().max(512).default(''),
  sources: z
    .string()
    .max(256)
    .optional()
    .transform((raw) => {
      if (!raw || raw.trim().length === 0) return undefined
      return raw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    })
    .pipe(z.array(academicApiSourceKindSchema).max(10).optional()),
  includeExternal: booleanQueryFlagSchema.optional(),
  includeSaved: booleanQueryFlagSchema.optional(),
  includeGuidelines: booleanQueryFlagSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  population: z.enum(['adult', 'pediatric', 'all-only']).optional(),
})

const listPapersQuerySchema = z.object({
  topicId: z.string().trim().min(1).max(256).optional(),
  readingStatus: researchReadingStatusSchema.optional(),
  q: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

const listEvidenceQuerySchema = z.object({
  paperId: z.string().trim().min(1).max(256).optional(),
  reviewStatus: researchEvidenceReviewStatusSchema.optional(),
  q: z.string().max(512).optional(),
})

const listWikiQuerySchema = z.object({
  q: z.string().max(512).optional(),
})

function nonEmptyQueryParam(context: Context, key: string): string | undefined {
  const val = context.req.query(key)
  return val !== undefined && val.length > 0 ? val : undefined
}

async function parseJsonBody(context: Context): Promise<unknown> {
  const raw = await context.req.text()
  if (raw.trim().length === 0) return {}
  return JSON.parse(raw)
}

function handleResearchError(context: Context, error: unknown) {
  if (error instanceof ResearchError) {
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
            .map(i => `${i.path.join('.') || 'request'}: ${i.message}`)
            .join('; '),
        },
      },
      400,
    )
  }
  // Never leak raw internal error messages in 500 HTTP responses
  return context.json(
    { error: { code: 'RESEARCH_INTERNAL_ERROR', message: '科研模块内部服务异常，请稍后重试。' } },
    500,
  )
}

export function createResearchRouter(options: {
  readonly identity: IdentityPort
  readonly research: ResearchPort
  readonly radar?: ResearchRadarService | undefined
}): Hono {
  const router = new Hono()
  const { identity, research, radar } = options

  async function resolveActor(context: Context): Promise<ResearchActorContext> {
    const resolved = await identity.resolveRequestActor(
      context.req.raw.headers,
      context.req.raw.method,
      context.req.path,
    )
    if (!resolved) {
      throw new ResearchError('UNAUTHORIZED', '请先登录后访问临床科研与指南情报模块。', 401)
    }
    return {
      actorId: resolved.actorId,
      workspaceId: resolved.workspaceId,
      epoch: resolved.epoch,
      roleCode: resolved.roleCode,
    }
  }

  // --- Unified Search (Academic APIs + Saved Library + Offline Guidelines) ---

  router.get('/api/research/v1/search', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const parsedQuery = unifiedSearchQuerySchema.parse({
        q: context.req.query('q') ?? '',
        sources: nonEmptyQueryParam(context, 'sources'),
        includeExternal: nonEmptyQueryParam(context, 'includeExternal'),
        includeSaved: nonEmptyQueryParam(context, 'includeSaved'),
        includeGuidelines: nonEmptyQueryParam(context, 'includeGuidelines'),
        limit: nonEmptyQueryParam(context, 'limit'),
        population: nonEmptyQueryParam(context, 'population'),
      })

      const result = await research.unifiedSearch(actor, {
        query: parsedQuery.q,
        ...(parsedQuery.sources !== undefined ? { sources: parsedQuery.sources } : {}),
        ...(parsedQuery.includeExternal !== undefined ? { includeExternal: parsedQuery.includeExternal } : {}),
        ...(parsedQuery.includeSaved !== undefined ? { includeSaved: parsedQuery.includeSaved } : {}),
        ...(parsedQuery.includeGuidelines !== undefined ? { includeGuidelines: parsedQuery.includeGuidelines } : {}),
        ...(parsedQuery.limit !== undefined ? { limitPerSource: parsedQuery.limit } : {}),
        ...(parsedQuery.population !== undefined ? { population: parsedQuery.population } : {}),
      })
      return context.json(result)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  // --- Topics ---

  router.get('/api/research/v1/topics', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const topics = research.listTopics(actor)
      return context.json({ topics })
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.post('/api/research/v1/topics', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = createResearchTopicRequestSchema.parse(await parseJsonBody(context))
      const topic = research.createTopic(actor, body)
      return context.json(topic, 201)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.patch('/api/research/v1/topics/:topicId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = updateResearchTopicRequestSchema.parse(await parseJsonBody(context))
      const updated = research.updateTopic(actor, context.req.param('topicId'), body)
      return context.json(updated)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.delete('/api/research/v1/topics/:topicId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const result = research.deleteTopic(actor, context.req.param('topicId'))
      return context.json(result)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.post('/api/research/v1/topics/:topicId/sync', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const result = await research.syncTopic(actor, context.req.param('topicId'))
      return context.json(result)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  // --- Papers ---

  router.get('/api/research/v1/papers', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const parsedQuery = listPapersQuerySchema.parse({
        topicId: nonEmptyQueryParam(context, 'topicId'),
        readingStatus: nonEmptyQueryParam(context, 'readingStatus'),
        q: nonEmptyQueryParam(context, 'q'),
        limit: nonEmptyQueryParam(context, 'limit'),
      })
      const papers = research.listPapers(actor, {
        topicId: parsedQuery.topicId,
        readingStatus: parsedQuery.readingStatus,
        query: parsedQuery.q,
        limit: parsedQuery.limit,
      })
      return context.json({ papers })
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.get('/api/research/v1/papers/:paperId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const paper = research.getPaper(actor, context.req.param('paperId'))
      return context.json(paper)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.post('/api/research/v1/papers', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = saveResearchPaperRequestSchema.parse(await parseJsonBody(context))
      const result = research.savePaper(actor, body)
      return context.json(result, result.action === 'inserted' ? 201 : 200)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.patch('/api/research/v1/papers/:paperId/status', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = updatePaperStatusRequestSchema.parse(await parseJsonBody(context))
      const updated = research.updatePaperStatus(actor, context.req.param('paperId'), body)
      return context.json(updated)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  // --- Optional Firecrawl Web Acquisition ---

  router.post('/api/research/v1/acquire/web', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = acquireWebRequestSchema.parse(await parseJsonBody(context))
      const result = await research.acquireWebDocument(actor, body)
      return context.json(result)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  // --- Evidence Records (Clinical Knowledge Firewall enforced) ---

  router.get('/api/research/v1/evidence', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const parsedQuery = listEvidenceQuerySchema.parse({
        paperId: nonEmptyQueryParam(context, 'paperId'),
        reviewStatus: nonEmptyQueryParam(context, 'reviewStatus'),
        q: nonEmptyQueryParam(context, 'q'),
      })
      const evidence = research.listEvidence(actor, {
        paperId: parsedQuery.paperId,
        reviewStatus: parsedQuery.reviewStatus,
        query: parsedQuery.q,
      })
      return context.json({
        evidence,
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      })
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.post('/api/research/v1/evidence', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = createEvidenceRecordRequestSchema.parse(await parseJsonBody(context))
      const created = research.createEvidence(actor, body)
      return context.json(created, 201)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.patch('/api/research/v1/evidence/:evidenceId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = updateEvidenceRecordRequestSchema.parse(await parseJsonBody(context))
      const updated = research.updateEvidence(actor, context.req.param('evidenceId'), body)
      return context.json(updated)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.get('/api/research/v1/evidence/:evidenceId/offline-candidate-draft', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const draft = research.exportOfflineKnowledgeCandidateDraft(actor, context.req.param('evidenceId'))
      return context.json(draft)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  // --- LLM Wiki ---

  router.get('/api/research/v1/wiki', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const parsedQuery = listWikiQuerySchema.parse({
        q: nonEmptyQueryParam(context, 'q'),
      })
      const listed = research.listWikiPages(actor, parsedQuery.q)
      return context.json({
        pages: listed.pages,
        ...(listed.hits !== undefined ? { hits: listed.hits } : {}),
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      })
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.post('/api/research/v1/wiki', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = upsertLlmWikiPageRequestSchema.parse(await parseJsonBody(context))
      const slug = body.slug ?? slugifyWikiTitle(body.title)
      const page = research.upsertWikiPage(actor, slug, body)
      return context.json(page, 201)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.get('/api/research/v1/wiki/:slug', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const page = research.getWikiPage(actor, context.req.param('slug'))
      return context.json(page)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.put('/api/research/v1/wiki/:slug', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = upsertLlmWikiPageRequestSchema.parse(await parseJsonBody(context))
      const page = research.upsertWikiPage(actor, context.req.param('slug'), body)
      return context.json(page)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.delete('/api/research/v1/wiki/:slug', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const deleted = research.deleteWikiPage(actor, context.req.param('slug'))
      return context.json(deleted)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  // --- Source Connector Config (secrets strictly redacted; PUT administrator-only) ---

  router.get('/api/research/v1/sources/config', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const config = research.getSourceConfig(actor)
      return context.json(config)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  router.put('/api/research/v1/sources/config', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = updateResearchSourceConfigRequestSchema.parse(await parseJsonBody(context))
      const config = research.updateSourceConfig(actor, body)
      return context.json(config)
    } catch (error) {
      return handleResearchError(context, error)
    }
  })

  // --- Phase 2: Research Studio, Research Bundles & Model Registry ---

  registerResearchStudioRoutes({
    router,
    identity,
    research,
    resolveActor,
    handleError: handleResearchError,
  })

  if (radar) {
    registerResearchRadarRoutes({
      router,
      identity,
      radar,
      resolveActor,
      handleError: handleResearchError,
    })
  }

  return router
}
