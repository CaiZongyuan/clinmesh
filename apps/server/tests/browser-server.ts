import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { serve } from '@hono/node-server'
import { type CreateClinMeshRuntimeOptions } from '../src/runtime.ts'
import { recordingFixtureProvider } from './fixtures/consultation-history.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

export async function startBrowserServer(webRoot: string, options: Partial<Pick<CreateClinMeshRuntimeOptions,
  'activeReferenceReleaseId' | 'referenceDatabasePath' | 'guidelineDatabasePath' | 'guidelineLocalEvaluation' | 'syntheaProvider' | 'chatCompletionsProvider'
  | 'consultationModel' | 'patientPersonaModel' | 'trustedOrigins' | 'autoDispatchIntervalMs' | 'modelPricing' | 'drgRulesDirectory'
  | 'imagingAssetDirectory' | 'imagingCatalogDirectory' | 'pathologyAssetDirectory' | 'pathologyCatalogDirectory' | 'localProviders'
  | 'mockResponder' | 'mockTokensPerSecond' | 'previewMode' | 'hospitalPackId'
  | 'patientRoot' | 'patientPublicOrigin' | 'previsitTrialEntry'
  | 'diseasePackDirs' | 'diseasePacks' | 'diseasePackVerifyFingerprint' | 'registeredClinicianReviewers' | 'skipStartupExamVerification'
>> & { qualityCompletions?: NonNullable<CreateClinMeshRuntimeOptions['chatCompletionsProvider']>['completeJson'] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-e2e-server-'))
  let runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>> | undefined
  const server = serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: request => runtime?.app.fetch(request) ?? new Response('Starting', { status: 503 }),
  })
  if ('requestTimeout' in server) {
    ;(server as { requestTimeout: number }).requestTimeout = 0
  }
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
    const runtimeOptions: CreateClinMeshRuntimeOptions = {
      ...options,
      ...(options.chatCompletionsProvider === undefined ? {} : {
        chatCompletionsProvider: recordingFixtureProvider(options.chatCompletionsProvider, options.qualityCompletions),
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
      ...(() => {
        const defaultPatientRoot = fileURLToPath(new URL('../../patient-h5/dist', import.meta.url))
        const resolvedPatientRoot = options.patientRoot ?? (existsSync(defaultPatientRoot) ? defaultPatientRoot : undefined)
        return resolvedPatientRoot === undefined ? {} : { patientRoot: resolvedPatientRoot }
      })(),
      webRoot,
    }
    runtime = await createTestClinMeshRuntime(runtimeOptions)
    return { origin, password, close,
      get runtime() { if (runtime === undefined) throw new Error('Browser server is restarting'); return runtime },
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
