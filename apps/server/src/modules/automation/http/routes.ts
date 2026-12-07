import {
  actorInboxStateSchema,
  coordinatedTaskStatusSchema,
  createAutomationScheduleRequestSchema,
  createWebhookChannelRequestSchema,
} from '@clinmesh/contracts/automation'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { z, ZodError } from 'zod'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { AutomationError, type AutomationActorContext, type AutomationPort } from '../ports.ts'

async function parseJsonBody(context: Context): Promise<unknown> {
  const raw = await context.req.text()
  if (raw.trim().length === 0) return {}
  return JSON.parse(raw)
}

function handleAutomationError(context: Context, error: unknown) {
  if (error instanceof AutomationError) {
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
    error: { code: 'AUTOMATION_ERROR', message: '定时与消息协作服务发生内部错误，请稍后重试。' },
  }, 500)
}

const approveTaskBodySchema = z.object({
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(1_000).optional(),
}).strict()

const updateInboxStateSchema = z.object({
  state: actorInboxStateSchema,
}).strict()

const snoozeInboxSchema = z.object({
  minutes: z.number().int().min(5).max(7 * 24 * 60).default(180),
}).strict()

export function createAutomationRouter(options: {
  readonly identity: IdentityPort
  readonly automation: AutomationPort
}): Hono {
  const router = new Hono()
  const { identity, automation } = options

  async function resolveActor(context: Context): Promise<AutomationActorContext> {
    const resolved = await identity.resolveRequestActor(
      context.req.raw.headers,
      context.req.raw.method,
      context.req.path,
    )
    if (!resolved) {
      throw new AutomationError('UNAUTHORIZED', '请先登录后访问定时与消息提醒服务。', 401)
    }
    return {
      actorId: resolved.actorId,
      workspaceId: resolved.workspaceId,
      epoch: resolved.epoch,
      roleCode: resolved.roleCode,
    }
  }

  /* ========================= Schedules ========================= */
  router.get('/api/automation/v1/schedules', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const mineOnly = context.req.query('scope') === 'mine'
      const schedules = automation.listSchedules(actor.workspaceId, {
        actorId: mineOnly ? actor.actorId : undefined,
      })
      return context.json({ schedules })
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.post('/api/automation/v1/schedules', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = createAutomationScheduleRequestSchema.parse(await parseJsonBody(context))
      const schedule = automation.createSchedule(actor, body)
      return context.json({ schedule }, 201)
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.post('/api/automation/v1/schedules/:scheduleId/pause', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const schedule = automation.pauseSchedule(actor, context.req.param('scheduleId'))
      return context.json({ schedule })
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.post('/api/automation/v1/schedules/:scheduleId/resume', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const schedule = automation.resumeSchedule(actor, context.req.param('scheduleId'))
      return context.json({ schedule })
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.post('/api/automation/v1/schedules/:scheduleId/run-now', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const result = await automation.runScheduleNow(actor, context.req.param('scheduleId'))
      return context.json(result)
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.delete('/api/automation/v1/schedules/:scheduleId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const result = automation.deleteSchedule(actor, context.req.param('scheduleId'))
      return context.json(result)
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.post('/api/automation/v1/schedules/tick', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await resolveActor(context)
      const result = await automation.tickDueSchedules()
      return context.json(result)
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  /* ========================= Coordinated Tasks & Approvals ========================= */
  router.get('/api/automation/v1/tasks', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const rawStatus = context.req.query('status')?.trim()
      const status = rawStatus ? coordinatedTaskStatusSchema.parse(rawStatus) : undefined
      const tasks = automation.listTasks(actor.workspaceId, { status })
      return context.json({ tasks })
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.post('/api/automation/v1/tasks/:taskId/approve', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = approveTaskBodySchema.parse(await parseJsonBody(context))
      const task = automation.resolveTaskApproval(actor, context.req.param('taskId'), body.decision, body.note)
      return context.json({ task })
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  /* ========================= Per-Actor Inbox ========================= */
  router.get('/api/automation/v1/inbox', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const rawState = context.req.query('state')?.trim()
      const state = rawState === 'all' || !rawState ? 'all' : actorInboxStateSchema.parse(rawState)
      const items = automation.listInbox(actor.workspaceId, actor.actorId, { state })
      const unreadCount = automation.unreadInboxCount(actor.workspaceId, actor.actorId)
      return context.json({ items, unreadCount })
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.patch('/api/automation/v1/inbox/:inboxItemId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const { state } = updateInboxStateSchema.parse(await parseJsonBody(context))
      const item = automation.markInboxState(actor, context.req.param('inboxItemId'), state)
      return context.json({ item })
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.post('/api/automation/v1/inbox/:inboxItemId/snooze', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const { minutes } = snoozeInboxSchema.parse(await parseJsonBody(context))
      const item = automation.snoozeInboxItem(actor, context.req.param('inboxItemId'), minutes)
      return context.json({ item })
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  /* ========================= External Webhook Channels ========================= */
  router.get('/api/automation/v1/webhooks', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const webhooks = automation.listWebhooks(actor.workspaceId)
      return context.json({ webhooks })
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.post('/api/automation/v1/webhooks', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = createWebhookChannelRequestSchema.parse(await parseJsonBody(context))
      const webhook = automation.createWebhook(actor, body)
      return context.json({ webhook }, 201)
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.delete('/api/automation/v1/webhooks/:channelId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const result = automation.deleteWebhook(actor, context.req.param('channelId'))
      return context.json(result)
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  router.post('/api/automation/v1/webhooks/:channelId/test', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const result = await automation.testWebhook(actor, context.req.param('channelId'))
      return context.json(result)
    } catch (error) {
      return handleAutomationError(context, error)
    }
  })

  return router
}
