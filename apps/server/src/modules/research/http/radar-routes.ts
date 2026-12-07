import {
  actorFeedStatusSchema,
  createResearchSubscriptionRequestSchema,
  researchPushModeSchema,
} from '@clinmesh/contracts/retrieval'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { IdentityPort } from '../../identity/ports.ts'
import type { ResearchRadarService } from '../application/research-radar-service.ts'
import type { ResearchActorContext } from '../ports.ts'

async function parseJsonBody(context: Context): Promise<unknown> {
  const raw = await context.req.text()
  if (raw.trim().length === 0) return {}
  return JSON.parse(raw)
}

const updateSubscriptionSchema = z.object({
  enabled: z.boolean().optional(),
  pushMode: researchPushModeSchema.optional(),
  filterKeywords: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
  cadence: z.string().trim().min(1).max(64).optional(),
}).strict()

const updateFeedItemSchema = z.object({
  status: actorFeedStatusSchema.optional(),
  starred: z.boolean().optional(),
}).strict()

const syncRadarBodySchema = z.object({
  sourceId: z.string().trim().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict()

const generateDigestBodySchema = z.object({
  period: z.enum(['daily', 'weekly']).default('daily'),
}).strict()

export function registerResearchRadarRoutes(options: {
  readonly router: Hono
  readonly identity: IdentityPort
  readonly radar: ResearchRadarService
  readonly resolveActor: (context: Context) => Promise<ResearchActorContext>
  readonly handleError: (context: Context, error: unknown) => Response
}): void {
  const { router, identity, radar, resolveActor, handleError } = options

  router.get('/api/research/v1/radar/subscriptions', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const subscriptions = radar.listSubscriptions(actor)
      return context.json({ subscriptions })
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/research/v1/radar/subscriptions', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = createResearchSubscriptionRequestSchema.parse(await parseJsonBody(context))
      const subscription = radar.createSubscription(actor, body)
      return context.json({ subscription }, 201)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/research/v1/radar/bootstrap-defaults', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const result = await radar.bootstrapDefaultSubscriptions(actor)
      return context.json(result, result.created > 0 || result.seededFeedItems > 0 ? 201 : 200)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.patch('/api/research/v1/radar/subscriptions/:id', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = updateSubscriptionSchema.parse(await parseJsonBody(context))
      const subscription = radar.updateSubscription(actor, context.req.param('id'), body)
      return context.json({ subscription })
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.delete('/api/research/v1/radar/subscriptions/:id', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const result = radar.deleteSubscription(actor, context.req.param('id'))
      return context.json(result)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/research/v1/radar/sync', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = syncRadarBodySchema.parse(await parseJsonBody(context))
      const result = await radar.syncDueSources(actor.workspaceId, body)
      return context.json(result)
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.get('/api/research/v1/radar/feed', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const rawStatus = context.req.query('status')?.trim()
      const status = rawStatus === 'all' || !rawStatus ? 'all' : actorFeedStatusSchema.parse(rawStatus)
      const rawLimit = context.req.query('limit')
      const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 50
      const items = radar.listActorFeed(actor, {
        status,
        limit: Number.isFinite(limit) ? limit : 50,
      })
      return context.json({ items })
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.patch('/api/research/v1/radar/feed/:feedItemId', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = updateFeedItemSchema.parse(await parseJsonBody(context))
      const item = radar.updateActorFeedItem(actor, context.req.param('feedItemId'), body)
      return context.json({ item })
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.get('/api/research/v1/radar/digests', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      const actor = await resolveActor(context)
      const digests = radar.listDigests(actor)
      return context.json({ digests })
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/research/v1/radar/digests/generate', async (context) => {
    context.header('Cache-Control', 'private, no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const { period } = generateDigestBodySchema.parse(await parseJsonBody(context))
      const digest = await radar.generateDigest(actor.workspaceId, actor.actorId, period)
      return context.json({ digest }, 201)
    } catch (error) {
      return handleError(context, error)
    }
  })
}
