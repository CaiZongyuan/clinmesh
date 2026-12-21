import type { HealthResponse } from '@clinmesh/contracts/health'
import { Hono } from 'hono'
import {
  createAgentActionApproveHandler,
  createAgentActionListHandler,
  createAgentActionProposeHandler,
  createAgentActionRejectHandler,
} from './http/agent-action-proposal-handler.ts'
import {
  createAppErrorHandler,
  createCommandReceiptsHandler,
  createRequestContextMiddleware,
  createWebBuildVersionReader,
  mountStaticWebAssets,
  mountPatientAssets,
} from './http/app-runtime-handlers.ts'
import { createDemoProfileGuardMiddleware } from './http/demo-profile-guard.ts'
import { createHisOperationsListHandler } from './http/his-operations-handler.ts'
import { createInboundReliabilityHandlers } from './http/inbound-reliability-handler.ts'
import { createWorkspaceErrorHandler } from './http/workspace-error-handler.ts'
import { createWorkspaceEventsHandler } from './http/workspace-events-handler.ts'
import { createWorkspaceClockHandler } from './http/workspace-clock-handler.ts'
import type {
  AgentActionProposalService,
  BusinessClock,
  ClinMeshTelemetry,
  CommandExecutor,
  InboundReliabilityPort,
  ModuleHost,
  OutboxDispatcher,
} from './kernel/index.ts'
import { createIdentityRouter } from './modules/identity/index.ts'
import type { IdentityPort } from './modules/identity/ports.ts'
import { loadOptionalPluginEntry } from './optional-plugin-loader.ts'
import type { RuntimeFhirInteropRuntime, RuntimeVoiceHandle } from './optional-plugin-ports.ts'

export interface CreateAppOptions {
  readonly dispatcher?: OutboxDispatcher | undefined
  readonly agentActionProposals?: AgentActionProposalService | undefined
  readonly businessClock?: BusinessClock | undefined
  readonly commands?: CommandExecutor | undefined
  readonly fhir?: RuntimeFhirInteropRuntime | undefined
  readonly identity?: IdentityPort | undefined
  readonly inboundReliability?: InboundReliabilityPort | undefined
  readonly moduleHost?: ModuleHost | undefined
  readonly telemetry?: ClinMeshTelemetry | undefined
  readonly voice?: RuntimeVoiceHandle | undefined
  readonly patientRoot?: string | undefined
  readonly webRoot?: string | undefined
}

export function createApp(options: CreateAppOptions = {}) {
  const app = new Hono()
  const workspaceEvents = new AbortController()
  const handleAppError = createAppErrorHandler(options.telemetry)
  const readWebBuildVersion = options.webRoot !== undefined
    ? createWebBuildVersionReader(options.webRoot)
    : undefined

  app.use('*', createRequestContextMiddleware(options.telemetry, readWebBuildVersion))
  app.onError(handleAppError)

  // `/metrics` 仅在独立指标监听器（默认 127.0.0.1）提供；主业务服务端口必须确定返回 404。
  app.all('/metrics', context => context.notFound())
  app.all('/metrics/*', context => context.notFound())

  app.get('/api/health', (context) => {
    const response: HealthResponse = { service: 'clinmesh-server', status: 'ok', fhirVersion: '5.0.0' }
    return context.json(response)
  })

  if (options.moduleHost !== undefined) {
    app.use('*', createDemoProfileGuardMiddleware(options.moduleHost.demoProfile))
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
    app.post('/api/his/v1/workspace/errors', createWorkspaceErrorHandler(options.identity))
  }

  if (options.identity !== undefined && options.businessClock !== undefined) {
    app.get('/api/his/v1/workspace/events', createWorkspaceEventsHandler(options.identity, options.businessClock, options, workspaceEvents.signal))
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

  if (options.identity !== undefined && options.agentActionProposals !== undefined) {
    app.post(
      '/api/his/v1/agent-actions/proposals',
      createAgentActionProposeHandler(options.identity, options.agentActionProposals),
    )
    app.get(
      '/api/his/v1/agent-actions/proposals',
      createAgentActionListHandler(options.identity, options.agentActionProposals),
    )
    app.post(
      '/api/his/v1/agent-actions/proposals/actions/approve',
      createAgentActionApproveHandler(options.identity, options.agentActionProposals),
    )
    app.post(
      '/api/his/v1/agent-actions/proposals/:proposalId/actions/reject',
      createAgentActionRejectHandler(options.identity, options.agentActionProposals),
    )
  }

  mountPatientAssets(
    app,
    options.patientRoot,
    options.moduleHost?.worldMode === 'sandbox',
    options.moduleHost?.demoProfile,
  )
  if (options.webRoot !== undefined) {
    mountStaticWebAssets(app, options.webRoot, options.identity?.getLaunchFrameAncestors?.())
  }

  return Object.assign(app, { closeWorkspaceEvents: () => workspaceEvents.abort() })
}
