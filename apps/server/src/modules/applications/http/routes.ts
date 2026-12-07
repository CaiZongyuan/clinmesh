import {
  analyticalBatchQueryRequestSchema,
  appPackageImportConfirmRequestSchema,
  appPackageImportPreflightRequestSchema,
  appPlatformAnalyticsRequestSchema,
  appPlatformComputeRequestSchema,
  appPlatformResearchRequestSchema,
  appPlatformRetrievalRequestSchema,
  appTelemetryEventRequestSchema,
  compileAppTsxRequestSchema,
  createAppRequestSchema,
  forkAppRequestSchema,
  pinOpenUiToAppRequestSchema,
  publishAppRequestSchema,
  rollbackAppRequestSchema,
  saveAppDraftRequestSchema,
} from '@clinmesh/contracts/applications'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { z, ZodError } from 'zod'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { ApplicationsError } from '../application/applications-service.ts'
import type { ApplicationsActorContext, ApplicationsPort } from '../ports.ts'

const validateAppRequestSchema = z.object({
  manifest: saveAppDraftRequestSchema.shape.manifest.optional(),
  sourceFiles: saveAppDraftRequestSchema.shape.sourceFiles.optional(),
}).strict()

async function parseJsonBody(context: Context): Promise<unknown> {
  const raw = await context.req.text()
  if (raw.trim().length === 0) return {}
  return JSON.parse(raw)
}

function handleApplicationsError(context: Context, error: unknown) {
  if (error instanceof ApplicationsError) {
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
          message: error.issues.slice(0, 3).map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
        },
      },
      400,
    )
  }
  const message = error instanceof Error ? error.message : String(error)
  return context.json({ error: { code: 'APPLICATIONS_ERROR', message } }, 500)
}

