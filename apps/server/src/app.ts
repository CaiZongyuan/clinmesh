import type { HealthResponse } from '@clinmesh/contracts/health'
import { Hono } from 'hono'
import {
  createAppErrorHandler,
  createCommandReceiptsHandler,
  createRequestContextMiddleware,
  mountStaticWebAssets,
} from './http/app-runtime-handlers.ts'
import { createHisOperationsListHandler } from './http/his-operations-handler.ts'
import { createInboundReliabilityHandlers } from './http/inbound-reliability-handler.ts'
import { createWorkspaceClockHandler } from './http/workspace-clock-handler.ts'
import type {
  BusinessClock,
  ClinMeshTelemetry,
  CommandExecutor,
  InboundReliabilityPort,
  ModuleHost,
} from './kernel/index.ts'
import { createIdentityRouter } from './modules/identity/index.ts'
import type { IdentityPort } from './modules/identity/ports.ts'
import { loadOptionalPluginEntry } from './optional-plugin-loader.ts'
import type { RuntimeFhirInteropRuntime, RuntimeVoiceHandle } from './optional-plugin-ports.ts'

export interface CreateAppOptions {
  readonly businessClock?: BusinessClock | undefined
  readonly commands?: CommandExecutor | undefined
  readonly fhir?: RuntimeFhirInteropRuntime | undefined
  readonly identity?: IdentityPort | undefined
  readonly inboundReliability?: InboundReliabilityPort | undefined
  readonly moduleHost?: ModuleHost | undefined
  readonly telemetry?: ClinMeshTelemetry | undefined
  readonly voice?: RuntimeVoiceHandle | undefined
  readonly webRoot?: string | undefined
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const app = new Hono()
  const handleAppError = createAppErrorHandler(options.telemetry)

  app.use('*', createRequestContextMiddleware(options.telemetry))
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

  if (options.identity !== undefined && options.inboundReliability !== undefined) {
    const inboundHandlers = createInboundReliabilityHandlers(options.identity, options.inboundReliability)
    app.get('/api/his/v1/inbound/sources', inboundHandlers.listSources)
    app.get('/api/his/v1/inbound/dead-letters', inboundHandlers.listDeadLetters)
    app.post('/api/his/v1/inbound/sources/actions/backfill', inboundHandlers.triggerBackfill)
    app.post('/api/his/v1/inbound/dead-letters/:deadLetterId/actions/retry', inboundHandlers.retryDeadLetter)
    app.post('/api/his/v1/inbound/dead-letters/:deadLetterId/actions/discard', inboundHandlers.discardDeadLetter)
  }

  if (options.identity !== undefined && options.commands !== undefined) {
    app.get('/api/his/v1/command-receipts', createCommandReceiptsHandler(options.identity, options.commands))
  }

  if (options.webRoot !== undefined) {
    mountStaticWebAssets(app, options.webRoot, options.identity?.getLaunchFrameAncestors?.())
  }

  return app
}
