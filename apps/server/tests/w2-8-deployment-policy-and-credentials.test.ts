import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  llmCredentialDeleteResponseSchema,
  llmCredentialUpsertResponseSchema,
  serverCredentialsStatusResponseSchema,
  voiceCredentialDeleteResponseSchema,
  voiceCredentialUpsertResponseSchema,
} from '@clinmesh/contracts/runtime-assembly'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { runCredentialsCli } from '../src/credentials-cli.ts'
import { createByokSsrfGuard } from '../src/infrastructure/agents/byok-ssrf-guard.ts'
import {
  CLINMESH_MODULE_CATALOG,
  CredentialStoreError,
  DEFAULT_SANDBOX_MASTER_KEY_FILENAME,
  DEFAULT_SERVER_CREDENTIALS_FILENAME,
  DEPLOYMENT_POLICY_ERROR_CODE,
  DEPLOYMENT_POLICY_KEYS,
  DEPLOYMENT_POLICY_PORT,
  DeploymentPolicyError,
  DeploymentPolicyService,
  FatalModuleConfigurationError,
  ModuleHost,
  RuntimeAssemblyStore,
  ServerCredentialStore,
  capabilityMatrixResponseSchema,
  createDefaultDeploymentPolicy,
  createDefaultRuntimeAssemblyProfile,
  deploymentPolicyResponseSchema,
  resolveDeploymentPolicy,
  updateDeploymentPolicyResponseSchema,
  type DeploymentPolicy,
} from '../src/kernel/index.ts'
import {
  ClinMeshProviderRegistry,
  classifyLlmError,
} from '../src/infrastructure/agents/byok-provider-resolver.ts'
import { DEFAULT_ENABLED_MODULE_IDS } from '../src/modules/data-governance/index.ts'
import { IDENTITY_PORT, type IdentityPort } from '../src/modules/identity/index.ts'
import { attachVoiceSttWebSocket, createVoiceModule, type VoicePort } from '../src/modules/voice/index.ts'
import { createClinMeshServerRuntime as createRawClinMeshServerRuntime } from '../src/runtime.ts'
import {
  createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime,
  withTestPractitionerRoleClient,
} from './fixtures/request-role.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const createClinMeshServerRuntime: typeof createRawClinMeshServerRuntime = async options =>
  withTestPractitionerRoleClient(await createRawClinMeshServerRuntime(options))

const TEST_PASSWORD = 'synthetic-w2-8-password'
const MASTER_KEY_V1 = 'clinmesh-master-key-v1-at-least-32-chars-0001'
const MASTER_KEY_V2 = 'clinmesh-master-key-v2-at-least-32-chars-0002'
const MASTER_KEY_WRONG = 'clinmesh-wrong-key-at-least-32-characters-9999'
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function signIn(app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> }, email: string): Promise<string> {
  const response = await app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost',
    },
    body: JSON.stringify({ email, password: TEST_PASSWORD }),
  })
  expect(response.status).toBe(200)
  const setCookie = response.headers.get('set-cookie')
  expect(setCookie).toBeTruthy()
  return setCookie!.split(';')[0]!
}

