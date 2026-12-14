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

export async function startBrowserServer(webRoot: string, options: Partial<Pick<CreateClinMeshRuntimeOptions,
  'isDevelopmentMode' | 'patientRoot' | 'activeReferenceReleaseId' | 'referenceDatabasePath' | 'guidelineDatabasePath' | 'guidelineLocalEvaluation' | 'syntheaProvider' | 'chatCompletionsProvider'
  | 'consultationModel' | 'patientPersonaModel' | 'trustedOrigins' | 'autoDispatchIntervalMs' | 'modelPricing' | 'drgRulesDirectory'
  | 'imagingAssetDirectory' | 'imagingCatalogDirectory' | 'pathologyAssetDirectory' | 'pathologyCatalogDirectory' | 'localProviders'
  | 'mockResponder' | 'mockTokensPerSecond' | 'enabledModules' | 'deploymentPolicy' | 'voice' | 'onPremSpeechEndpoints'
>> & {
  readonly extraEnabledModules?: readonly ClinMeshModuleId[] | undefined
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-e2e-server-'))
  let runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>> | ClinMeshServerRuntime | undefined
  const server = serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: request => runtime?.app.fetch(request) ?? new Response('Starting', { status: 503 }),
  })
  const close = async () => {
    try {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error === undefined ? resolve() : reject(error))
        if ('closeAllConnections' in server) server.closeAllConnections()
      })
    } finally {
      try { await runtime?.close() }
      finally { await rm(directory, { recursive: true, force: true }) }
    }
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
        await runtime?.close()
        runtime = undefined
        runtime = await createClinMeshServerRuntime({ ...runtimeOptions, passwordHasher: FAST_TEST_PASSWORD_HASHER })
        return runtime
      },
      async restart(options: Pick<CreateClinMeshRuntimeOptions, 'drgRulesDirectory'>) {
        await runtime?.close()
        runtime = undefined
        runtime = await createTestClinMeshRuntime({ ...runtimeOptions, ...options })
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
