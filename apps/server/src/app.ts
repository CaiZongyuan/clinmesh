import { extname } from 'node:path'
import type { HealthResponse } from '@clinmesh/contracts/health'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { apiErrorBody, applyWidgetRuntimeSecurityHeaders, ensureRequestCorrelationId, invalidInputResponse, requestCorrelationId } from './http/http-helpers.ts'
import { CommandConflictError, CommandReceiptNotFoundError, WorkspaceContextError, readHisCommandReceipt, type CommandExecutor, type ModuleHost } from './kernel/index.ts'
import type { FhirInteropRuntime } from './modules/fhir-interop/ports.ts'
import { createIdentityRouter, IdentityError } from './modules/identity/index.ts'
import type { IdentityPort } from './modules/identity/ports.ts'
import type { VoicePort } from './modules/voice/ports.ts'
import { reportRuntimeError } from './runtime-error-reporting.ts'

export interface CreateAppOptions {
  readonly commands?: CommandExecutor | undefined
  readonly fhir?: FhirInteropRuntime | undefined
  readonly identity?: IdentityPort | undefined
  readonly moduleHost?: ModuleHost | undefined
  readonly voice?: VoicePort | undefined
  readonly webRoot?: string | undefined
}

const commandReceiptQuerySchema = z.object({
  idempotencyKey: z.string().min(8).max(128),
  operationId: z.string().min(1).max(128),
}).strict()

const requestCorrelationIds = new WeakMap<Request, string>()

function isServicePath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/') || path === '/fhir' || path.startsWith('/fhir/')
}

function disabledModuleResponse(context: Context, moduleId: string) {
  return context.json(
    apiErrorBody(context, 'MODULE_DISABLED', `Optional module "${moduleId}" is disabled in the active Runtime Assembly Profile`),
    503,
  )
}

function handleAppError(error: unknown, context: Context) {
  const correlationId = requestCorrelationIds.get(context.req.raw) ?? requestCorrelationId(context)
  reportRuntimeError({
    correlationId,
    error,
    method: context.req.method,
    route: context.req.routePath,
    scope: 'http',
  })
  context.header('X-Correlation-Id', correlationId)
  if (context.req.path === '/fhir' || context.req.path.startsWith('/fhir/')) {
    return context.json(
      {
        resourceType: 'OperationOutcome' as const,
        issue: [{ severity: 'error' as const, code: 'exception', diagnostics: 'The FHIR request could not be completed' }],
      },
      500,
      { 'Content-Type': 'application/fhir+json' },
    )
  }
  return context.json({
    error: { code: 'INTERNAL_ERROR', correlationId, message: 'The ClinMesh request could not be completed' },
  }, 500)
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const app = new Hono()

  app.use('*', async (context, next) => {
    const correlationId = ensureRequestCorrelationId(context)
    requestCorrelationIds.set(context.req.raw, correlationId)
    await next()
    context.header('X-Correlation-Id', correlationId)
  })
  app.onError(handleAppError)

  app.get('/api/health', (context) => {
    const response: HealthResponse = { service: 'clinmesh-server', status: 'ok', fhirVersion: '5.0.0' }
    return context.json(response)
  })

  if (options.moduleHost !== undefined) {
    app.route('/', options.moduleHost.app)
    const booted = options.moduleHost.bootedModules
    if (!booted.includes('drg-cn')) app.all('/api/his/v1/inpatient/admissions/:admissionId/drg/*', c => disabledModuleResponse(c, 'drg-cn'))
    if (!booted.includes('voice')) app.all('/api/voice/*', c => disabledModuleResponse(c, 'voice'))
    if (!booted.includes('fhir-interop')) app.all('/fhir/R5/*', c => disabledModuleResponse(c, 'fhir-interop'))
    if (!booted.includes('lakehouse')) app.all('/api/data/v1/lakehouse/*', c => disabledModuleResponse(c, 'lakehouse'))
    if (!booted.includes('agent-mirage')) app.all('/api/agent/mirage/*', c => disabledModuleResponse(c, 'agent-mirage'))
  } else {
    if (options.identity !== undefined) {
      app.route('/', createIdentityRouter({ identity: options.identity }))
    }
    let standaloneFhirApp: Promise<Hono> | undefined
    app.all('/fhir/R5/*', async (context) => {
      standaloneFhirApp ??= import('./modules/fhir-interop/index.ts').then(({ createFhirInteropRouter }) => {
        const sub = new Hono()
        sub.onError(handleAppError)
        sub.route('/', createFhirInteropRouter(options.fhir === undefined ? {} : { fhir: options.fhir }))
        return sub
      })
      return (await standaloneFhirApp).fetch(context.req.raw)
    })
  }

  if (options.identity !== undefined && options.commands !== undefined) {
    const { identity, commands } = options
    app.get('/api/his/v1/command-receipts', async (context) => {
      try {
        const query = commandReceiptQuerySchema.parse(context.req.query())
        const actor = await identity.resolveReceiptActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
          query.operationId,
        )
        return context.json(readHisCommandReceipt(commands, actor, query.operationId, query.idempotencyKey))
      } catch (error) {
        if (error instanceof z.ZodError) return invalidInputResponse(context, undefined, error)
        if (error instanceof IdentityError || error instanceof CommandReceiptNotFoundError) {
          return context.json(apiErrorBody(context, error.code, error.message), error.status)
        }
        if (error instanceof CommandConflictError || error instanceof WorkspaceContextError) {
          return context.json(apiErrorBody(context, error.code, error.message), 409)
        }
        throw error
      }
    })
  }

  if (options.webRoot !== undefined) {
    app.use('/assets/*', async (context, next) => {
      await next()
      if (context.req.method === 'GET' || context.req.method === 'HEAD') {
        context.header('Access-Control-Allow-Origin', '*')
        context.header('Cache-Control', 'public, max-age=31536000, immutable')
      }
    })
    app.use('/widget-runtime/*', async (context, next) => {
      await next()
      if (context.req.method === 'GET' || context.req.method === 'HEAD') {
        applyWidgetRuntimeSecurityHeaders(context)
      }
    })
    app.use('*', async (context, next) => {
      await next()
      if (context.req.method !== 'GET' && context.req.method !== 'HEAD') return
      const contentType = context.res.headers.get('content-type') ?? ''
      if (context.req.path === '/' || context.req.path === '/index.html' || contentType.includes('text/html')) {
        context.header('Cache-Control', 'no-cache, no-store, must-revalidate')
        context.header('Pragma', 'no-cache')
        context.header('Expires', '0')
      }
    })
    app.use('*', serveStatic({ root: options.webRoot, precompressed: true }))
    const serveEntryPoint = serveStatic({ root: options.webRoot, path: 'index.html' })
    app.get('*', async (context, next) => {
      if (isServicePath(context.req.path) || extname(context.req.path) !== '') return context.notFound()
      const response = await ((await serveEntryPoint(context, next)) ?? context.notFound())
      response.headers.set('Cache-Control', 'no-cache, no-store, must-revalidate')
      response.headers.set('Pragma', 'no-cache')
      response.headers.set('Expires', '0')
      return response
    })
  }

  return app
}
