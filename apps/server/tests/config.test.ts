import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  defaultImagingAssetDirectory,
  defaultImagingCatalogDirectory,
  defaultGuidelineDatabasePath,
  defaultPathologyAssetDirectory,
  defaultPathologyCatalogDirectory,
  readServerConfig,
  readServerEnvironment,
  readServerStartupConfig,
} from '../src/config.ts'
import { DEFAULT_VOICE_RATE_LIMIT_CONFIG } from '../src/infrastructure/voice/voice-rate-limiter.ts'
import { createDefaultRuntimeAssemblyProfile } from '../src/kernel/index.ts'
import { DiseasePackTrustStore } from '../src/modules/clinical-evidence/index.ts'
import { isLocalDevelopmentListener } from '../src/development-bootstrap.ts'

describe('development startup configuration', () => {
  it.each(['127.0.0.1', 'localhost', '192.168.8.4', '::1'])('persists private bootstrap configuration on %s', async (host) => {
    const workspace = await mkdtemp(join(tmpdir(), 'clinmesh-dev-config-'))
    try {
      await writeFile(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n')
      const environment = { CLINMESH_HOST: host }
      const first = readServerStartupConfig(environment, workspace)
      expect(first.config).toMatchObject({
        authSecret: expect.stringMatching(/^[\w-]{43}$/),
        cursorSecret: expect.stringMatching(/^[\w-]{43}$/),
        credentialMasterKey: expect.stringMatching(/^[\w-]{43}$/),
        databasePath: join(workspace, '.data/clinmesh.sqlite'),
        demoPassword: expect.stringMatching(/^[\w-]{43}$/),
      })
      const { authSecret, cursorSecret, credentialMasterKey, demoPassword } = first.config
      expect(new Set([authSecret, cursorSecret, credentialMasterKey, demoPassword]).size).toBe(4)
      expect(first.demoPasswordFile).toBe(join(workspace, '.data/development.env'))
      expect(await readFile(first.demoPasswordFile!, 'utf8')).toContain(`CLINMESH_DEMO_PASSWORD=${demoPassword}`)
      if (process.platform !== 'win32') expect((await stat(first.demoPasswordFile!)).mode & 0o777).toBe(0o600)
      expect(readServerStartupConfig(environment, workspace)).toEqual(first)
      await writeFile(join(workspace, '.env'), 'CLINMESH_DEMO_PASSWORD=Explicit-demo-password\n')
      const overridden = readServerStartupConfig(environment, workspace)
      expect(overridden.config).toMatchObject({ authSecret, demoPassword: 'Explicit-demo-password' })
      expect(overridden.demoPasswordFile).toBeUndefined()
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it.each([
    { environment: { NODE_ENV: 'production' }, worldMode: 'sandbox' },
    { environment: { CLINMESH_HOST: '0.0.0.0' }, worldMode: 'sandbox' },
    { environment: { CLINMESH_HOST: '8.8.8.8' }, worldMode: 'sandbox' },
    { environment: { CLINMESH_HOST: 'public.example' }, worldMode: 'sandbox' },
    { environment: {}, worldMode: 'live' },
  ])('preserves missing-configuration errors for %j', async ({ environment, worldMode }) => {
    const workspace = await mkdtemp(join(tmpdir(), 'clinmesh-dev-config-'))
    try {
      await writeFile(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n')
      if (worldMode === 'live') {
        await mkdir(join(workspace, '.data'))
        await writeFile(join(workspace, '.data/runtime-assembly.json'), JSON.stringify(createDefaultRuntimeAssemblyProfile({ worldMode })))
      }
      expect(() => readServerStartupConfig(environment, workspace)).toThrow(/CLINMESH_AUTH_SECRET/)
      await expect(stat(join(workspace, '.data/development.env'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('requires explicit configuration in a production build with NODE_ENV unset', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'clinmesh-production-config-'))
    vi.stubEnv('NODE_ENV', undefined)
    vi.stubGlobal('__CLINMESH_PRODUCTION_BUILD__', true)
    vi.resetModules()
    try {
      await writeFile(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n')
      const { readServerStartupConfig: readProductionConfig } = await import('../src/config.ts')
      expect(() => readProductionConfig({}, workspace)).toThrow(/CLINMESH_AUTH_SECRET/)
      await expect(stat(join(workspace, '.data/development.env'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
      vi.resetModules()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it.each([
    'CLINMESH_DATABASE_PATH',
    'CLINMESH_RUNTIME_ASSEMBLY_PATH',
    'CLINMESH_HOST',
  ])('rejects empty %s from both startup sources before persisting configuration', async (key) => {
    const workspace = await mkdtemp(join(tmpdir(), 'clinmesh-invalid-config-'))
    try {
      await writeFile(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n')
      const expectValidationError = (environment: NodeJS.ProcessEnv) => {
        expect(() => readServerStartupConfig(environment, workspace)).toThrow(
          expect.objectContaining({
            name: 'ZodError',
            issues: expect.arrayContaining([expect.objectContaining({ path: [key] })]),
          }),
        )
      }
      expectValidationError({ [key]: '' })
      await expect(stat(join(workspace, '.data/development.env'))).rejects.toMatchObject({ code: 'ENOENT' })
      await writeFile(join(workspace, '.env'), `${key}=""\n`)
      expectValidationError({})
      await expect(stat(join(workspace, '.data/development.env'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it.each([
    ['127.255.255.254', true],
    ['172.31.255.254', true],
    ['169.254.1.1', true],
    ['0:0:0:0:0:0:0:1', true],
    ['fdff::1', true],
    ['::ffff:127.0.0.1', false],
    ['fdff::1%eth0', false],
    ['fe80::1%eth0', false],
    ['172.32.0.1', false],
  ])('keeps the local listener policy for %s', (host, local) => {
    expect(isLocalDevelopmentListener(host)).toBe(local)
  })
})

describe('Node.js server configuration', () => {
  it('reads bailian_api_key from the workspace without overriding an explicit voice token', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'clinmesh-voice-'))
    try {
      await writeFile(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n')
      await writeFile(join(workspace, '.env'), 'bailian_api_key=synthetic-voice-key\n')
      expect(readServerStartupConfig({}, workspace).config.voice?.bailianToken).toBe('synthetic-voice-key')
      expect(readServerStartupConfig({ BAILIAN_TOKEN: 'explicit' }, workspace).config.voice?.bailianToken).toBe('explicit')
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('requires an explicit review file alongside a DRG rules package and leaves offline downloads disabled', () => {
    const environment = {
      CLINMESH_AUTH_SECRET: 'synthetic-auth-secret-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'synthetic-cursor-secret-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/synthetic/hospital.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
    }
    expect(readServerConfig(environment)).not.toHaveProperty('drgRulesDirectory')
    expect(() => readServerConfig({ ...environment, CLINMESH_DRG_RULES_DIRECTORY: '/synthetic/rules' })).toThrow(/DRG/)
    expect(() => readServerConfig({ ...environment, CLINMESH_DRG_RULES_REVIEW_PATH: '/synthetic/review.json' })).toThrow(/DRG/)
    expect(readServerConfig({ ...environment, CLINMESH_DRG_RULES_DIRECTORY: '/synthetic/rules',
      CLINMESH_DRG_RULES_REVIEW_PATH: '/synthetic/review.json' })).toMatchObject({
      drgRulesDirectory: '/synthetic/rules', drgRulesReviewPath: '/synthetic/review.json',
    })
  })
  it('validates deployment pricing and independent finite dimensions without reading network prices', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-pricing-config-'))
    try {
      const environment = { CLINMESH_AUTH_SECRET: 'synthetic-auth-secret-at-least-32-characters', CLINMESH_CURSOR_SECRET: 'synthetic-cursor-secret-at-least-32-characters',
        CLINMESH_DATABASE_PATH: join(directory, 'synthetic.sqlite'), CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
        CLINMESH_MODEL_PRICING_PATH: join(directory, 'prices.json'), CLINMESH_MODEL_CONTROL_PATH: join(directory, 'control.json') }
      const pricing = { prices: [{ provider: 'synthetic', model: 'example', version: 'price-v1', currency: 'USD', rates: { input: 2, output: 4 } }],
        exchangeRates: [{ currency: 'USD', version: 'fx-v1', cnyPerUnit: 7 }] }
      await writeFile(environment.CLINMESH_MODEL_PRICING_PATH, JSON.stringify(pricing))
      await writeFile(environment.CLINMESH_MODEL_CONTROL_PATH, JSON.stringify({ tokens: 0, cny: 1.234567 }))
      expect(readServerConfig(environment)).toMatchObject({ modelPricing: pricing, modelUsageControl: { tokens: 0, cny: 1.234567 } })
      await writeFile(environment.CLINMESH_MODEL_PRICING_PATH, JSON.stringify({ ...pricing, prices: [{ ...pricing.prices[0], secret: 'forbidden-field' }] }))
      expect(() => readServerConfig(environment)).toThrow()
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
  it('validates an optional deployment model policy file and keeps zero distinct from unlimited', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-control-config-'))
    try {
      const path = join(directory, 'model-control.json')
      const environment = { CLINMESH_AUTH_SECRET: 'synthetic-auth-secret-at-least-32-characters',
        CLINMESH_CURSOR_SECRET: 'synthetic-cursor-secret-at-least-32-characters',
        CLINMESH_DATABASE_PATH: join(directory, 'synthetic.sqlite'), CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
        CLINMESH_MODEL_CONTROL_PATH: path }
      await writeFile(path, JSON.stringify({ enabled: false, requests: 0, automaticRetries: false }))
      expect(readServerConfig(environment)).toHaveProperty('modelUsageControl', { enabled: false, requests: 0, automaticRetries: false })
      await writeFile(path, JSON.stringify({ requests: null }))
      expect(readServerConfig(environment)).toHaveProperty('modelUsageControl', { enabled: true, requests: null, automaticRetries: true })
      await writeFile(path, JSON.stringify({ requests: -1 }))
      expect(() => readServerConfig(environment)).toThrow()
      await writeFile(path, JSON.stringify({ requests: 'unlimited' }))
      expect(() => readServerConfig(environment)).toThrow()
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
  it('resolves an independent local guideline corpus and preserves an explicit override', () => {
    const environment = {
      CLINMESH_AUTH_SECRET: 'synthetic-auth-secret-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'synthetic-cursor-secret-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/synthetic/hospital.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
    }
    expect(readServerConfig({ ...environment, CLINMESH_GUIDELINE_DATABASE_PATH: '/synthetic/guidelines.sqlite' }))
      .toMatchObject({ guidelineDatabasePath: '/synthetic/guidelines.sqlite' })
    expect(readServerConfig(environment)).toHaveProperty('guidelineDatabasePath',
      expect.stringMatching(/[\\/]\.data[\\/]clinmesh-guidelines\.sqlite$/))
    expect(() => readServerConfig({ ...environment, CLINMESH_GUIDELINE_DATABASE_PATH: ' ' })).toThrow()
    expect(readServerConfig(environment, '/clinmesh-config-test-isolated')).toHaveProperty('guidelineNonCommercialUse', false)
    expect(readServerConfig(environment, '/clinmesh-config-test-isolated')).toHaveProperty('guidelineDeploymentPolicy', 'default')
    expect(readServerConfig({ ...environment, CLINMESH_GUIDELINE_DEPLOYMENT_POLICY: 'internal-testing' }))
      .toHaveProperty('guidelineDeploymentPolicy', 'internal-testing')
    for (const value of ['', 'true', 'non-commercial']) {
      expect(() => readServerConfig({ ...environment, CLINMESH_GUIDELINE_DEPLOYMENT_POLICY: value })).toThrow()
    }
    expect(readServerConfig({ ...environment, CLINMESH_GUIDELINE_NON_COMMERCIAL_USE: 'true' }))
      .toHaveProperty('guidelineNonCommercialUse', true)
    expect(readServerConfig({ ...environment, CLINMESH_GUIDELINE_NON_COMMERCIAL_USE: 'false' }))
      .toHaveProperty('guidelineNonCommercialUse', false)
    expect(readServerConfig(environment, '/clinmesh-config-test-isolated')).toHaveProperty('guidelineLocalEvaluation', false)
    expect(readServerConfig({ ...environment, CLINMESH_GUIDELINE_LOCAL_EVALUATION: 'true' }))
      .toHaveProperty('guidelineLocalEvaluation', true)
    expect(readServerConfig({ ...environment, CLINMESH_GUIDELINE_LOCAL_EVALUATION: 'false' }))
      .toHaveProperty('guidelineLocalEvaluation', false)
    for (const value of ['', 'yes', '1']) {
      expect(() => readServerConfig({ ...environment, CLINMESH_GUIDELINE_NON_COMMERCIAL_USE: value })).toThrow()
      expect(() => readServerConfig({ ...environment, CLINMESH_GUIDELINE_LOCAL_EVALUATION: value })).toThrow()
    }
  })

  it('reads an explicit persistent single-instance configuration without exposing secrets', () => {
    expect(readServerConfig({
      CLINMESH_AUTH_SECRET: 'auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/var/lib/clinmesh/clinmesh.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
    }, '/clinmesh-config-test-isolated')).toEqual({
      authBaseUrl: 'http://127.0.0.1:51868',
      authSecret: 'auth-secret-with-at-least-32-characters',
      cursorSecret: 'cursor-secret-with-at-least-32-characters',
      databasePath: '/var/lib/clinmesh/clinmesh.sqlite',
      diseasePackTrustStore: new DiseasePackTrustStore(),
      guidelineDatabasePath: defaultGuidelineDatabasePath,
      guidelineNonCommercialUse: false,
      guidelineDeploymentPolicy: 'default',
      guidelineLocalEvaluation: false,
      demoPassword: 'Synthetic-password-2026!',
      hostname: '127.0.0.1',
      // 影像素材默认位置：清单在仓库 data/imaging 目录，像素安装在 .data 下。
      imagingAssetDirectory: defaultImagingAssetDirectory,
      imagingCatalogDirectory: defaultImagingCatalogDirectory,
      inboundDeadLetterRetentionDays: 30,
      integrationProbeEndpoints: [],
      llmAllowPrivateHosts: [],
      localCliProvidersEnabled: false,
      onPremLlmEndpoints: [],
      onPremRecognitionEndpoints: [],
      onPremSpeechEndpoints: [],
      metrics: {
        enabled: true,
        hostname: '127.0.0.1',
        port: 9464,
      },
      pathologyAssetDirectory: defaultPathologyAssetDirectory,
      pathologyCatalogDirectory: defaultPathologyCatalogDirectory,
      port: 51868,
      previsitTrialEntry: true,
      referenceVerifyMode: 'metadata',
      telemetry: {
        logLevel: 'info',
        otlp: {
          enabled: false,
          timeoutMs: 5_000,
        },
        serviceName: 'clinmesh-server',
      },
      trustedOrigins: ['http://127.0.0.1:51868', 'http://127.0.0.1:51888'],
      voiceLimits: DEFAULT_VOICE_RATE_LIMIT_CONFIG,
    })
    expect(readServerConfig({
      CLINMESH_AUTH_SECRET: 'auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/var/lib/clinmesh/clinmesh.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
      CLINMESH_LOCAL_CLI_PROVIDERS: 'true',
      CLINMESH_INTEGRATION_PROBE_ENDPOINTS: 'his-fhir=http://10.10.0.10:8080/fhir, https://lis.hosp.internal/health',
      CLINMESH_LLM_ALLOW_PRIVATE_HOSTS: 'localhost:11434, 10.0.0.0/8',
      CLINMESH_ON_PREM_LLM_ENDPOINTS: 'http://10.10.0.20:8000/v1, http://vllm.local/v1',
      CLINMESH_CREDENTIAL_MASTER_KEY: 'master-key-with-at-least-32-characters-01',
      CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS: 'previous-key-with-at-least-32-characters-00',
    }, '/clinmesh-config-test-isolated')).toMatchObject({
      localCliProvidersEnabled: true,
      integrationProbeEndpoints: ['his-fhir=http://10.10.0.10:8080/fhir', 'https://lis.hosp.internal/health'],
      llmAllowPrivateHosts: ['localhost:11434', '10.0.0.0/8'],
      onPremLlmEndpoints: ['http://10.10.0.20:8000/v1', 'http://vllm.local/v1'],
      credentialMasterKey: 'master-key-with-at-least-32-characters-01',
      credentialMasterKeyPrevious: 'previous-key-with-at-least-32-characters-00',
    })
    expect(() => readServerConfig({
      CLINMESH_AUTH_SECRET: 'auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/var/lib/clinmesh/clinmesh.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
      CLINMESH_INTEGRATION_PROBE_ENDPOINTS: 'http://user:pass@10.10.0.10/fhir',
    }, '/clinmesh-config-test-isolated')).toThrow(/CLINMESH_INTEGRATION_PROBE_ENDPOINTS/)
    expect(defaultImagingCatalogDirectory).toMatch(/[\\/]data[\\/]imaging$/)
    expect(defaultImagingAssetDirectory).toMatch(/[\\/]\.data[\\/]imaging-assets$/)
    expect(defaultPathologyCatalogDirectory).toMatch(/[\\/]data[\\/]pathology$/)
    expect(defaultPathologyAssetDirectory).toMatch(/[\\/]\.data[\\/]pathology-assets$/)
  })

  it('requires runtime secrets and the controlled synthetic account password', () => {
    expect(() => readServerConfig({})).toThrow()
  })

  it('keeps explicit public and trusted origin configuration authoritative', () => {
    const requiredEnvironment = {
      CLINMESH_AUTH_SECRET: 'auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/var/lib/clinmesh/clinmesh.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
    }

    expect(readServerConfig({
      ...requiredEnvironment,
      CLINMESH_PUBLIC_ORIGIN: 'https://clinmesh.example',
    })).toMatchObject({
      authBaseUrl: 'https://clinmesh.example',
      trustedOrigins: ['https://clinmesh.example'],
    })

    expect(readServerConfig({
      ...requiredEnvironment,
      CLINMESH_TRUSTED_ORIGINS: 'https://clinmesh.example,https://review.clinmesh.example',
    })).toMatchObject({
      authBaseUrl: 'http://127.0.0.1:51868',
      trustedOrigins: ['https://clinmesh.example', 'https://review.clinmesh.example'],
    })
  })

  it('requires one complete bounded server-side AI configuration', () => {
    const requiredEnvironment = {
      CLINMESH_AUTH_SECRET: 'auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/var/lib/clinmesh/clinmesh.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
    }
    expect(readServerConfig({
      ...requiredEnvironment,
      CLINMESH_AI_API_KEY: 'synthetic-test-key',
      CLINMESH_AI_BASE_URL: 'https://openrouter.example/api/v1',
      CLINMESH_AI_BRIEF_MODEL: 'brief-model',
      CLINMESH_AI_CATALOG_ENRICHMENT_MODEL: 'catalog-enrichment-model',
      CLINMESH_AI_INVESTIGATION_MODEL: 'investigation-model',
      CLINMESH_AI_MAX_RESPONSE_BYTES: '2048',
      CLINMESH_AI_TIMEOUT_MS: '5000',
    })).toMatchObject({
      ai: {
        apiKey: 'synthetic-test-key',
        baseUrl: 'https://openrouter.example/api/v1',
        briefModel: 'brief-model',
        catalogEnrichmentModel: 'catalog-enrichment-model',
        investigationModel: 'investigation-model',
        maxResponseBytes: 2048,
        timeoutMs: 5000,
      },
    })
    expect(() => readServerConfig({
      ...requiredEnvironment,
      CLINMESH_AI_BASE_URL: 'https://openrouter.example/api/v1',
    })).toThrow()
    expect(() => readServerConfig({
      ...requiredEnvironment,
      CLINMESH_AI_API_KEY: 'synthetic-test-key',
      CLINMESH_AI_BASE_URL: 'https://openrouter.example/api/v1',
      CLINMESH_AI_BRIEF_MODEL: 'brief-model',
      CLINMESH_AI_INVESTIGATION_MODEL: 'investigation-model',
      CLINMESH_AI_TIMEOUT_MS: '10',
    })).toThrow()
  })

  it('rejects an invalid listener port before startup', () => {
    expect(() => readServerConfig({ CLINMESH_PORT: 'invalid' })).toThrow()
  })

  it('defaults the current reference release to the locked composite release', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'clinmesh-server-lock-'))
    const serverDirectory = join(workspace, 'apps/server')
    await mkdir(serverDirectory, { recursive: true })
    await mkdir(join(workspace, 'data/manifests'), { recursive: true })
    await writeFile(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n', 'utf8')
    await writeFile(join(workspace, 'data/manifests/reference-data.lock.json'), JSON.stringify({
      compositeRelease: { releaseId: 'clinmesh-cn-health-locked.r1' },
    }), 'utf8')
    const requiredEnvironment = {
      CLINMESH_AUTH_SECRET: 'auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/var/lib/clinmesh/clinmesh.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
    }

    try {
      expect(readServerConfig({ ...requiredEnvironment }, serverDirectory)).toMatchObject({
        referenceReleaseId: 'clinmesh-cn-health-locked.r1',
      })
      expect(readServerConfig({
        ...requiredEnvironment,
        CLINMESH_REFERENCE_RELEASE_ID: 'explicit-release',
      }, serverDirectory)).toMatchObject({ referenceReleaseId: 'explicit-release' })
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })

  it('keeps the reference release unset when no valid lock exists in the workspace', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'clinmesh-server-nolock-'))
    await mkdir(join(workspace, 'data/manifests'), { recursive: true })
    await writeFile(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n', 'utf8')
    await writeFile(join(workspace, 'data/manifests/reference-data.lock.json'), 'not json', 'utf8')
    const requiredEnvironment = {
      CLINMESH_AUTH_SECRET: 'auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/var/lib/clinmesh/clinmesh.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
    }

    try {
      expect(readServerConfig({ ...requiredEnvironment }, workspace)).not.toHaveProperty('referenceReleaseId')
    } finally {
      await rm(workspace, { force: true, recursive: true })
    }
  })

  it('loads the workspace .env while preserving explicit environment overrides', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'clinmesh-server-env-'))
    const serverDirectory = join(workspace, 'apps/server')
    await mkdir(serverDirectory, { recursive: true })
    await writeFile(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n', 'utf8')
    await writeFile(join(workspace, '.env'), [
      'CLINMESH_AUTH_SECRET=env-auth-secret-with-at-least-32-characters',
      'CLINMESH_CURSOR_SECRET=env-cursor-secret-with-at-least-32-characters',
      'CLINMESH_DATABASE_PATH=.data/clinmesh.sqlite',
      'CLINMESH_DEMO_PASSWORD=Env-demo-password-2026!',
      'CLINMESH_PORT=51869',
      'CLINMESH_REFERENCE_DATABASE_PATH=.data/reference.sqlite',
      'CLINMESH_GUIDELINE_DATABASE_PATH=.data/guidelines.sqlite',
      'CLINMESH_REFERENCE_RELEASE_ID=reference-production-v1',
      'CLINMESH_DRG_RULES_DIRECTORY=.data/drg-rules/versioned',
      'CLINMESH_DRG_RULES_REVIEW_PATH=.data/drg-rules-review.json',
      '',
    ].join('\n'), 'utf8')
    await writeFile(join(serverDirectory, '.env'), [
      'CLINMESH_AUTH_SECRET=package-auth-secret-with-at-least-32-characters',
      'CLINMESH_CURSOR_SECRET=package-cursor-secret-with-at-least-32-characters',
      'CLINMESH_DATABASE_PATH=.data/package.sqlite',
      'CLINMESH_DEMO_PASSWORD=Package-demo-password-2026!',
      '',
    ].join('\n'), 'utf8')

    try {
      expect(readServerConfig(readServerEnvironment({ CLINMESH_PORT: '51867' }, serverDirectory)))
        .toMatchObject({
          databasePath: join(workspace, '.data/clinmesh.sqlite'),
          port: 51867,
          referenceDatabasePath: join(workspace, '.data/reference.sqlite'),
          guidelineDatabasePath: join(workspace, '.data/guidelines.sqlite'),
          referenceReleaseId: 'reference-production-v1',
          drgRulesDirectory: join(workspace, '.data/drg-rules/versioned'),
          drgRulesReviewPath: join(workspace, '.data/drg-rules-review.json'),
        })
    } finally {
      await rm(workspace, { recursive: true })
    }
  })

  it('登记开发目录只读配置在启动时不读包，拒绝绝对路径、穿越与额外能力字段', () => {
    const environment = { CLINMESH_AUTH_SECRET: 'synthetic-auth-secret-at-least-32-characters', CLINMESH_CURSOR_SECRET: 'synthetic-cursor-secret-at-least-32-characters', CLINMESH_DATABASE_PATH: '/synthetic/main.sqlite', CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!' }
    expect(readServerConfig(environment, '/synthetic/no-such-start-directory').diseasePackDevDirectories).toBeUndefined()
    const config = (value: unknown) => readServerConfig({ ...environment, CLINMESH_DISEASE_PACK_DEV_DIRECTORIES: JSON.stringify(value) }, '/synthetic/no-such-start-directory')
    expect(config({ root: 'author', directories: { candidate: 'candidate' } }).diseasePackDevDirectories).toEqual({ root: '/synthetic/no-such-start-directory/author', directories: { candidate: 'candidate' } })
    for (const value of [
      { root: '/author', directories: { candidate: '../outside' } },
      { root: '/author', directories: { candidate: '/outside' } },
      { root: '/author', directories: { candidate: 'data/../outside' } },
      { root: '/author', directories: { candidate: 'C:\\outside' } },
      { root: '/author', directories: {} },
      { root: '/author', directories: { candidate: 'candidate' }, worldMode: 'sandbox' },
    ]) expect(() => config(value)).toThrow()
  })

  it('parses CLINMESH_REFERENCE_VERIFY_MODE with metadata default and rejects unsupported values', () => {
    const baseEnvironment = {
      CLINMESH_AUTH_SECRET: 'auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/var/lib/clinmesh/clinmesh.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
    }
    expect(readServerConfig(baseEnvironment, '/clinmesh-config-test-isolated')).toMatchObject({
      referenceVerifyMode: 'metadata',
    })
    expect(readServerConfig({
      ...baseEnvironment,
      CLINMESH_REFERENCE_VERIFY_MODE: 'full',
    }, '/clinmesh-config-test-isolated')).toMatchObject({
      referenceVerifyMode: 'full',
    })
    expect(readServerConfig({
      ...baseEnvironment,
      CLINMESH_REFERENCE_VERIFY_MODE: 'metadata',
    }, '/clinmesh-config-test-isolated')).toMatchObject({
      referenceVerifyMode: 'metadata',
    })
    for (const invalidMode of ['', 'none', 'quick', 'strict']) {
      expect(() => readServerConfig({
        ...baseEnvironment,
        CLINMESH_REFERENCE_VERIFY_MODE: invalidMode,
      }, '/clinmesh-config-test-isolated')).toThrow()
    }
  })

  it('rejects in-memory SQLite database paths in server startup configuration', () => {
    const baseEnvironment = {
      CLINMESH_AUTH_SECRET: 'auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'cursor-secret-with-at-least-32-characters',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
    }
    for (const invalidPath of [':memory:', 'file::memory:?cache=shared', 'file:clinmesh.sqlite?mode=memory']) {
      expect(() => readServerConfig({
        ...baseEnvironment,
        CLINMESH_DATABASE_PATH: invalidPath,
      })).toThrow(/in-memory SQLite|:memory:/i)
    }
  })

  it('keeps OTLP export disabled by default and isolates standalone /metrics port from CLINMESH_PORT', () => {
    const baseEnvironment = {
      CLINMESH_AUTH_SECRET: 'auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/var/lib/clinmesh/clinmesh.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
    }
    const defaults = readServerConfig(baseEnvironment, '/clinmesh-config-test-isolated')
    expect(defaults.telemetry.otlp.enabled).toBe(false)
    expect(defaults.metrics).toEqual({
      enabled: true,
      hostname: '127.0.0.1',
      port: 9464,
    })

    // Setting an endpoint alone does not silently turn OTLP export on.
    const endpointOnly = readServerConfig({
      ...baseEnvironment,
      CLINMESH_OTEL_EXPORTER_OTLP_ENDPOINT: 'http://10.10.0.10:4318/v1/traces',
    }, '/clinmesh-config-test-isolated')
    expect(endpointOnly.telemetry.otlp.enabled).toBe(false)

    // Explicit opt-in enables OTLP and allows rebinding /metrics to a hospital intranet address.
    const enabled = readServerConfig({
      ...baseEnvironment,
      CLINMESH_OTEL_EXPORTER_OTLP_ENABLED: 'true',
      CLINMESH_OTEL_EXPORTER_OTLP_ENDPOINT: 'http://10.10.0.10:4318/v1/traces',
      CLINMESH_OTEL_EXPORTER_OTLP_TIMEOUT_MS: '8000',
      CLINMESH_OTEL_SERVICE_NAME: 'clinmesh-hospital-node',
      CLINMESH_LOG_LEVEL: 'warn',
      CLINMESH_METRICS_HOST: '10.10.0.25',
      CLINMESH_METRICS_PORT: '19464',
    }, '/clinmesh-config-test-isolated')
    expect(enabled.telemetry).toEqual({
      logLevel: 'warn',
      otlp: {
        enabled: true,
        endpoint: 'http://10.10.0.10:4318/v1/traces',
        timeoutMs: 8_000,
      },
      serviceName: 'clinmesh-hospital-node',
    })
    expect(enabled.metrics).toEqual({
      enabled: true,
      hostname: '10.10.0.25',
      port: 19464,
    })

    // Rejects binding /metrics on the same port as the main business HTTP server.
    expect(() => readServerConfig({
      ...baseEnvironment,
      CLINMESH_PORT: '51868',
      CLINMESH_METRICS_PORT: '51868',
    }, '/clinmesh-config-test-isolated')).toThrow(/CLINMESH_METRICS_PORT/)

    // Allowing same port number only when metrics listener is explicitly disabled.
    expect(readServerConfig({
      ...baseEnvironment,
      CLINMESH_PORT: '51868',
      CLINMESH_METRICS_ENABLED: 'false',
      CLINMESH_METRICS_PORT: '51868',
    }, '/clinmesh-config-test-isolated').metrics.enabled).toBe(false)
  })

  it('resolves CLINMESH_DEMO_PROFILE and defaults local sandbox dev startup to m1-outpatient while rejecting live-world m1-outpatient', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'clinmesh-demo-profile-config-'))
    try {
      await writeFile(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n')
      // Local sandbox dev startup defaults to m1-outpatient when neither env nor runtime-assembly.json sets demoProfile.
      const devDefault = readServerStartupConfig({}, workspace)
      expect(devDefault.config.demoProfile).toBe('m1-outpatient')

      // Explicit env CLINMESH_DEMO_PROFILE=full-hospital switches back to full hospital capabilities.
      const devFull = readServerStartupConfig({ CLINMESH_DEMO_PROFILE: 'full-hospital' }, workspace)
      expect(devFull.config.demoProfile).toBe('full-hospital')

      // runtime-assembly.json demoProfile is respected when env is unset, and overridden by env when set.
      await mkdir(join(workspace, '.data'), { recursive: true })
      await writeFile(
        join(workspace, '.data/runtime-assembly.json'),
        JSON.stringify(createDefaultRuntimeAssemblyProfile({ worldMode: 'sandbox', demoProfile: 'full-hospital' })),
      )
      expect(readServerStartupConfig({}, workspace).config.demoProfile).toBe('full-hospital')
      expect(readServerStartupConfig({ CLINMESH_DEMO_PROFILE: 'm1-outpatient' }, workspace).config.demoProfile).toBe('m1-outpatient')

      // Rejects m1-outpatient outside sandbox × full-hospital (e.g. live world).
      const liveAssemblyPath = join(workspace, '.data/live-assembly.json')
      await writeFile(
        liveAssemblyPath,
        JSON.stringify(createDefaultRuntimeAssemblyProfile({ worldMode: 'live' })),
      )
      expect(() => readServerConfig({
        CLINMESH_AUTH_SECRET: '0123456789abcdef0123456789abcdef',
        CLINMESH_CURSOR_SECRET: 'fedcba9876543210fedcba9876543210',
        CLINMESH_CREDENTIAL_MASTER_KEY: 'a'.repeat(32),
        CLINMESH_DATABASE_PATH: join(workspace, '.data/live.sqlite'),
        CLINMESH_RUNTIME_ASSEMBLY_PATH: liveAssemblyPath,
        CLINMESH_DEMO_PROFILE: 'm1-outpatient',
      }, workspace)).toThrow(/m1-outpatient/)
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
