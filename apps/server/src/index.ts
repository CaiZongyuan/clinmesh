import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readServerStartupConfig } from './config.ts'
import { isServerDevelopmentMode } from './kernel/deployment-policy.ts'
import { createClinMeshServerRuntime } from './runtime.ts'
import { createSupervisedRestartController, startMetricsServer, startServer } from './server.ts'

async function main(): Promise<void> {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url))
  const { config, environment, demoPasswordFile } = readServerStartupConfig(process.env)
  const defaultWebRoot = resolve(moduleDirectory, '../../web/dist')
  const webRoot = resolve(config.webRoot ?? defaultWebRoot)
  const databasePath = resolve(config.databasePath)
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
  const runtime = await createClinMeshServerRuntime({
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
    ...(config.diseasePackDevDirectories === undefined ? {} : { diseasePackDevDirectories: config.diseasePackDevDirectories }),
    diseasePackTrustStore: config.diseasePackTrustStore,
    ...(config.sessionDatabasePath === undefined ? {} : { sessionDatabasePath: resolve(config.sessionDatabasePath) }),
    guidelineDatabasePath: config.guidelineDatabasePath,
    guidelineNonCommercialUse: config.guidelineNonCommercialUse,
    guidelineDeploymentPolicy: config.guidelineDeploymentPolicy,
    guidelineLocalEvaluation: config.guidelineLocalEvaluation,
    ...(config.demoPassword === undefined ? {} : { demoPassword: config.demoPassword }),
    ...(config.demoProfile === undefined ? {} : { demoProfile: config.demoProfile }),
    ...(config.drgRulesDirectory === undefined ? {} : {
      drgRulesDirectory: resolve(config.drgRulesDirectory),
      drgRulesReviewPath: resolve(config.drgRulesReviewPath!),
    }),
    imagingAssetDirectory: resolve(config.imagingAssetDirectory),
    imagingCatalogDirectory: resolve(config.imagingCatalogDirectory),
    inboundReliability: {
      deadLetterRetentionDays: config.inboundDeadLetterRetentionDays,
    },
    isDevelopmentMode: isServerDevelopmentMode(environment.NODE_ENV),
    ...(config.launch === undefined ? {} : { launch: config.launch }),
    pathologyAssetDirectory: resolve(config.pathologyAssetDirectory),
    pathologyCatalogDirectory: resolve(config.pathologyCatalogDirectory),
    ...(config.medicalSpatial === undefined ? {} : { medicalSpatial: config.medicalSpatial }),
    localProviders: { enabled: config.localCliProvidersEnabled },
    integrationProbeEndpoints: config.integrationProbeEndpoints,
    llmAllowPrivateHosts: config.llmAllowPrivateHosts,
    onPremLlmEndpoints: config.onPremLlmEndpoints,
    onPremRecognitionEndpoints: config.onPremRecognitionEndpoints,
    onPremSpeechEndpoints: config.onPremSpeechEndpoints,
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
    ...(config.previsitTrialEntry === undefined ? {} : { trialEntryEnabled: config.previsitTrialEntry }),
    telemetry: config.telemetry,
    ...(config.voice === undefined ? {} : { voice: config.voice }),
    voiceLimits: config.voiceLimits,
    webRoot,
    patientRoot: resolve(config.patientRoot ?? resolve(moduleDirectory, '../../patient-h5/dist')),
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

  let runtimeClosed = false
  const closeRuntimeOnce = async (): Promise<void> => {
    if (runtimeClosed || supervisedRestart?.isRestarting() === true) return
    runtimeClosed = true
    if (metricsServer !== undefined) {
      await new Promise<void>((resolveClose) => {
        try {
          if (metricsServer.listening) {
            metricsServer.close(() => {
              resolveClose()
            })
          } else {
            metricsServer.close()
            resolveClose()
          }
        } catch {
          resolveClose()
        }
      })
    }
    await runtime.close()
  }

  let shuttingDown = false
  const shutdown = (): void => {
    if (shuttingDown || supervisedRestart?.isRestarting() === true) return
    shuttingDown = true
    metricsServer?.close()
    if (server.listening) {
      server.close()
      server.closeWorkspaceEvents()
    } else {
      server.close(() => {
        void closeRuntimeOnce().catch(() => {
          console.error('ClinMesh runtime shutdown failed')
        })
      })
    }
  }

  server.once('close', () => {
    if (supervisedRestart?.isRestarting() === true) return
    void closeRuntimeOnce().catch(() => {
      console.error('ClinMesh runtime shutdown failed')
    })
  })

  server.once('listening', () => {
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : config.port
    const host = config.hostname.includes(':') ? `[${config.hostname}]` : config.hostname
    console.info(`ClinMesh listening on http://${host}:${port}`)
    if (demoPasswordFile !== undefined) console.info(`开发演示口令读取位置：${demoPasswordFile}（CLINMESH_DEMO_PASSWORD）`)
  })

  metricsServer?.once('listening', () => {
    const address = metricsServer.address()
    const port = typeof address === 'object' && address !== null ? address.port : config.metrics.port
    console.info(`ClinMesh metrics listening on http://${config.metrics.hostname}:${port}/metrics`)
  })

  metricsServer?.on('error', (error: unknown) => {
    console.error('ClinMesh metrics server error:', error)
    process.exitCode = 1
    shutdown()
  })

  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

// 避免模块顶层 await 与生产 bundle 懒加载可选模块回引入口 chunk 形成 ESM 死锁。
main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
