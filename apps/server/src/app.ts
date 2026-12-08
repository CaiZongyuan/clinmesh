import { extname } from 'node:path'
import type { HealthResponse } from '@clinmesh/contracts/health'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { createHisOperationsListHandler } from './http/his-operations-handler.ts'
import { apiErrorBody, applyWidgetRuntimeSecurityHeaders, ensureRequestCorrelationId, invalidInputResponse, requestCorrelationId } from './http/http-helpers.ts'
import { createWorkspaceClockHandler } from './http/workspace-clock-handler.ts'
import {
  CommandConflictError,
  CommandReceiptNotFoundError,
  ModuleDisabledError,
  TELEMETRY_LOG_EVENTS,
  WorkspaceContextError,
  readHisCommandReceipt,
  safeTelemetryErrorCode,
  safeTelemetryErrorType,
  type BusinessClock,
  type ClinMeshTelemetry,
  type CommandExecutor,
  type ModuleHost,
} from './kernel/index.ts'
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
  readonly telemetry?: ClinMeshTelemetry | undefined
  readonly voice?: RuntimeVoiceHandle | undefined
  readonly webRoot?: string | undefined
}

const commandReceiptQuerySchema = z.object({
  idempotencyKey: z.string().min(8).max(128),
  operationId: z.string().min(1).max(128),
}).strict()

const requestCorrelationIds = new WeakMap<Request, string>()

function isServicePath(path: string): boolean {
  return (
    path === '/api'
    || path.startsWith('/api/')
    || path === '/fhir'
    || path.startsWith('/fhir/')
    || path === '/metrics'
    || path.startsWith('/metrics/')
  )
}

function resolveTelemetryHttpRoute(context: Context): string {
  const matched = context.req.matchedRoutes
  for (let index = matched.length - 1; index >= 0; index -= 1) {
    const candidate = matched[index]?.path
    if (candidate !== undefined && candidate !== '*' && candidate !== '/*' && !candidate.endsWith('/*')) {
      return candidate
    }
  }
  const routePath = context.req.routePath
  if (routePath !== '*' && routePath !== '/*' && !routePath.endsWith('/*')) {
    return routePath
  }
  return '/unmatched'
}

function createAppErrorHandler(telemetry?: ClinMeshTelemetry) {
  return function handleAppError(error: unknown, context: Context) {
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
    telemetry?.log('error', TELEMETRY_LOG_EVENTS.runtimeError, {
      correlationId,
      scope: 'http',
      method: context.req.method.toUpperCase(),
      route: resolveTelemetryHttpRoute(context),
      errorType: safeTelemetryErrorType(error),
      errorCode: safeTelemetryErrorCode(error),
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
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const app = new Hono()
  const handleAppError = createAppErrorHandler(options.telemetry)

  app.use('*', async (context, next) => {
    const correlationId = ensureRequestCorrelationId(context)
    requestCorrelationIds.set(context.req.raw, correlationId)
    if (options.telemetry === undefined) {
      await next()
      context.header('X-Correlation-Id', correlationId)
      return
    }
    await options.telemetry.runHttpSpan(
      {
        method: context.req.method,
        route: '/unmatched',
        correlationId,
      },
      async (setResult) => {
        await next()
        context.header('X-Correlation-Id', correlationId)
        setResult({
          route: resolveTelemetryHttpRoute(context),
          statusCode: context.res.status,
          ...(context.error === undefined ? {} : { error: context.error }),
        })
      },
    )
  })
  app.onError(handleAppError)

  // `/metrics` 仅在独立指标监听器（默认 127.0.0.1）提供；主业务服务端口必须确定返回 404。
  app.all('/metrics', context => context.notFound())
  app.all('/metrics/*', context => context.notFound())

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