export function createApplicationsRouter(options: {
  readonly identity: IdentityPort
  readonly applications: ApplicationsPort
}): Hono {
  const router = new Hono()
  const { identity, applications } = options

  async function resolveActor(context: Context): Promise<ApplicationsActorContext> {
    const resolved = await identity.resolveRequestActor(
      context.req.raw.headers,
      context.req.raw.method,
      context.req.path,
    )
    if (!resolved) {
      throw new ApplicationsError('UNAUTHORIZED', '请先登录后访问临床应用平台。', 403)
    }
    return {
      actorId: resolved.actorId,
      workspaceId: resolved.workspaceId,
      epoch: resolved.epoch,
      roleCode: resolved.roleCode,
    }
  }

  router.get('/api/apps/v1/apps', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const data = await applications.listApps(actor)
      return context.json(data)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.get('/api/apps/v1/models', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const models = await applications.listModels(actor)
      return context.json({ models })
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.get('/api/apps/v1/playbooks', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      await resolveActor(context)
      return context.json({ playbooks: applications.listPlaybooks() })
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/apps', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = createAppRequestSchema.parse(await parseJsonBody(context))
      const created = await applications.createApp(actor, body)
      return context.json(created, 201)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.get('/api/apps/v1/apps/:appId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const versionParam = context.req.query('version')
      const versionNumber = versionParam ? Number(versionParam) : undefined
      const detail = await applications.getAppDetail(
        actor,
        context.req.param('appId'),
        versionNumber !== undefined && Number.isInteger(versionNumber) && versionNumber > 0 ? versionNumber : undefined,
      )
      return context.json(detail)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/apps/:appId/fork', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = forkAppRequestSchema.parse(await parseJsonBody(context))
      const forked = await applications.forkApp(actor, context.req.param('appId'), body)
      return context.json(forked, 201)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.put('/api/apps/v1/apps/:appId/draft', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = saveAppDraftRequestSchema.parse(await parseJsonBody(context))
      const updated = await applications.saveDraft(actor, context.req.param('appId'), body)
      return context.json(updated)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/apps/:appId/validate', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = validateAppRequestSchema.parse(await parseJsonBody(context))
      const report = await applications.validateApp(
        actor,
        context.req.param('appId'),
        body.manifest
          ? {
              manifest: body.manifest,
              ...(body.sourceFiles !== undefined ? { sourceFiles: body.sourceFiles } : {}),
            }
          : undefined,
      )
      return context.json(report)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/compile-tsx', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = compileAppTsxRequestSchema.parse(await parseJsonBody(context))
      const compiled = await applications.compileTsx(actor, body)
      return context.json(compiled)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/apps/:appId/publish', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = publishAppRequestSchema.parse(await parseJsonBody(context))
      const published = await applications.publishApp(actor, context.req.param('appId'), body)
      return context.json(published)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/apps/:appId/rollback', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = rollbackAppRequestSchema.parse(await parseJsonBody(context))
      const rolled = await applications.rollbackApp(actor, context.req.param('appId'), body)
      return context.json(rolled)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.delete('/api/apps/v1/apps/:appId', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const deleted = await applications.deleteApp(actor, context.req.param('appId'))
      return context.json(deleted)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/pin-openui', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = pinOpenUiToAppRequestSchema.parse(await parseJsonBody(context))
      const updated = await applications.pinOpenUiBlock(actor, body)
      return context.json(updated)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/query/batch', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = analyticalBatchQueryRequestSchema.parse(await parseJsonBody(context))
      const result = await applications.runBatchQueries(actor, body)
      return context.json(result)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/apps/:appId/platform/analytics', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = appPlatformAnalyticsRequestSchema.parse(await parseJsonBody(context))
      const result = await applications.executePlatformAnalytics(actor, context.req.param('appId'), body)
      return context.json(result)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/apps/:appId/platform/research', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = appPlatformResearchRequestSchema.parse(await parseJsonBody(context))
      const result = await applications.executePlatformResearch(actor, context.req.param('appId'), body)
      return context.json(result)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/apps/:appId/platform/retrieval', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = appPlatformRetrievalRequestSchema.parse(await parseJsonBody(context))
      const result = await applications.executePlatformRetrieval(actor, context.req.param('appId'), body)
      return context.json(result)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/apps/:appId/platform/compute', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = appPlatformComputeRequestSchema.parse(await parseJsonBody(context))
      const result = await applications.executePlatformCompute(actor, context.req.param('appId'), body)
      return context.json(result)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/apps/:appId/telemetry', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = appTelemetryEventRequestSchema.parse(await parseJsonBody(context))
      const summary = await applications.recordTelemetry(actor, context.req.param('appId'), body)
      return context.json(summary)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.get('/api/apps/v1/apps/:appId/export-package', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const versionParam = context.req.query('version')
      const versionNumber = versionParam ? Number(versionParam) : undefined
      const pkg = await applications.exportAppPackage(
        actor,
        context.req.param('appId'),
        versionNumber !== undefined && Number.isInteger(versionNumber) && versionNumber > 0 ? versionNumber : undefined,
      )
      return context.json(pkg)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.get('/api/apps/v1/apps/:appId/export-source', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const actor = await resolveActor(context)
      const versionParam = context.req.query('version')
      const versionNumber = versionParam ? Number(versionParam) : undefined
      const exported = await applications.exportNativeSource(
        actor,
        context.req.param('appId'),
        versionNumber !== undefined && Number.isInteger(versionNumber) && versionNumber > 0 ? versionNumber : undefined,
      )
      return context.json(exported)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/packages/import/preflight', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = appPackageImportPreflightRequestSchema.parse(await parseJsonBody(context))
      const preflight = await applications.preflightImportAppPackage(actor, body.packageJson)
      return context.json(preflight)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  router.post('/api/apps/v1/packages/import/confirm', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await resolveActor(context)
      const body = appPackageImportConfirmRequestSchema.parse(await parseJsonBody(context))
      const imported = await applications.confirmImportAppPackage(actor, body)
      return context.json(imported, 201)
    } catch (error) {
      return handleApplicationsError(context, error)
    }
  })

  return router
}
