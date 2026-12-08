import { extname } from 'node:path'
import type { HealthResponse } from '@clinmesh/contracts/health'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { createHisOperationsListHandler } from './http/his-operations-handler.ts'
import { apiErrorBody, applyWidgetRuntimeSecurityHeaders, ensureRequestCorrelationId, invalidInputResponse, requestCorrelationId } from './http/http-helpers.ts'
import { createWorkspaceClockHandler } from './http/workspace-clock-handler.ts'
import { CommandConflictError, CommandReceiptNotFoundError, ModuleDisabledError, WorkspaceContextError, readHisCommandReceipt, type BusinessClock, type CommandExecutor, type ModuleHost } from './kernel/index.ts'
import { createIdentityRouter, IdentityError } from './modules/identity/index.ts'
import type { IdentityPort } from './modules/identity/ports.ts'
import { loadOptionalPluginEntry } from './optional-plugin-loader.ts'
import type { RuntimeFhirInteropRuntime, RuntimeVoiceHandle } from './optional-plugin-ports.ts'
import { reportRuntimeError } from './runtime-error-reporting.ts'

export interface CreateAppOptions {
  readonly businessClock?: BusinessClock | undefined
  readonly commands?: CommandExecutor | undefined
  readonly fhir?: RuntimeFhirInteropRuntime | undefined
  readonly identity?: IdentityPort | undefined
  readonly moduleHost?: ModuleHost | undefined
  readonly voice?: RuntimeVoiceHandle | undefined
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

function handleAppError(error: unknown, context: Context) {
  const correlationId = requestCorrelationIds.get(context.req.raw) ?? requestCorrelationId(context)
  if (error instanceof ModuleDisabledError) {
    context.header('X-Correlation-Id', correlationId)
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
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
    options.moduleHost.mountRoutes(app)
  } else {
    if (options.identity !== undefined) {
      app.route('/', createIdentityRouter({ identity: options.identity }))
    }
    let standaloneFhirApp: Promise<Hono> | undefined
    app.all('/fhir/R5/*', async (context) => {
      standaloneFhirApp ??= loadOptionalPluginEntry<{
        createFhirInteropRouter: (opts?: { fhir?: RuntimeFhirInteropRuntime }) => Hono
      }>('fhir-interop').then(({ createFhirInteropRouter }) => {
        const sub = new Hono()
        sub.onError(handleAppError)
        sub.route('/', createFhirInteropRouter(options.fhir === undefined ? {} : { fhir: options.fhir }))
        return sub
      })
      return (await standaloneFhirApp).fetch(context.req.raw)
    })
  }

  if (options.identity !== undefined) {
    app.get('/api/his/v1/operations', createHisOperationsListHandler(options.identity, options.moduleHost))
  }

  if (options.identity !== undefined && options.businessClock !== undefined) {
    app.get('/api/his/v1/workspace/clock', createWorkspaceClockHandler(options.identity, options.businessClock))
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
        if (error instanceof z.ZodError) return invalidInputResponse(context)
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
      }
    })
    app.use('/widget-runtime/*', async (context, next) => {
      await next()
      if (context.req.method === 'GET' || context.req.method === 'HEAD') {
        applyWidgetRuntimeSecurityHeaders(context)
      }
    })
    app.use('*', serveStatic({ root: options.webRoot, precompressed: true }))
    const serveEntryPoint = serveStatic({ root: options.webRoot, path: 'index.html' })
    app.get('*', async (context, next) => {
      if (isServicePath(context.req.path) || extname(context.req.path) !== '') return context.notFound()
      return (await serveEntryPoint(context, next)) ?? context.notFound()
    })
  }

  return app
}
