import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici'
import { readServerConfig, readServerEnvironment } from './config.ts'
import { createClinMeshRuntime } from './runtime.ts'
import { createSupervisedRestartController, startServer } from './server.ts'

// Importing `undici` (via BYOK SSRF guard) replaces Node's built-in global dispatcher with a plain Agent,
// which silently drops `NODE_USE_ENV_PROXY=1`. Restore EnvHttpProxyAgent explicitly when enabled.
if (process.env.NODE_USE_ENV_PROXY === '1') {
  setGlobalDispatcher(new EnvHttpProxyAgent())
}

const moduleDirectory = dirname(fileURLToPath(import.meta.url))
const config = readServerConfig(readServerEnvironment(process.env))
const defaultWebRoot = resolve(moduleDirectory, '../../web/dist')
const webRoot = resolve(config.webRoot ?? defaultWebRoot)
const defaultPatientRoot = resolve(moduleDirectory, '../../patient-h5/dist')
const patientRoot = resolve(config.patientRoot ?? defaultPatientRoot)
const databasePath = resolve(config.databasePath)
await mkdir(dirname(databasePath), { recursive: true })
const supervisedRestart = process.env.CLINMESH_SUPERVISED_RESTART === '1'
  ? createSupervisedRestartController()
  : undefined
const runtime = await createClinMeshRuntime({
  ...(config.modelUsageControl === undefined ? {} : { modelUsageControl: config.modelUsageControl }),
  ...(config.modelPricing === undefined ? {} : { modelPricing: config.modelPricing }),
  previsitTrialEntry: config.previsitTrialEntry ?? true,
  previsitWorkbenchOnly: config.previsitWorkbenchOnly === true,
  ...(config.previsitVision === undefined ? {} : { previsitVision: config.previsitVision }),
  ...(config.ai === undefined ? {} : { ai: config.ai }),
  ...(config.referenceReleaseId === undefined
    ? {}
    : { activeReferenceReleaseId: config.referenceReleaseId }),
  authBaseUrl: config.authBaseUrl,
  authSecret: config.authSecret,
  autoDispatchIntervalMs: 250,
  cursorSecret: config.cursorSecret,
  ...(supervisedRestart === undefined ? {} : {
    dataGovernance: {
      onSupervisedRestart: () => {
        supervisedRestart.schedule()
      },
    },
  }),
  databasePath,
  guidelineDatabasePath: config.guidelineDatabasePath,
  guidelineNonCommercialUse: config.guidelineNonCommercialUse,
  guidelineDeploymentPolicy: config.guidelineDeploymentPolicy,
  guidelineLocalEvaluation: config.guidelineLocalEvaluation,
  demoPassword: config.demoPassword,
  ...(config.drgRulesDirectory === undefined ? {} : {
    drgRulesDirectory: resolve(config.drgRulesDirectory),
    drgRulesReviewPath: resolve(config.drgRulesReviewPath!),
  }),
  imagingAssetDirectory: resolve(config.imagingAssetDirectory),
  imagingCatalogDirectory: resolve(config.imagingCatalogDirectory),
  pathologyAssetDirectory: resolve(config.pathologyAssetDirectory),
  pathologyCatalogDirectory: resolve(config.pathologyCatalogDirectory),
  localProviders: { enabled: config.localCliProvidersEnabled },
  llmAllowPrivateHosts: config.llmAllowPrivateHosts,
  ...(config.llmProxyHosts === undefined ? {} : { llmProxyHosts: config.llmProxyHosts }),
  migrationMode: 'verify',
  ...(config.hospitalPackId === undefined ? {} : { hospitalPackId: config.hospitalPackId }),
  previewMode: config.previewMode,
  ...(config.referenceDatabasePath === undefined
    ? {}
    : {
        referenceDatabasePath: config.referenceDatabasePath,
        referenceDatabaseVerifyMode: config.referenceVerifyMode,
      }),
  trustedOrigins: config.trustedOrigins,
  ...(config.patientPublicOrigin === undefined ? {} : { patientPublicOrigin: config.patientPublicOrigin }),
  ...(config.voice === undefined ? {} : { voice: config.voice }),
  voiceLimits: config.voiceLimits,
  patientRoot,
  webRoot,
})
const server = startServer({
  app: runtime.app,
  hostname: config.hostname,
  identity: runtime.identity,
  port: config.port,
  voice: runtime.voice,
})
supervisedRestart?.bind({ server, runtime })

server.once('close', () => {
  if (supervisedRestart?.isRestarting() === true) return
  void runtime.close().catch(() => {
    console.error('ClinMesh runtime shutdown failed')
  })
})

server.once('listening', () => {
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : config.port
  console.info(`ClinMesh listening on http://${config.hostname}:${port}`)
})

const shutdown = (): void => {
  if (supervisedRestart?.isRestarting() === true) return
  server.close()
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
