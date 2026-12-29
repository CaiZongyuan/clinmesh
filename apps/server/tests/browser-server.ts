import type { Server as HttpServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { serve } from '@hono/node-server'
import { getPresetDefaultEnabledModuleIds, type ClinMeshModuleId } from '../src/kernel/index.ts'
import { createClinMeshServerRuntime, type ClinMeshServerRuntime, type CreateClinMeshRuntimeOptions } from '../src/runtime.ts'
import { createTestClinMeshRuntime, FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const BROWSER_SERVER_KEEP_ALIVE_TIMEOUT_MS = 180_000
const BROWSER_SERVER_DRAIN_TIMEOUT_MS = 5_000

export async function startBrowserServer(webRoot: string, options: Partial<Pick<CreateClinMeshRuntimeOptions,
  'isDevelopmentMode' | 'patientRoot' | 'activeReferenceReleaseId' | 'referenceDatabasePath' | 'guidelineDatabasePath' | 'guidelinePdfRoots' | 'guidelineLocalEvaluation' | 'syntheaProvider' | 'chatCompletionsProvider'
  | 'previsitMultiStepProvider'
  | 'consultationModel' | 'patientPersonaModel' | 'trustedOrigins' | 'autoDispatchIntervalMs' | 'modelPricing' | 'drgRulesDirectory'
  | 'imagingAssetDirectory' | 'imagingCatalogDirectory' | 'pathologyAssetDirectory' | 'pathologyCatalogDirectory' | 'localProviders'
  | 'medicalSpatial'
  | 'mockResponder' | 'mockTokensPerSecond' | 'enabledModules' | 'deploymentPolicy' | 'demoProfile' | 'voice' | 'onPremSpeechEndpoints'
>> & {
  readonly extraEnabledModules?: readonly ClinMeshModuleId[] | undefined
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-e2e-server-'))
  let runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>> | ClinMeshServerRuntime | undefined
  let accepting = true
  const inFlight = new Set<Promise<unknown>>()
  const server = serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, env) => {
      const currentRuntime = runtime
      if (!accepting || currentRuntime === undefined) {
        return new Response(accepting ? 'Starting' : 'Closing', {
          status: 503,
          headers: { connection: 'close' },
        })
      }
      const responsePromise = Promise.resolve(currentRuntime.app.fetch(request))
      const outgoingDone = new Promise<void>((resolve) => {
        if (env.outgoing.writableEnded || env.outgoing.destroyed) {
          resolve()
          return
        }
        env.outgoing.once('finish', resolve)
        env.outgoing.once('close', resolve)
      })
      const tracked = Promise.allSettled([responsePromise, outgoingDone])
      inFlight.add(tracked)
      void tracked.finally(() => {
        inFlight.delete(tracked)
      })
      return responsePromise
    },
  })
  // Node's default 5s keepAliveTimeout (+1s buffer) races Playwright's pooled page.request HTTP/1.1 agent.
  if ('keepAliveTimeout' in server) {
    server.keepAliveTimeout = BROWSER_SERVER_KEEP_ALIVE_TIMEOUT_MS
    server.headersTimeout = Math.max(server.headersTimeout, BROWSER_SERVER_KEEP_ALIVE_TIMEOUT_MS + 5_000)
  }
  const closeRuntimeWorkspaceEvents = () => {
    const app = runtime?.app
    if (app !== undefined && 'closeWorkspaceEvents' in app && typeof app.closeWorkspaceEvents === 'function') {
      ;(app.closeWorkspaceEvents as () => void)()
    }
  }
  const drainInFlight = async (timeoutMs = BROWSER_SERVER_DRAIN_TIMEOUT_MS) => {
    closeRuntimeWorkspaceEvents()
    if (inFlight.size === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.allSettled(inFlight),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
          timer.unref()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  let closePromise: Promise<void> | undefined
  const close = () => {
    if (closePromise !== undefined) return closePromise
    closePromise = (async () => {
      accepting = false
      const serverClosed = new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve()
          return
        }
        server.close(() => resolve())
      })
      if ('closeIdleConnections' in server) server.closeIdleConnections()
      try {
        await drainInFlight()
      } finally {
        if ('closeAllConnections' in server) server.closeAllConnections()
        await serverClosed
        try {
          await runtime?.close()
        } finally {
          runtime = undefined
          await rm(directory, { recursive: true, force: true })
        }
      }
    })()
    return closePromise
  }
  try {
    await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Missing browser server address')
    const origin = `http://127.0.0.1:${address.port}`
    const password = `Synthetic-${randomUUID()}-Aa1!`
    const { extraEnabledModules, ...passThroughOptions } = options
    const resolvedEnabledModules = passThroughOptions.enabledModules ?? (
      extraEnabledModules === undefined
        ? undefined
        : [
            ...new Set<ClinMeshModuleId>([
              ...getPresetDefaultEnabledModuleIds({
                worldMode: 'sandbox',
                capabilityScope: 'full-hospital',
              }),
              ...extraEnabledModules,
            ]),
          ]
    )
    const runtimeOptions: CreateClinMeshRuntimeOptions = {
      ...passThroughOptions,
      ...(resolvedEnabledModules === undefined ? {} : { enabledModules: resolvedEnabledModules }),
      ...(options.chatCompletionsProvider === undefined ? {} : {
        chatCompletionsProvider: options.chatCompletionsProvider,
        consultationModel: options.consultationModel ?? 'synthetic-consultation',
        patientPersonaModel: options.patientPersonaModel ?? 'synthetic-persona',
      }),
      authBaseUrl: origin,
      authSecret: randomUUID() + randomUUID(),
      cursorSecret: randomUUID() + randomUUID(),
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      demoProfile: passThroughOptions.demoProfile ?? 'full-hospital',
      imagingAssetDirectory: options.imagingAssetDirectory ?? join(directory, 'imaging-assets'),
      imagingCatalogDirectory: options.imagingCatalogDirectory ?? join(directory, 'imaging-catalog'),
      pathologyAssetDirectory: options.pathologyAssetDirectory ?? join(directory, 'pathology-assets'),
      pathologyCatalogDirectory: options.pathologyCatalogDirectory ?? join(directory, 'pathology-catalog'),
      migrationMode: 'apply',
      trustedOrigins: [origin, ...(options.trustedOrigins ?? [])],
      webRoot,
    }
    runtime = await createTestClinMeshRuntime(runtimeOptions)
    if (runtime.identity) runtime.voice?.attachSttWebSocket?.(server as HttpServer, runtime.identity)
    return { origin, password, close,
      get runtime() {
        if (runtime === undefined || !('workflow' in runtime)) throw new Error('Full browser runtime is not active')
        return runtime
      },
      async restartFromProfile() {
        accepting = false
        if ('closeIdleConnections' in server) server.closeIdleConnections()
        await drainInFlight()
        await runtime?.close()
        runtime = undefined
        runtime = await createClinMeshServerRuntime({ ...runtimeOptions, passwordHasher: FAST_TEST_PASSWORD_HASHER })
        accepting = true
        return runtime
      },
      async restart(options: Pick<CreateClinMeshRuntimeOptions, 'drgRulesDirectory'>) {
        accepting = false
        if ('closeIdleConnections' in server) server.closeIdleConnections()
        await drainInFlight()
        await runtime?.close()
        runtime = undefined
        runtime = await createTestClinMeshRuntime({ ...runtimeOptions, ...options })
        accepting = true
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
