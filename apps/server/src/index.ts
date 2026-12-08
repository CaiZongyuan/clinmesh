import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readServerConfig, readServerEnvironment } from './config.ts'
import { createClinMeshRuntime } from './runtime.ts'
import { createSupervisedRestartController, startMetricsServer, startServer } from './server.ts'

async function main(): Promise<void> {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url))
  const config = readServerConfig(readServerEnvironment(process.env))
  const defaultWebRoot = resolve(moduleDirectory, '../../web/dist')
  const webRoot = resolve(config.webRoot ?? defaultWebRoot)
  const databasePath = resolve(config.databasePath)
  await mkdir(dirname(databasePath), { recursive: true })
  const supervisedRestart = process.env.CLINMESH_SUPERVISED_RESTART === '1'
    ? createSupervisedRestartController()
    : undefined
  const dataGovernanceOptions = {
    ...(config.runtimeAssemblyPath === undefined ? {} : {
      runtimeAssemblyPath: resolve(config.runtimeAssemblyPath),
    }),
    ...(supervisedRestart === undefined ? {} : {
      onSupervisedRestart: () => {
        supervisedRestart.schedule()
      },
    }),
  }
  const runtime = await createClinMeshRuntime({
    ...(config.modelUsageControl === undefined ? {} : { modelUsageControl: config.modelUsageControl }),
    ...(config.modelPricing === undefined ? {} : { modelPricing: config.modelPricing }),
    ...(config.ai === undefined ? {} : { ai: config.ai }),
    ...(config.referenceReleaseId === undefined
      ? {}
      : { activeReferenceReleaseId: config.referenceReleaseId }),
    authBaseUrl: config.authBaseUrl,
    authSecret: config.authSecret,
    autoDispatchIntervalMs: 250,
    cursorSecret: config.cursorSecret,
    ...(Object.keys(dataGovernanceOptions).length === 0 ? {} : {
      dataGovernance: dataGovernanceOptions,
    }),
    databasePath,
    guidelineDatabasePath: config.guidelineDatabasePath,
    guidelineNonCommercialUse: config.guidelineNonCommercialUse,
    guidelineDeploymentPolicy: config.guidelineDeploymentPolicy,
    guidelineLocalEvaluation: config.guidelineLocalEvaluation,
    ...(config.demoPassword === undefined ? {} : { demoPassword: config.demoPassword }),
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
    onPremLlmEndpoints: config.onPremLlmEndpoints,
    ...(config.credentialMasterKey === undefined ? {} : { credentialMasterKey: config.credentialMasterKey }),
    ...(config.credentialMasterKeyPrevious === undefined
      ? {}
      : { credentialMasterKeyPrevious: config.credentialMasterKeyPrevious }),
    ...(config.credentialsPath === undefined ? {} : { credentialsPath: config.credentialsPath }),
    migrationMode: 'verify',
    ...(config.referenceDatabasePath === undefined
      ? {}
      : {
          referenceDatabasePath: config.referenceDatabasePath,
          referenceDatabaseVerifyMode: config.referenceVerifyMode,
        }),
    trustedOrigins: config.trustedOrigins,
    telemetry: config.telemetry,
    ...(config.voice === undefined ? {} : { voice: config.voice }),
    voiceLimits: config.voiceLimits,
    webRoot,
  })
  const server = startServer({
    app: runtime.app,
    hostname: config.hostname,
    identity: runtime.identity,
    port: config.port,
    voice: runtime.voice,
  })
  const metricsServer = config.metrics.enabled
    ? startMetricsServer({
        hostname: config.metrics.hostname,
        port: config.metrics.port,
        telemetry: runtime.telemetry,
      })
    : undefined
  supervisedRestart?.bind({
    server,
    ...(metricsServer === undefined ? {} : { extraServers: [metricsServer] }),
    runtime,
  })

  server.once('close', () => {
    if (supervisedRestart?.isRestarting() === true) return
    metricsServer?.close()
    void runtime.close().catch(() => {
      console.error('ClinMesh runtime shutdown failed')
    })
  })

  server.once('listening', () => {
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : config.port
    console.info(`ClinMesh listening on http://${config.hostname}:${port}`)
  })

  metricsServer?.once('listening', () => {
    const address = metricsServer.address()
    const port = typeof address === 'object' && address !== null ? address.port : config.metrics.port
    console.info(`ClinMesh metrics listening on http://${config.metrics.hostname}:${port}/metrics`)
  })

  const shutdown = (): void => {
    if (supervisedRestart?.isRestarting() === true) return
    metricsServer?.close()
    server.close()
  }

  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

// 避免模块顶层 await 与生产 bundle 懒加载可选模块回引入口 chunk 形成 ESM 死锁。
main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