describe('W2-8 deployment policy, encrypted credential store, master key rotation, and capability matrix', () => {
  it('resolves exact world defaults when deploymentPolicy is absent in v2 runtime-assembly.json', () => {
    const dir = makeTempDir('clinmesh-w2-8-defaults-')
    const assemblyPath = join(dir, 'runtime-assembly.json')
    const v2WithoutPolicy = createDefaultRuntimeAssemblyProfile({
      worldMode: 'sandbox',
      now: () => new Date('2026-12-08T01:00:00.000Z'),
    })
    expect(v2WithoutPolicy.schemaVersion).toBe(2)
    expect(v2WithoutPolicy.deploymentPolicy).toBeUndefined()

    const store = new RuntimeAssemblyStore({ filePath: assemblyPath })
    store.write(v2WithoutPolicy)
    const loaded = store.read()
    expect(loaded?.schemaVersion).toBe(2)
    expect(loaded?.deploymentPolicy).toBeUndefined()

    expect(resolveDeploymentPolicy(loaded?.deploymentPolicy, 'sandbox', { isDevelopmentMode: true })).toEqual({
      externalLlm: true,
      cloudAndBrowserVoice: true,
      remoteDistribution: true,
      localFileExport: true,
      localFileExportAllowedRoles: [],
      pluginWriteBusinessDb: true,
      byokModelKeys: true,
      localCliCredentials: true,
      externalAgentGrants: true,
    })

    expect(resolveDeploymentPolicy(loaded?.deploymentPolicy, 'sandbox', { isDevelopmentMode: false })).toEqual({
      externalLlm: true,
      cloudAndBrowserVoice: true,
      remoteDistribution: true,
      localFileExport: true,
      localFileExportAllowedRoles: [],
      pluginWriteBusinessDb: true,
      byokModelKeys: true,
      localCliCredentials: false,
      externalAgentGrants: true,
    })

    expect(resolveDeploymentPolicy(undefined, 'live', { isDevelopmentMode: true })).toEqual({
      externalLlm: false,
      cloudAndBrowserVoice: false,
      remoteDistribution: false,
      localFileExport: false,
      localFileExportAllowedRoles: [],
      pluginWriteBusinessDb: false,
      byokModelKeys: false,
      localCliCredentials: false,
      externalAgentGrants: false,
    })

    // Reusable guard API covers items wired by later-merging W2-7 as well
    const guard = new DeploymentPolicyService({
      worldMode: 'live',
      isDevelopmentMode: false,
    })
    for (const key of DEPLOYMENT_POLICY_KEYS) {
      expect(guard.isAllowed(key)).toBe(false)
      expect(() => guard.assertAllowed(key)).toThrowError(DeploymentPolicyError)
      try {
        guard.assertAllowed(key)
      } catch (error) {
        expect(error).toBeInstanceOf(DeploymentPolicyError)
        expect((error as DeploymentPolicyError).code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)
        expect((error as DeploymentPolicyError).status).toBe(403)
      }
    }
  })

  it('enforces exact allowPrivateHosts, CIDR, host:port, and loopback matching when externalLlm is false without allowing public endpoints', async () => {
    const exactHostGuard = new DeploymentPolicyService({
      worldMode: 'live',
      isDevelopmentMode: false,
      allowPrivateHosts: ['10.10.0.5'],
    })

    // Whitelisted private IP is allowed; public cloud LLM and non-whitelisted private/metadata IPs are rejected
    expect(exactHostGuard.isLlmEndpointAllowed({ baseUrl: 'http://10.10.0.5:8000/v1' })).toBe(true)
    expect(() => exactHostGuard.assertLlmEndpointAllowed({ baseUrl: 'http://10.10.0.5:8000/v1' })).not.toThrow()

    expect(exactHostGuard.isLlmEndpointAllowed({ baseUrl: 'https://api.openai.com/v1' })).toBe(false)
    expect(() => exactHostGuard.assertLlmEndpointAllowed({ baseUrl: 'https://api.openai.com/v1' })).toThrowError(DeploymentPolicyError)
    try {
      exactHostGuard.assertLlmEndpointAllowed({ baseUrl: 'https://api.openai.com/v1' })
    } catch (error) {
      expect(error).toBeInstanceOf(DeploymentPolicyError)
      expect((error as DeploymentPolicyError).code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)
      expect((error as DeploymentPolicyError).status).toBe(403)
      expect((error as DeploymentPolicyError).policyKey).toBe('external-llm')
    }

    expect(exactHostGuard.isLlmEndpointAllowed({ baseUrl: 'http://10.10.0.99:8000/v1' })).toBe(false)
    expect(() => exactHostGuard.assertLlmEndpointAllowed({ baseUrl: 'http://10.10.0.99:8000/v1' })).toThrowError(DeploymentPolicyError)
    expect(exactHostGuard.isLlmEndpointAllowed({ baseUrl: 'http://169.254.169.254/v1' })).toBe(false)

    // Loopback endpoints remain allowed under externalLlm: false
    expect(exactHostGuard.isLlmEndpointAllowed({ baseUrl: 'http://localhost:11434/v1' })).toBe(true)
    expect(exactHostGuard.isLlmEndpointAllowed({ baseUrl: 'http://127.0.0.1:8000/v1' })).toBe(true)
    expect(exactHostGuard.isLlmEndpointAllowed({ baseUrl: 'http://[::1]:8000/v1' })).toBe(true)

    // Non-HTTP protocols and invalid URLs are rejected
    expect(exactHostGuard.isLlmEndpointAllowed({ baseUrl: 'ftp://localhost/v1' })).toBe(false)
    expect(exactHostGuard.isLlmEndpointAllowed({ baseUrl: 'not-a-url' })).toBe(false)

    // CIDR and explicit host:port rules match precisely
    const cidrAndPortGuard = new DeploymentPolicyService({
      worldMode: 'live',
      isDevelopmentMode: false,
      allowPrivateHosts: ['10.10.0.0/24', 'vllm.hosp.internal:8000'],
    })
    expect(cidrAndPortGuard.isLlmEndpointAllowed({ baseUrl: 'http://10.10.0.42:8000/v1' })).toBe(true)
    expect(cidrAndPortGuard.isLlmEndpointAllowed({ baseUrl: 'http://10.10.1.42:8000/v1' })).toBe(false)
    expect(cidrAndPortGuard.isLlmEndpointAllowed({ baseUrl: 'http://vllm.hosp.internal:8000/v1' })).toBe(true)
    expect(cidrAndPortGuard.isLlmEndpointAllowed({ baseUrl: 'http://vllm.hosp.internal:9000/v1' })).toBe(false)
    expect(cidrAndPortGuard.isLlmEndpointAllowed({ baseUrl: 'https://api.openai.com/v1' })).toBe(false)

    // Even when runtime is configured with a public server-default AI baseUrl alongside llmAllowPrivateHosts,
    // externalLlm: false must still block the public server-default endpoint
    const dir = makeTempDir('clinmesh-w2-8-private-host-bypass-')
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w28-live',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w28-live',
      databasePath: ':memory:',
      databaseSynchronous: 'NORMAL',
      credentialMasterKey: MASTER_KEY_V1,
      deploymentPolicy: createDefaultDeploymentPolicy('live', { isDevelopmentMode: false }),
      llmAllowPrivateHosts: ['10.10.0.5'],
      ai: {
        apiKey: 'sk-server-public-key',
        baseUrl: 'https://api.openai.com/v1',
        briefModel: 'gpt-4.1-mini',
        consultationModel: 'gpt-4.1-mini',
        investigationModel: 'gpt-4.1-mini',
        maxResponseBytes: 1_048_576,
        timeoutMs: 30_000,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
    })
    try {
      const runtimePolicy = runtime.moduleHost.ports.resolve(DEPLOYMENT_POLICY_PORT)
      expect(runtimePolicy.isLlmEndpointAllowed({ baseUrl: 'https://api.openai.com/v1' })).toBe(false)
      expect(runtimePolicy.isLlmEndpointAllowed({ baseUrl: 'http://10.10.0.5:8000/v1' })).toBe(true)
      expect(runtimePolicy.isLlmEndpointAllowed({ baseUrl: 'http://10.10.0.99:8000/v1' })).toBe(false)

      const doctorCookie = await signIn(runtime.app, 'doctor@demo.clinmesh.local')
      const probePublicServerDefaultResp = await runtime.app.request('/api/agents/providers/test', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          mode: 'live',
          provider: 'openai-compatible',
          modelId: 'gpt-4.1-mini',
        }),
      })
      expect(probePublicServerDefaultResp.status).toBe(403)
      expect((await probePublicServerDefaultResp.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)
    } finally {
      await runtime.close()
    }
  })

  it('encrypts credentials in a separate file, rotates master keys with reencrypt CLI, rejects mismatches without dropping data, and fails closed in live without master key', async () => {
    const sandboxDir = makeTempDir('clinmesh-w2-8-cred-sandbox-')
    const llmSecret = 'sk-super-secret-llm-credential-99887766'
    const voiceSecret = 'sk-super-secret-voice-credential-55443322'

    // 1. Sandbox auto-generates persistent 0o600 master key file when env is absent
    const autoStore = new ServerCredentialStore({
      worldMode: 'sandbox',
      runtimeDataDir: sandboxDir,
      now: () => new Date('2026-12-08T01:00:00.000Z'),
    })
    expect(autoStore.hasMasterKey()).toBe(true)
    const devKeyPath = join(sandboxDir, DEFAULT_SANDBOX_MASTER_KEY_FILENAME)
    expect(existsSync(devKeyPath)).toBe(true)
    expect(statSync(devKeyPath).mode & 0o777).toBe(0o600)

    const savedLlm = autoStore.setLlmCredential('actor-doc-1', {
      provider: 'openai-compatible',
      apiKey: llmSecret,
      baseUrl: 'https://llm.example.invalid/v1',
    })
    expect(savedLlm.configured).toBe(true)
    expect(savedLlm.keyPreview).not.toContain(llmSecret)
    expect(autoStore.getLlmCredential('actor-doc-1', 'openai-compatible')?.apiKey).toBe(llmSecret)

    const credFilePath = join(sandboxDir, DEFAULT_SERVER_CREDENTIALS_FILENAME)
    expect(existsSync(credFilePath)).toBe(true)
    const rawCiphertextFile = readFileSync(credFilePath, 'utf8')
    expect(rawCiphertextFile).not.toContain(llmSecret)
    expect(rawCiphertextFile).toContain('aes-256-gcm')

    // 2. Rotation flow: write with V1 -> read with V2 + previous [V1] -> write voice with V2 -> reencrypt CLI -> drop V1
    const rotateDir = makeTempDir('clinmesh-w2-8-cred-rotate-')
    const rotateCredPath = join(rotateDir, DEFAULT_SERVER_CREDENTIALS_FILENAME)

    const storeV1 = new ServerCredentialStore({
      worldMode: 'live',
      runtimeDataDir: rotateDir,
      filePath: rotateCredPath,
      masterKey: MASTER_KEY_V1,
    })
    storeV1.setLlmCredential('actor-doc-1', {
      provider: 'anthropic',
      apiKey: llmSecret,
    })
    const keyVersionV1 = storeV1.getActiveKeyVersion()!

    const storeRotating = new ServerCredentialStore({
      worldMode: 'live',
      runtimeDataDir: rotateDir,
      filePath: rotateCredPath,
      masterKey: MASTER_KEY_V2,
      previousMasterKeys: [MASTER_KEY_V1],
    })
    const keyVersionV2 = storeRotating.getActiveKeyVersion()!
    expect(keyVersionV2).not.toBe(keyVersionV1)

    // Reading old entry decrypts via previous key version
    expect(storeRotating.getLlmCredential('actor-doc-1', 'anthropic')?.apiKey).toBe(llmSecret)
    // New writes encrypt with V2
    storeRotating.setVoiceCredential('actor-doc-1', { apiKey: voiceSecret, workspace: 'ws-main' })
    const beforeReencrypt = JSON.parse(readFileSync(rotateCredPath, 'utf8')) as {
      entries: Record<string, { keyVersion: string }>
    }
    expect(beforeReencrypt.entries['llm:actor-doc-1:anthropic']?.keyVersion).toBe(keyVersionV1)
    expect(beforeReencrypt.entries['voice:actor-doc-1']?.keyVersion).toBe(keyVersionV2)

    // Wrong master key throws deterministic CREDENTIAL_MASTER_KEY_MISMATCH and NEVER drops credentials or leaks secrets
    const rawBeforeMismatch = readFileSync(rotateCredPath, 'utf8')
    const storeWrong = new ServerCredentialStore({
      worldMode: 'live',
      runtimeDataDir: rotateDir,
      filePath: rotateCredPath,
      masterKey: MASTER_KEY_WRONG,
    })
    let mismatchError: unknown
    try {
      storeWrong.getLlmCredential('actor-doc-1', 'anthropic')
    } catch (error) {
      mismatchError = error
    }
    expect(mismatchError).toBeInstanceOf(CredentialStoreError)
    expect((mismatchError as CredentialStoreError).code).toBe('CREDENTIAL_MASTER_KEY_MISMATCH')
    expect((mismatchError as Error).message).not.toContain(llmSecret)
    expect((mismatchError as Error).message).not.toContain(MASTER_KEY_WRONG)
    expect(readFileSync(rotateCredPath, 'utf8')).toBe(rawBeforeMismatch)

    // Re-encrypt CLI resolves credentials file next to CLINMESH_DATABASE_PATH when --file and CLINMESH_CREDENTIALS_PATH are omitted
    const unrelatedCwd = makeTempDir('clinmesh-w2-8-unrelated-cwd-')
    const cliResult = runCredentialsCli(
      ['reencrypt'],
      {
        CLINMESH_DATABASE_PATH: join(rotateDir, 'clinmesh.sqlite'),
        CLINMESH_CREDENTIAL_MASTER_KEY: MASTER_KEY_V2,
        CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS: MASTER_KEY_V1,
      },
      unrelatedCwd,
    )
    expect(cliResult.exitCode).toBe(0)
    expect(cliResult.ok).toBe(true)
    expect(cliResult.payload).toMatchObject({
      totalEntries: 2,
      reencryptedCount: 1,
      alreadyCurrentCount: 1,
    })
    const cliPayloadText = JSON.stringify(cliResult.payload)
    expect(cliPayloadText).not.toContain(llmSecret)
    expect(cliPayloadText).not.toContain(voiceSecret)
    expect(cliPayloadText).not.toContain(MASTER_KEY_V1)
    expect(cliPayloadText).not.toContain(MASTER_KEY_V2)

    // Dropping V1 after re-encryption still decrypts both LLM and voice credentials cleanly
    const storeV2Only = new ServerCredentialStore({
      worldMode: 'live',
      runtimeDataDir: rotateDir,
      filePath: rotateCredPath,
      masterKey: MASTER_KEY_V2,
    })
    expect(storeV2Only.getLlmCredential('actor-doc-1', 'anthropic')?.apiKey).toBe(llmSecret)
    expect(storeV2Only.getVoiceCredential('actor-doc-1')?.apiKey).toBe(voiceSecret)

    // 3. Live mode without master key refuses features needing decryption to start
    const liveDir = makeTempDir('clinmesh-w2-8-live-nokey-')
    const liveStoreNoKey = new ServerCredentialStore({
      worldMode: 'live',
      runtimeDataDir: liveDir,
    })
    expect(liveStoreNoKey.hasMasterKey()).toBe(false)
    expect(() => liveStoreNoKey.assertReadyForDecryption('voice module')).toThrowError(CredentialStoreError)
    try {
      liveStoreNoKey.assertReadyForDecryption('voice module')
    } catch (error) {
      expect((error as CredentialStoreError).code).toBe('CREDENTIAL_MASTER_KEY_REQUIRED')
    }

    const livePolicyVoiceOn = new DeploymentPolicyService({
      worldMode: 'live',
      initialPolicy: {
        ...createDefaultDeploymentPolicy('live'),
        cloudAndBrowserVoice: true,
      },
    })
    await expect(ModuleHost.boot({
      allowDomainSubset: true,
      worldMode: 'live',
      enabledModules: ['identity', 'voice'],
      deploymentPolicy: livePolicyVoiceOn,
      credentials: liveStoreNoKey,
      modules: [
        {
          id: 'identity',
          layer: 1,
          tier: 'core',
          worlds: ['sandbox', 'live'],
          requires: [],
          ownedTables: [],
          providesPorts: [IDENTITY_PORT],
          consumesPorts: [],
          register(ctx) {
            ctx.ports.register(IDENTITY_PORT, {} as IdentityPort, { providerModuleId: 'identity' })
            return {}
          },
        },
        createVoiceModule(),
      ],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof FatalModuleConfigurationError
      && error.cause instanceof CredentialStoreError
      && error.cause.code === 'CREDENTIAL_MASTER_KEY_REQUIRED'
    ))
  })

  it('enforces all 6 wired egress policies, audits admin deployment-policy updates, preserves policy across profile PUT, and exposes the extended capability matrix without secrets', async () => {
    const dir = makeTempDir('clinmesh-w2-8-http-')
    const dbPath = join(dir, 'clinmesh.sqlite')
    const assemblyPath = join(dir, 'runtime-assembly.json')
    const credPath = join(dir, DEFAULT_SERVER_CREDENTIALS_FILENAME)
    const fakeHome = makeTempDir('clinmesh-w2-8-home-')
    mkdirSync(join(fakeHome, '.pi', 'agent'), { recursive: true })
    writeFileSync(join(fakeHome, '.pi', 'agent', 'models.json'), JSON.stringify({
      providers: {
        'local-pi': {
          name: 'Local Pi',
          api: 'openai-completions',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-local-cli-secret-00001111',
          models: [{ id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini', reasoning: false, contextWindow: 128_000, maxTokens: 4_096 }],
        },
      },
    }))

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w28',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w28',
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: {
        runtimeDataDir: dir,
        runtimeAssemblyPath: assemblyPath,
        syncOnBoot: false,
      },
      credentialMasterKey: MASTER_KEY_V1,
      credentialsPath: credPath,
      onPremLlmEndpoints: ['http://10.10.20.30:8000/v1'],
      llmAllowPrivateHosts: ['10.10.20.30:8000'],
      localProviders: { enabled: true, homeDir: fakeHome, env: {} },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
      isDevelopmentMode: true,
      voice: {
        bailianToken: 'sk-server-bailian-test-token',
      },
    })

    try {
      const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')
      const doctorCookie = await signIn(runtime.app, 'doctor@demo.clinmesh.local')
      const cashierCookie = await signIn(runtime.app, 'cashier@demo.clinmesh.local')

      // 1. Extended capability matrix: items (11), plugins (dynamic from tier==='optional'), deploymentPolicy (8), launchSignature ('disabled'), zero secrets
      const capResp = await runtime.app.request('/api/assembly/v1/capabilities', {
        headers: { cookie: doctorCookie },
      })
      expect(capResp.status).toBe(200)
      const capRawText = await capResp.text()
      expect(capRawText).not.toContain('sk-server-bailian-test-token')
      expect(capRawText).not.toContain(MASTER_KEY_V1)
      expect(capRawText).not.toContain('10.10.20.30')
      const cap = capabilityMatrixResponseSchema.parse(JSON.parse(capRawText))
      const expectedOptionalPlugins = CLINMESH_MODULE_CATALOG
        .filter(entry => entry.tier === 'optional')
        .map(entry => entry.id)
      expect(cap.plugins.map(p => p.moduleId)).toEqual(expectedOptionalPlugins)
      expect(cap.deploymentPolicy).toHaveLength(8)
      expect(cap.deploymentPolicy.every(item => item.allowed)).toBe(true)
      expect(cap.launchSignature).toBe('disabled')

      // 2. Store encrypted LLM + voice credentials via HTTP and verify ciphertext on disk + zero plaintext in SQLite/assembly/responses
      const llmSecret = 'sk-http-byok-secret-1234567890'
      const voiceSecret = 'sk-http-voice-secret-0987654321'

      const putLlmResp = await runtime.app.request('/api/settings/v1/credentials/llm', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          provider: 'openai-compatible',
          apiKey: llmSecret,
          baseUrl: 'https://api.openai.com/v1',
        }),
      })
      expect(putLlmResp.status).toBe(200)
      const putLlmText = await putLlmResp.text()
      expect(putLlmText).not.toContain(llmSecret)
      const putLlmParsed = llmCredentialUpsertResponseSchema.parse(JSON.parse(putLlmText))
      expect(putLlmParsed.credential.configured).toBe(true)
      expect(putLlmParsed.credential.provider).toBe('openai-compatible')

      const putVoiceResp = await runtime.app.request('/api/settings/v1/credentials/voice', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          apiKey: voiceSecret,
          workspace: 'ws-cardio',
        }),
      })
      expect(putVoiceResp.status).toBe(200)
      const putVoiceText = await putVoiceResp.text()
      expect(putVoiceText).not.toContain(voiceSecret)
      const putVoiceParsed = voiceCredentialUpsertResponseSchema.parse(JSON.parse(putVoiceText))
      expect(putVoiceParsed.credential.configured).toBe(true)
      expect(putVoiceParsed.credential.workspace).toBe('ws-cardio')

      const statusResp = await runtime.app.request('/api/settings/v1/credentials', {
        headers: { cookie: doctorCookie },
      })
      expect(statusResp.status).toBe(200)
      const statusText = await statusResp.text()
      expect(statusText).not.toContain(llmSecret)
      expect(statusText).not.toContain(voiceSecret)
      const credStatus = serverCredentialsStatusResponseSchema.parse(JSON.parse(statusText))
      expect(credStatus.llm['openai-compatible'].configured).toBe(true)
      expect(credStatus.voice.configured).toBe(true)

      // Plaintext secrets are NOT in server-credentials.enc.json, runtime-assembly.json, or SQLite DB
      expect(readFileSync(credPath, 'utf8')).not.toContain(llmSecret)
      expect(readFileSync(credPath, 'utf8')).not.toContain(voiceSecret)
      expect(readFileSync(assemblyPath, 'utf8')).not.toContain(llmSecret)
      expect(readFileSync(dbPath).includes(Buffer.from(llmSecret))).toBe(false)
      expect(readFileSync(dbPath).includes(Buffer.from(voiceSecret))).toBe(false)

      // 3. Create an agent session + artifact + external agent grant while policies are ON
      const createSessionResp = await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({ title: '部署策略验证会话' }),
      })
      expect(createSessionResp.status).toBe(201)
      const createdSession = await createSessionResp.json() as { session: { sessionId: string } }
      const sessionId = createdSession.session.sessionId

      const doctorContext = await (await runtime.app.request('/api/auth/context', {
        headers: { cookie: doctorCookie },
      })).json() as {
        actor: {
          actorId: string
          workspaceId: string
          epoch: string
          roleCode: 'outpatient-doctor'
          organizationId: string
          scenarioRunId: string
        }
      }

      const createdArtifact = runtime.artifacts.createArtifact({
        actor: doctorContext.actor,
        scope: {
          encounterId: null,
          caseId: null,
          patientId: null,
        },
        originatingSessionId: sessionId,
        originatingCallId: null,
        kind: 'markdown',
        title: '导出测试产物',
        content: '# 合成测试产物',
        idempotencyScope: 'w2-8-test',
        idempotencyKey: 'w2-8-artifact-export-1',
      })

      const adminContext = await (await runtime.app.request('/api/auth/context', {
        headers: { cookie: adminCookie },
      })).json() as { actor: { practitionerRoleId: string } }
      const adminPractitionerRoleId = adminContext.actor.practitionerRoleId

      const registerClientResp = await runtime.app.request('/api/agent/v1/clients', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'w2-8-register-client-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          name: 'W2-8 Test Agent',
        }),
      })
      expect(registerClientResp.status).toBe(200)
      const registeredClient = await registerClientResp.json() as { agentClientId: string }

      // Issue an evaluation grant while externalAgentGrants is ON, then verify agent CANNOT update deployment policy
      const grantWhileOnResp = await runtime.app.request('/api/agent/v1/grants', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'w2-8-issue-grant-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          agentClientId: registeredClient.agentClientId,
          practitionerRoleId: adminPractitionerRoleId,
          purpose: 'evaluation',
          operationIds: ['admin.deployment-policy.read', 'admin.deployment-policy.update'],
          ttlSeconds: 300,
        }),
      })
      expect(grantWhileOnResp.status).toBe(200)
      const grantData = await grantWhileOnResp.json() as { token: string }

      // Doctor cannot read or update deployment policy
      const doctorReadPolicyResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        headers: { cookie: doctorCookie },
      })
      expect(doctorReadPolicyResp.status).toBe(403)

      // Agent token cannot update deployment policy (human administrator only!)
      const agentUpdatePolicyResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${grantData.token}`,
          'idempotency-key': 'agent-cannot-update-policy-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ externalLlm: false }),
      })
      expect(agentUpdatePolicyResp.status).toBe(403)

      // 4. Administrator human updates deployment policy -> close all 8 items, with per-role export override for outpatient-doctor
      const nextPolicyPayload: Partial<DeploymentPolicy> = {
        externalLlm: false,
        cloudAndBrowserVoice: false,
        remoteDistribution: false,
        localFileExport: false,
        localFileExportAllowedRoles: ['outpatient-doctor'],
        pluginWriteBusinessDb: false,
        byokModelKeys: false,
        localCliCredentials: false,
        externalAgentGrants: false,
      }
      const updatePolicyResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'admin-policy-lockdown-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify(nextPolicyPayload),
      })
      expect(updatePolicyResp.status).toBe(200)
      const updatedPolicy = updateDeploymentPolicyResponseSchema.parse(await updatePolicyResp.json())
      expect(updatedPolicy.data.policy).toEqual(nextPolicyPayload)
      expect(updatedPolicy.data.isCustom).toBe(true)

      // Verify AuditEvent recorded for admin.deployment-policy.update
      const auditCount = runtime.database.driver.prepare(
        `SELECT COUNT(*) AS count FROM audit_log WHERE operation = 'admin.deployment-policy.update'`,
      ).get() as { count: number }
      expect(auditCount.count).toBe(1)

      // Verify GET /api/his/v1/admin/deployment-policy matches
      const getPolicyResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        headers: { cookie: adminCookie },
      })
      expect(getPolicyResp.status).toBe(200)
      expect(deploymentPolicyResponseSchema.parse(await getPolicyResp.json()).policy).toEqual(nextPolicyPayload)

      // 5. PUT /api/assembly/v1/profile preserves saved deploymentPolicy!
      const profileBefore = await (await runtime.app.request('/api/assembly/v1/profile', {
        headers: { cookie: adminCookie },
      })).json() as { desiredProfile: { enabledModules: string[]; deploymentPolicy?: DeploymentPolicy } }
      expect(profileBefore.desiredProfile.deploymentPolicy).toEqual(nextPolicyPayload)

      const putProfileResp = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          enabledModules: profileBefore.desiredProfile.enabledModules,
        }),
      })
      expect(putProfileResp.status).toBe(200)
      const diskAfterPut = JSON.parse(readFileSync(assemblyPath, 'utf8')) as {
        schemaVersion: number
        deploymentPolicy?: DeploymentPolicy
      }
      expect(diskAfterPut.schemaVersion).toBe(2)
      expect(diskAfterPut.deploymentPolicy).toEqual(nextPolicyPayload)

      // 6. Verify all 6 wired call-site egress checks return 403 DEPLOYMENT_POLICY_DISABLED:
      // 6a. external-agent-grants
      const grantWhileOffResp = await runtime.app.request('/api/agent/v1/grants', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'w2-8-issue-grant-blocked-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          agentClientId: registeredClient.agentClientId,
          practitionerRoleId: adminPractitionerRoleId,
          purpose: 'assist',
          operationIds: ['admin.deployment-policy.read'],
          ttlSeconds: 300,
        }),
      })
      expect(grantWhileOffResp.status).toBe(403)
      expect((await grantWhileOffResp.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      // 6b. cloud-and-browser-voice
      const voiceConfigOff = await (await runtime.app.request('/api/voice/config', {
        headers: { cookie: doctorCookie },
      })).json() as { policyDisabled?: boolean }
      expect(voiceConfigOff.policyDisabled).toBe(true)

      const voiceTtsOffResp = await runtime.app.request('/api/voice/tts', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({ text: '您好，请深呼吸。' }),
      })
      expect(voiceTtsOffResp.status).toBe(403)
      expect((await voiceTtsOffResp.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      // 6c. byok-model-keys
      const saveLlmOffResp = await runtime.app.request('/api/settings/v1/credentials/llm', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({ provider: 'gemini', apiKey: 'sk-blocked-byok-key-1111' }),
      })
      expect(saveLlmOffResp.status).toBe(403)
      expect((await saveLlmOffResp.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      // 6d. local-cli-credentials
      const catalogOff = await (await runtime.app.request('/api/agents/providers/catalog', {
        headers: { cookie: doctorCookie },
      })).json() as { discoveryEnabled: boolean; localProviders: unknown[] }
      expect(catalogOff.discoveryEnabled).toBe(false)
      expect(catalogOff.localProviders).toEqual([])

      const testLocalOffResp = await runtime.app.request('/api/agents/providers/test', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          mode: 'local',
          localProviderId: 'pi:local-pi',
          modelId: 'gpt-4.1-mini',
        }),
      })
      expect(testLocalOffResp.status).toBe(403)
      expect((await testLocalOffResp.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      // 6e. external-llm + on-prem allowlist preserved
      const policyGuard = runtime.moduleHost.ports.resolve(DEPLOYMENT_POLICY_PORT)
      expect(policyGuard.isLlmEndpointAllowed({ baseUrl: 'https://api.openai.com/v1' })).toBe(false)
      expect(policyGuard.isLlmEndpointAllowed({ baseUrl: 'http://10.10.20.30:8000/v1' })).toBe(true)
      expect(policyGuard.isLlmEndpointAllowed({ baseUrl: 'http://169.254.169.254/v1' })).toBe(false)

      // Re-enable byokModelKeys while keeping externalLlm OFF to verify external LLM is rejected at HTTP turn boundary while SSRF guard still blocks unallowlisted private IPs
      const enableByokOnlyResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'admin-enable-byok-only-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ byokModelKeys: true }),
      })
      expect(enableByokOnlyResp.status).toBe(200)

      const externalTurnResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
          'x-clinmesh-llm-mode': 'live',
          'x-clinmesh-llm-provider': 'openai-compatible',
          'x-clinmesh-llm-base-url': 'https://api.openai.com/v1',
          'x-clinmesh-llm-model-id': 'gpt-4.1-mini',
        },
        body: JSON.stringify({ content: '测试院外大模型阻断' }),
      })
      expect(externalTurnResp.status).toBe(403)
      expect((await externalTurnResp.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      // 6f. local-file-export: doctor IS in localFileExportAllowedRoles -> allowed; cashier is NOT -> 403 DEPLOYMENT_POLICY_DISABLED
      const doctorSessionExport = await runtime.app.request(`/api/agents/sessions/${sessionId}/export`, {
        headers: {
          cookie: doctorCookie,
        },
      })
      expect(doctorSessionExport.status).toBe(200)

      const doctorArtifactExport = await runtime.app.request(`/api/artifacts/${createdArtifact.artifact.artifactId}/export`, {
        headers: { cookie: doctorCookie },
      })
      expect(doctorArtifactExport.status).toBe(200)

      // Capability matrix reflects per-role local-file-export override accurately!
      const doctorCapAfter = capabilityMatrixResponseSchema.parse(
        await (await runtime.app.request('/api/assembly/v1/capabilities', {
          headers: { cookie: doctorCookie },
        })).json(),
      )
      expect(doctorCapAfter.deploymentPolicy.find(item => item.item === 'local-file-export')?.allowed).toBe(true)
      expect(doctorCapAfter.deploymentPolicy.find(item => item.item === 'external-llm')?.allowed).toBe(false)

      const cashierCapAfter = capabilityMatrixResponseSchema.parse(
        await (await runtime.app.request('/api/assembly/v1/capabilities', {
          headers: { cookie: cashierCookie },
        })).json(),
      )
      expect(cashierCapAfter.deploymentPolicy.find(item => item.item === 'local-file-export')?.allowed).toBe(false)

      // Remove doctor from localFileExportAllowedRoles -> both session and artifact exports return 403 DEPLOYMENT_POLICY_DISABLED
      const clearRoleOverrideResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'admin-clear-export-roles-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ localFileExport: false, localFileExportAllowedRoles: [] }),
      })
      expect(clearRoleOverrideResp.status).toBe(200)

      const blockedSessionExport = await runtime.app.request(`/api/agents/sessions/${sessionId}/export`, {
        headers: {
          cookie: doctorCookie,
        },
      })
      expect(blockedSessionExport.status).toBe(403)
      expect((await blockedSessionExport.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      const blockedArtifactExport = await runtime.app.request(`/api/artifacts/${createdArtifact.artifact.artifactId}/export`, {
        headers: { cookie: doctorCookie },
      })
      expect(blockedArtifactExport.status).toBe(403)
      expect((await blockedArtifactExport.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      // 7. Deleting stored LLM and voice credentials returns exact contract response payloads
      const deleteLlmResp = await runtime.app.request('/api/settings/v1/credentials/llm/openai-compatible', {
        method: 'DELETE',
        headers: { cookie: doctorCookie, origin: 'http://localhost' },
      })
      expect(deleteLlmResp.status).toBe(200)
      expect(llmCredentialDeleteResponseSchema.parse(await deleteLlmResp.json())).toEqual({
        deleted: true,
        provider: 'openai-compatible',
      })

      const deleteVoiceResp = await runtime.app.request('/api/settings/v1/credentials/voice', {
        method: 'DELETE',
        headers: { cookie: doctorCookie, origin: 'http://localhost' },
      })
      expect(deleteVoiceResp.status).toBe(200)
      expect(voiceCredentialDeleteResponseSchema.parse(await deleteVoiceResp.json())).toEqual({
        deleted: true,
      })
    } finally {
      await runtime.close()
    }
  })

  it('rechecks deployment policy before each upstream LLM dispatch (BYOK, external LLM, and local CLI) even after a turn is already bound', async () => {
    const policy = new DeploymentPolicyService({
      worldMode: 'sandbox',
      isDevelopmentMode: true,
    })

    const fakeHome = makeTempDir('clinmesh-w2-8-midturn-home-')
    mkdirSync(join(fakeHome, '.pi', 'agent'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.pi', 'agent', 'models.json'),
      JSON.stringify({
        providers: {
          'local-pi': {
            name: 'Local Pi',
            baseUrl: 'https://api.openai.com/v1',
            api: 'openai-completions',
            apiKey: 'sk-local-midturn-test-1234',
            models: [{ id: 'gpt-4.1-mini', name: 'Local Pi Mini', reasoning: false, contextWindow: 128_000, maxTokens: 4_096 }],
          },
        },
      }),
      'utf8',
    )

    let upstreamFetchCalls = 0
    const forbiddenFetch: typeof fetch = async () => {
      upstreamFetchCalls += 1
      throw new Error('Upstream fetch must not be invoked after deployment policy revocation')
    }

    const providers = new ClinMeshProviderRegistry({
      deploymentPolicy: policy,
      localProviders: {
        enabled: true,
        homeDir: fakeHome,
        env: {},
      },
    })

    try {
      const byokConfig = providers.resolveTurnConfig('assistant', {
        'x-clinmesh-llm-provider': 'openai-compatible',
        'x-clinmesh-llm-base-url': 'https://api.openai.com/v1',
        'x-clinmesh-llm-model': 'gpt-4.1-mini',
        'x-clinmesh-llm-api-key': 'sk-byok-midturn-key-1234',
      })
      expect(byokConfig).not.toBeNull()
      providers.bindTurn('session-byok', byokConfig!)

      const localConfig = providers.resolveTurnConfig('assistant', {
        'x-clinmesh-llm-mode': 'local',
        'x-clinmesh-llm-local-provider': 'pi:local-pi',
        'x-clinmesh-llm-model': 'gpt-4.1-mini',
      })
      expect(localConfig).not.toBeNull()
      providers.bindTurn('session-local', localConfig!)

      const readTerminalError = async (sessionId: string, config: NonNullable<typeof byokConfig>): Promise<string> => {
        const model = {
          id: config.modelId,
          name: config.modelId,
          api: 'openai-completions' as const,
          provider: config.internalProviderId,
          baseUrl: config.baseUrl ?? 'https://api.openai.com/v1',
          reasoning: false,
          input: ['text' as const],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4_096,
        }
        const stream = providers.models.streamSimple(
          model,
          {
            messages: [{ role: 'user', content: 'next tool step', timestamp: Date.now() }],
          },
          { sessionId, fetch: forbiddenFetch },
        )
        let errorMessage = ''
        for await (const event of stream) {
          if (event.type === 'error') {
            errorMessage = event.error.errorMessage ?? ''
          }
        }
        return errorMessage
      }

      // 1. Revoke byokModelKeys mid-turn -> BYOK dispatch fails closed without hitting upstream fetch
      policy.setPolicy({ ...policy.getPolicy(), byokModelKeys: false })
      const byokRevokedError = await readTerminalError('session-byok', byokConfig!)
      expect(byokRevokedError).toContain(DEPLOYMENT_POLICY_ERROR_CODE)
      expect(classifyLlmError(byokRevokedError).code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      // 2. Re-enable byokModelKeys but revoke externalLlm -> BYOK external endpoint still blocked
      policy.setPolicy({ ...policy.getPolicy(), byokModelKeys: true, externalLlm: false })
      const externalRevokedError = await readTerminalError('session-byok', byokConfig!)
      expect(externalRevokedError).toContain(DEPLOYMENT_POLICY_ERROR_CODE)

      // 3. Local CLI dispatch fails when externalLlm is false, and also when localCliCredentials is false
      const localExternalRevokedError = await readTerminalError('session-local', localConfig!)
      expect(localExternalRevokedError).toContain(DEPLOYMENT_POLICY_ERROR_CODE)

      policy.setPolicy({ ...policy.getPolicy(), externalLlm: true, localCliCredentials: false })
      const localCredsRevokedError = await readTerminalError('session-local', localConfig!)
      expect(localCredsRevokedError).toContain(DEPLOYMENT_POLICY_ERROR_CODE)

      expect(upstreamFetchCalls).toBe(0)
    } finally {
      await providers.close()
    }
  })

  it('restores or removes runtime-assembly.json when enclosing CommandExecutor fails after policy file write', async () => {
    const dir = makeTempDir('clinmesh-w2-8-policy-rollback-')
    const dbPath = join(dir, 'clinmesh.sqlite')
    const assemblyPath = join(dir, 'runtime-assembly.json')
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w28-rb',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w28-rb',
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
      dataGovernance: {
        runtimeDataDir: dir,
        runtimeAssemblyPath: assemblyPath,
        syncOnBoot: false,
      },
    })

    try {
      const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')

      // Case 1: No runtime-assembly.json existed beforehand -> post-handler SQLite receipt failure removes newly written file
      rmSync(assemblyPath, { force: true })
      expect(existsSync(assemblyPath)).toBe(false)
      runtime.database.driver.exec(`
        CREATE TRIGGER test_fail_policy_receipt
        BEFORE INSERT ON audit_log
        WHEN NEW.operation = 'admin.deployment-policy.update' AND NEW.outcome = 'success'
        BEGIN
          SELECT RAISE(ABORT, 'simulated-audit-commit-failure');
        END;
      `)

      const failedFirstResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'rollback-no-prior-file-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ externalLlm: false }),
      })
      expect(failedFirstResp.status).toBe(500)
      expect(existsSync(assemblyPath)).toBe(false)
      expect(runtime.dataGovernance.getDeploymentPolicy().policy.externalLlm).toBe(true)

      // Drop trigger, persist a valid baseline policy file, then trigger failure again -> disk restores previous policy
      runtime.database.driver.exec('DROP TRIGGER test_fail_policy_receipt;')
      const baselineResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'rollback-baseline-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ remoteDistribution: false }),
      })
      expect(baselineResp.status).toBe(200)
      expect(existsSync(assemblyPath)).toBe(true)
      const baselineOnDisk = JSON.parse(readFileSync(assemblyPath, 'utf8')) as {
        deploymentPolicy: { remoteDistribution: boolean; externalLlm: boolean }
      }
      expect(baselineOnDisk.deploymentPolicy.remoteDistribution).toBe(false)
      expect(baselineOnDisk.deploymentPolicy.externalLlm).toBe(true)

      runtime.database.driver.exec(`
        CREATE TRIGGER test_fail_policy_receipt
        BEFORE INSERT ON audit_log
        WHEN NEW.operation = 'admin.deployment-policy.update' AND NEW.outcome = 'success'
        BEGIN
          SELECT RAISE(ABORT, 'simulated-audit-commit-failure-2');
        END;
      `)
      const failedSecondResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'rollback-with-prior-file-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ externalLlm: false, remoteDistribution: true }),
      })
      expect(failedSecondResp.status).toBe(500)
      const restoredOnDisk = JSON.parse(readFileSync(assemblyPath, 'utf8')) as {
        deploymentPolicy: { remoteDistribution: boolean; externalLlm: boolean }
      }
      expect(restoredOnDisk.deploymentPolicy.remoteDistribution).toBe(false)
      expect(restoredOnDisk.deploymentPolicy.externalLlm).toBe(true)
      expect(runtime.dataGovernance.getDeploymentPolicy().policy.remoteDistribution).toBe(false)
      expect(runtime.dataGovernance.getDeploymentPolicy().policy.externalLlm).toBe(true)
    } finally {
      await runtime.close()
    }
  })

  it('blocks 307 redirects from an approved on-prem endpoint to an unapproved public LLM endpoint when externalLlm is false', async () => {
    const redirectServer = createServer((_req, res) => {
      res.writeHead(307, { location: 'https://api.openai.com/v1/chat/completions' })
      res.end()
    })
    await new Promise<void>(resolve => redirectServer.listen(0, '127.0.0.1', () => resolve()))
    const port = (redirectServer.address() as AddressInfo).port
    const onPremOrigin = `http://127.0.0.1:${port}`

    const policy = new DeploymentPolicyService({
      worldMode: 'live',
      initialPolicy: {
        ...createDefaultDeploymentPolicy('live'),
        externalLlm: false,
        byokModelKeys: true,
      },
      onPremLlmEndpoints: [`${onPremOrigin}/v1`],
      allowPrivateHosts: [`127.0.0.1:${port}`],
    })

    const guard = createByokSsrfGuard({
      allowPrivateHosts: [`127.0.0.1:${port}`],
      assertDestinationAllowed: (url) => {
        policy.assertLlmEndpointAllowed({ baseUrl: url.toString() })
      },
    })

    try {
      await expect(
        guard.fetch(`${onPremOrigin}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'on-prem-1', messages: [{ role: 'user', content: 'PHI test' }] }),
        }),
      ).rejects.toThrow(DeploymentPolicyError)
    } finally {
      await guard.close()
      await new Promise<void>(resolve => redirectServer.close(() => resolve()))
    }
  })

  it('cancels an active /api/voice/stt WebSocket session and stops forwarding audio frames immediately when cloudAndBrowserVoice is revoked', async () => {
    const policy = new DeploymentPolicyService({
      worldMode: 'sandbox',
      isDevelopmentMode: true,
    })

    let fedChunks = 0
    let cancelCalls = 0
    const stubVoice: VoicePort = {
      getConfig: () => ({
        sttProvider: 'server',
        ttsProvider: 'server',
        sttAvailable: true,
        ttsAvailable: true,
        browserFallbackAllowed: true,
        ttsOptions: ['rate'],
        serverTokenConfigured: true,
        defaultVoice: 'mature-male',
        sampleRate: 16000,
        voices: [],
        policyDisabled: !policy.isAllowed('cloud-and-browser-voice'),
      }),
      synthesize: async () => ({ wav: new Uint8Array(), voice: 'mature-male', rate: 1 }),
      openSttSession: async ({ callbacks }) => {
        queueMicrotask(() => callbacks.onReady())
        return {
          feedAudio: () => {
            fedChunks += 1
          },
          commit: () => {},
          stop: () => {},
          cancel: () => {
            cancelCalls += 1
          },
        }
      },
    }

    const stubIdentity = {
      assertTrustedMutation: () => {},
      resolveSessionContext: async () => ({
        actor: { actorId: 'actor-doctor-1' },
      }),
    } as unknown as IdentityPort

    const httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    attachVoiceSttWebSocket(httpServer, {
      identity: stubIdentity,
      voice: stubVoice,
      deploymentPolicy: policy,
    })

    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()))
    const port = (httpServer.address() as AddressInfo).port

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voice/stt`, {
        headers: { origin: `http://127.0.0.1:${port}` },
      })
      const messages: Array<{ type?: string; code?: string }> = []
      const closedPromise = new Promise<{ code: number }>((resolve) => {
        ws.once('close', code => resolve({ code }))
      })
      const readyPromise = new Promise<void>((resolve, reject) => {
        ws.on('message', (raw) => {
          const parsed = JSON.parse(raw.toString()) as { type?: string; code?: string }
          messages.push(parsed)
          if (parsed.type === 'ready') resolve()
        })
        ws.once('error', reject)
      })

      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve())
        ws.once('error', reject)
      })

      ws.send(JSON.stringify({ type: 'start', mode: 'continuous', sampleRate: 16000 }))
      await readyPromise

      // 1. Before revocation: binary audio chunk is forwarded to upstream Paraformer session
      ws.send(Buffer.from([1, 2, 3, 4]))
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(fedChunks).toBe(1)

      // 2. Revoke cloudAndBrowserVoice mid-session -> subsequent audio frame is NOT forwarded, session cancelled, WS closed 1008
      policy.setPolicy({ ...policy.getPolicy(), cloudAndBrowserVoice: false })
      ws.send(Buffer.from([5, 6, 7, 8]))

      const closedEvent = await closedPromise
      expect(closedEvent.code).toBe(1008)
      expect(fedChunks).toBe(1)
      expect(cancelCalls).toBe(1)
      expect(messages.some(m => m.type === 'error' && m.code === DEPLOYMENT_POLICY_ERROR_CODE)).toBe(true)
    } finally {
      await new Promise<void>(resolve => httpServer.close(() => resolve()))
    }
  })

  it('enforces live server-side local-file-export gate on POST /api/data/v1/lakehouse/research/export.csv including immediate revocation and role allowlist', async () => {
    const dir = makeTempDir('clinmesh-w2-8-lakehouse-csv-gate-')
    const dbPath = join(dir, 'his.sqlite')
    const assemblyPath = join(dir, 'runtime-assembly.json')
    writeFileSync(assemblyPath, `${JSON.stringify(createDefaultRuntimeAssemblyProfile({
      worldMode: 'sandbox',
      capabilityScope: 'full-hospital',
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'lakehouse'],
      now: () => new Date('2026-12-08T08:00:00.000Z'),
    }), null, 2)}\n`, 'utf8')

    const runtime = await createClinMeshServerRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w2-8-csv',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w2-8-csv',
      databasePath: dbPath,
      dataGovernance: {
        runtimeDataDir: dir,
        runtimeAssemblyPath: assemblyPath,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })

    const signIn = async (email: string) => {
      const resp = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email, password: TEST_PASSWORD }),
      })
      expect(resp.status).toBe(200)
      return (resp.headers.get('set-cookie') ?? '').split(';')[0]!
    }

    try {
      const adminCookie = await signIn('admin@demo.clinmesh.local')
      const doctorCookie = await signIn('doctor@demo.clinmesh.local')
      const cashierCookie = await signIn('cashier@demo.clinmesh.local')

      const samplePayload = {
        rows: [{
          id: 'pat-csv-1',
          identifier: 'MRN-CSV-001',
          name: '张三丰',
          gender: 'male',
          birthDate: '1970-05-12',
          age: 56,
        }],
      }

      // 1. Default sandbox allows local-file-export -> 200 text/csv + audit recorded
      const okResp = await runtime.app.request('/api/data/v1/lakehouse/research/export.csv', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify(samplePayload),
      })
      expect(okResp.status).toBe(200)
      expect(okResp.headers.get('content-type')).toContain('text/csv')
      const csvText = await okResp.text()
      expect(csvText).toContain('PatientID,Identifier,Name,Gender,BirthDate,Age')
      expect(csvText).toContain('pat-csv-1,MRN-CSV-001,张三丰,male,1970-05-12,56')

      // 2. Admin revokes localFileExport -> outpatient-doctor is IMMEDIATELY blocked with 403 DEPLOYMENT_POLICY_DISABLED
      const revokeResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'w2-8-csv-revoke-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          localFileExport: false,
          localFileExportAllowedRoles: [],
        }),
      })
      expect(revokeResp.status).toBe(200)

      const blockedResp = await runtime.app.request('/api/data/v1/lakehouse/research/export.csv', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify(samplePayload),
      })
      expect(blockedResp.status).toBe(403)
      const blockedBody = await blockedResp.json() as {
        error: { code: string; details?: { policyKey?: string }; message: string }
      }
      expect(blockedBody.error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)
      expect(blockedBody.error.details?.policyKey).toBe('local-file-export')

      // 3. Per-role allowlist grants outpatient-doctor while cashier remains blocked
      const roleAllowResp = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'w2-8-csv-role-allow-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          localFileExport: false,
          localFileExportAllowedRoles: ['outpatient-doctor'],
        }),
      })
      expect(roleAllowResp.status).toBe(200)

      const doctorAllowedAgain = await runtime.app.request('/api/data/v1/lakehouse/research/export.csv', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify(samplePayload),
      })
      expect(doctorAllowedAgain.status).toBe(200)

      const cashierBlocked = await runtime.app.request('/api/data/v1/lakehouse/research/export.csv', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: cashierCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify(samplePayload),
      })
      expect(cashierBlocked.status).toBe(403)
      expect((await cashierBlocked.json() as { error: { code: string } }).error.code).toBe(DEPLOYMENT_POLICY_ERROR_CODE)

      // Audit events recorded for both allowed & blocked export attempts
      const auditRows = runtime.database.driver.prepare(
        `SELECT outcome FROM audit_log WHERE operation = 'lakehouse.research.export.csv' ORDER BY rowid ASC`,
      ).all() as Array<{ outcome: string }>
      expect(auditRows.map(row => row.outcome)).toEqual(['success', 'failed', 'success', 'failed'])
    } finally {
      await runtime.close()
    }
  })

  it('serializes concurrent cross-process credential save/delete and reencrypt via lockfile + fingerprint verification without lost updates or V1 rollback', async () => {
    const dir = makeTempDir('clinmesh-w2-8-cred-concurrency-')
    const credPath = join(dir, DEFAULT_SERVER_CREDENTIALS_FILENAME)
    const lockPath = `${credPath}.lock`

    // 1. Stale dead-PID lockfile is automatically reclaimed without losing credentials
    const deadProc = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' })
    expect(deadProc.status).toBe(0)
    expect(deadProc.pid).toBeTypeOf('number')
    writeFileSync(lockPath, JSON.stringify({
      pid: deadProc.pid,
      token: 'stale-dead-token',
      createdAt: '2026-12-08T00:00:00.000Z',
    }), { encoding: 'utf8', mode: 0o600 })

    const storeV1 = new ServerCredentialStore({
      worldMode: 'live',
      filePath: credPath,
      masterKey: MASTER_KEY_V1,
    })
    for (let i = 0; i < 4; i += 1) {
      storeV1.setLlmCredential(`actor-keep-${i}`, {
        provider: 'anthropic',
        apiKey: `sk-ant-keep-v1-secret-${i}`,
      })
    }
    for (let i = 0; i < 2; i += 1) {
      storeV1.setLlmCredential(`actor-del-${i}`, {
        provider: 'gemini',
        apiKey: `sk-gem-del-v1-secret-${i}`,
      })
    }
    expect(existsSync(lockPath)).toBe(false)

    // 2. Active live-PID lockfile causes deterministic CREDENTIAL_STORE_LOCK_TIMEOUT (503) without mutating file
    const rawBeforeLockTimeout = readFileSync(credPath, 'utf8')
    writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      token: 'held-live-token',
      createdAt: new Date().toISOString(),
    }), { encoding: 'utf8', mode: 0o600 })
    try {
      const storeShortTimeout = new ServerCredentialStore({
        worldMode: 'live',
        filePath: credPath,
        masterKey: MASTER_KEY_V2,
        previousMasterKeys: [MASTER_KEY_V1],
        lockTimeoutMs: 120,
      })
      let timeoutErr: unknown
      try {
        storeShortTimeout.setVoiceCredential('actor-timeout', { apiKey: 'sk-voice-timeout' })
      } catch (error) {
        timeoutErr = error
      }
      expect(timeoutErr).toBeInstanceOf(CredentialStoreError)
      expect((timeoutErr as CredentialStoreError).code).toBe('CREDENTIAL_STORE_LOCK_TIMEOUT')
      expect((timeoutErr as CredentialStoreError).status).toBe(503)
      expect(readFileSync(credPath, 'utf8')).toBe(rawBeforeLockTimeout)
    } finally {
      rmSync(lockPath, { force: true })
    }

    // 3. Spawn real overlapping child processes: online save, delete, and CLI reencrypt concurrently
    const serverRoot = fileURLToPath(new URL('..', import.meta.url))
    const tsxBin = join(serverRoot, 'node_modules', '.bin', 'tsx')
    const storeModulePath = join(serverRoot, 'src', 'kernel', 'credential-store.ts')
    const cliModulePath = join(serverRoot, 'src', 'credentials-cli.ts')

    const runWorker = (script: string): Promise<{ code: number | null; stderr: string }> => (
      new Promise((resolveWorker, rejectWorker) => {
        const child = spawn(tsxBin, ['-e', script], {
          cwd: serverRoot,
          env: {
            ...process.env,
            CRED_FILE: credPath,
            CRED_KEY_V1: MASTER_KEY_V1,
            CRED_KEY_V2: MASTER_KEY_V2,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stderr = ''
        child.stderr.on('data', chunk => { stderr += String(chunk) })
        child.once('error', rejectWorker)
        child.once('exit', code => resolveWorker({ code, stderr }))
      })
    )

    const workerResults = await Promise.all([
      // Worker 1 & 2: reencrypt CLI running repeatedly
      runWorker(`
        import { runCredentialsCli } from ${JSON.stringify(cliModulePath)};
        for (let i = 0; i < 4; i += 1) {
          const r = runCredentialsCli(['reencrypt', '--file', process.env.CRED_FILE!], {
            CLINMESH_CREDENTIAL_MASTER_KEY: process.env.CRED_KEY_V2!,
            CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS: process.env.CRED_KEY_V1!,
          });
          if (!r.ok) { console.error(JSON.stringify(r)); process.exit(1); }
        }
      `),
      runWorker(`
        import { runCredentialsCli } from ${JSON.stringify(cliModulePath)};
        for (let i = 0; i < 4; i += 1) {
          const r = runCredentialsCli(['reencrypt', '--file', process.env.CRED_FILE!], {
            CLINMESH_CREDENTIAL_MASTER_KEY: process.env.CRED_KEY_V2!,
            CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS: process.env.CRED_KEY_V1!,
          });
          if (!r.ok) { console.error(JSON.stringify(r)); process.exit(1); }
        }
      `),
      // Worker 3: online saves (batch A)
      runWorker(`
        import { ServerCredentialStore } from ${JSON.stringify(storeModulePath)};
        const store = new ServerCredentialStore({
          worldMode: 'live',
          filePath: process.env.CRED_FILE!,
          masterKey: process.env.CRED_KEY_V2!,
          previousMasterKeys: [process.env.CRED_KEY_V1!],
        });
        for (let i = 0; i < 3; i += 1) {
          store.setLlmCredential('actor-new-a-' + i, { provider: 'openai-compatible', apiKey: 'sk-new-a-secret-' + i });
        }
        store.setVoiceCredential('actor-voice-a', { apiKey: 'sk-voice-a-secret' });
      `),
      // Worker 4: online saves (batch B)
      runWorker(`
        import { ServerCredentialStore } from ${JSON.stringify(storeModulePath)};
        const store = new ServerCredentialStore({
          worldMode: 'live',
          filePath: process.env.CRED_FILE!,
          masterKey: process.env.CRED_KEY_V2!,
          previousMasterKeys: [process.env.CRED_KEY_V1!],
        });
        for (let i = 0; i < 3; i += 1) {
          store.setLlmCredential('actor-new-b-' + i, { provider: 'anthropic', apiKey: 'sk-new-b-secret-' + i });
        }
        store.setVoiceCredential('actor-voice-b', { apiKey: 'sk-voice-b-secret' });
      `),
      // Worker 5: online deletes
      runWorker(`
        import { ServerCredentialStore } from ${JSON.stringify(storeModulePath)};
        const store = new ServerCredentialStore({
          worldMode: 'live',
          filePath: process.env.CRED_FILE!,
          masterKey: process.env.CRED_KEY_V2!,
          previousMasterKeys: [process.env.CRED_KEY_V1!],
        });
        store.deleteLlmCredential('actor-del-0', 'gemini');
        store.deleteLlmCredential('actor-del-1', 'gemini');
      `),
    ])

    for (const res of workerResults) {
      expect(res.code, res.stderr).toBe(0)
    }

    // Drop V1 completely -> every remaining & newly created entry must be V2-encrypted and intact!
    const storeV2Only = new ServerCredentialStore({
      worldMode: 'live',
      filePath: credPath,
      masterKey: MASTER_KEY_V2,
    })
    const keyVersionV2 = storeV2Only.getActiveKeyVersion()!

    const diskJson = JSON.parse(readFileSync(credPath, 'utf8')) as {
      activeKeyVersion: string
      entries: Record<string, { keyVersion: string }>
    }
    expect(diskJson.activeKeyVersion).toBe(keyVersionV2)
    for (const [entryKey, entry] of Object.entries(diskJson.entries)) {
      expect(entry.keyVersion, entryKey).toBe(keyVersionV2)
    }

    for (let i = 0; i < 4; i += 1) {
      expect(storeV2Only.getLlmCredential(`actor-keep-${i}`, 'anthropic')?.apiKey).toBe(`sk-ant-keep-v1-secret-${i}`)
    }
    for (let i = 0; i < 3; i += 1) {
      expect(storeV2Only.getLlmCredential(`actor-new-a-${i}`, 'openai-compatible')?.apiKey).toBe(`sk-new-a-secret-${i}`)
      expect(storeV2Only.getLlmCredential(`actor-new-b-${i}`, 'anthropic')?.apiKey).toBe(`sk-new-b-secret-${i}`)
    }
    expect(storeV2Only.getVoiceCredential('actor-voice-a')?.apiKey).toBe('sk-voice-a-secret')
    expect(storeV2Only.getVoiceCredential('actor-voice-b')?.apiKey).toBe('sk-voice-b-secret')
    expect(storeV2Only.getLlmCredential('actor-del-0', 'gemini')).toBeUndefined()
    expect(storeV2Only.getLlmCredential('actor-del-1', 'gemini')).toBeUndefined()

    expect(readdirSync(dir).filter(name => name.endsWith('.lock') || name.includes('.tmp-'))).toEqual([])
  }, 30_000)

  it('keeps collaboration-canvas coherent across plugin-write-business-db revocation, cold boot, capability view, and read vs write guards', async () => {
    const dir = makeTempDir('clinmesh-w2-8-canvas-policy-coherence-')
    const dbPath = join(dir, 'his.sqlite')
    const assemblyPath = join(dir, 'runtime-assembly.json')
    writeFileSync(assemblyPath, `${JSON.stringify(createDefaultRuntimeAssemblyProfile({
      worldMode: 'sandbox',
      capabilityScope: 'full-hospital',
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'collaboration-canvas'],
      deploymentPolicy: {
        ...createDefaultDeploymentPolicy('sandbox'),
        pluginWriteBusinessDb: true,
      },
      now: () => new Date('2026-12-08T08:00:00.000Z'),
    }), null, 2)}\n`, 'utf8')

    const bootServer = () => createClinMeshServerRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w2-8-canvas',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w2-8-canvas',
      databasePath: dbPath,
      dataGovernance: {
        runtimeDataDir: dir,
        runtimeAssemblyPath: assemblyPath,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })

    const signInAdmin = async (app: Awaited<ReturnType<typeof bootServer>>['app']) => {
      const resp = await app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password: TEST_PASSWORD }),
      })
      expect(resp.status).toBe(200)
      return (resp.headers.get('set-cookie') ?? '').split(';')[0]!
    }

    // Boot 1: pluginWriteBusinessDb = true -> enabled cleanly, then revoke policy
    const boot1 = await bootServer()
    try {
      const adminCookie = await signInAdmin(boot1.app)
      const capBefore = capabilityMatrixResponseSchema.parse(
        await (await boot1.app.request('/api/assembly/v1/capabilities', { headers: { cookie: adminCookie } })).json(),
      )
      expect(capBefore.plugins.find(p => p.moduleId === 'collaboration-canvas')).toEqual({
        moduleId: 'collaboration-canvas',
        enabled: true,
      })

      // Revoke pluginWriteBusinessDb -> non-destructive (enabledModules stays intact), capabilities immediately reflect read-only degraded state
      const revokeResp = await boot1.app.request('/api/his/v1/admin/deployment-policy', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'w2-8-canvas-revoke-policy-1',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ pluginWriteBusinessDb: false }),
      })
      expect(revokeResp.status).toBe(200)

      const capAfterRevoke = capabilityMatrixResponseSchema.parse(
        await (await boot1.app.request('/api/assembly/v1/capabilities', { headers: { cookie: adminCookie } })).json(),
      )
      expect(capAfterRevoke.plugins.find(p => p.moduleId === 'collaboration-canvas')).toEqual({
        moduleId: 'collaboration-canvas',
        enabled: true,
        readOnlyDegraded: true,
        writeDisabledByPolicy: 'plugin-write-business-db',
      })
    } finally {
      await boot1.close()
    }

    // Boot 2 (cold boot from persisted runtime-assembly.json with collaboration-canvas enabled + pluginWriteBusinessDb: false)
    const boot2 = await bootServer()
    try {
      expect(boot2.bootedModules).toContain('collaboration-canvas')
      const adminCookie = await signInAdmin(boot2.app)

      const capColdBoot = capabilityMatrixResponseSchema.parse(
        await (await boot2.app.request('/api/assembly/v1/capabilities', { headers: { cookie: adminCookie } })).json(),
      )
      expect(capColdBoot.plugins.find(p => p.moduleId === 'collaboration-canvas')).toEqual({
        moduleId: 'collaboration-canvas',
        enabled: true,
        readOnlyDegraded: true,
        writeDisabledByPolicy: 'plugin-write-business-db',
      })

      const health = await boot2.moduleHost.healthCheck()
      expect(health.checks['collaboration-canvas']).toMatchObject({
        ok: true,
        details: {
          readOnlyDegraded: true,
          writeDisabledByPolicy: 'plugin-write-business-db',
        },
      })

      // Read endpoints remain available in degraded read-only mode
      const statusResp = await boot2.app.request('/api/open-artifact/status', {
        headers: { cookie: adminCookie },
      })
      expect(statusResp.status).toBe(200)

      const listResp = await boot2.app.request('/api/open-artifact/artifacts', {
        headers: { cookie: adminCookie },
      })
      expect(listResp.status).toBe(200)

      // Write endpoints fail closed with 403 DEPLOYMENT_POLICY_DISABLED (plugin-write-business-db)
      const patchArtifactResp = await boot2.app.request('/api/open-artifact/artifacts/art-readonly-1', {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({ title: 'Should Fail' }),
      })
      expect(patchArtifactResp.status).toBe(403)
      expect(await patchArtifactResp.json()).toMatchObject({
        error: {
          code: DEPLOYMENT_POLICY_ERROR_CODE,
          details: { policyKey: 'plugin-write-business-db' },
        },
      })

      const deleteArtifactResp = await boot2.app.request('/api/open-artifact/artifacts/art-readonly-1', {
        method: 'DELETE',
        headers: {
          cookie: adminCookie,
          origin: 'http://localhost',
        },
      })
      expect(deleteArtifactResp.status).toBe(403)
      expect(await deleteArtifactResp.json()).toMatchObject({
        error: {
          code: DEPLOYMENT_POLICY_ERROR_CODE,
          details: { policyKey: 'plugin-write-business-db' },
        },
      })

      const enableConfigResp = await boot2.app.request('/api/open-artifact/config', {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({ enabled: true }),
      })
      expect(enableConfigResp.status).toBe(403)
      expect(await enableConfigResp.json()).toMatchObject({
        error: {
          code: DEPLOYMENT_POLICY_ERROR_CODE,
          details: { policyKey: 'plugin-write-business-db' },
        },
      })
    } finally {
      await boot2.close()
    }
  }, 30_000)
})
