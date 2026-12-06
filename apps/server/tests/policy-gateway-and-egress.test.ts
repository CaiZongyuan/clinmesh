import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LLM_RUNTIME_HEADERS,
  llmProviderCatalogResponseSchema,
} from '@clinmesh/contracts/agent-sessions'
import type { ClinMeshAssetManifest } from '@clinmesh/contracts/data-foundation'
import {
  policyEvaluationResultSchema,
  workspacePolicyConfigSchema,
  workspacePolicyResponseSchema,
} from '@clinmesh/contracts/data-policy'
import { ClinMeshProviderRegistry } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import {
  AgentSessionError,
  assertAgentAssetEgressAllowed,
  classifyProviderEgressZone,
  evaluateAgentAssetEgress,
  resolveEndpointEgressZoneOverride,
} from '../src/modules/agent-runtime/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { persona, signIn, StubSyntheaProvider } from './fixtures/consultation.ts'

const origin = 'http://localhost'
const demoPassword = 'Synthetic-Demo-Password-2026!'
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
const tempDirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server => new Promise<void>(resolve => server.close(() => resolve())),
    ),
  )
  await Promise.all(runtimes.splice(0).map(r => r.close()))
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function startStubOpenAiServer(): Promise<{ baseUrl: string; getCallCount: () => number }> {
  let callCount = 0
  const server = createServer((req, res) => {
    callCount += 1
    req.resume()
    req.on('end', () => {
      const id = `chatcmpl-stub-${callCount}`
      const created = Math.floor(Date.now() / 1000)
      const chunk1 = JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: 'gpt-5-codex',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Stub cloud CLI advisory reply.' }, finish_reason: null }],
      })
      const chunk2 = JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: 'gpt-5-codex',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      })
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end(`data: ${chunk1}\n\ndata: ${chunk2}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push(server)
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    getCallCount: () => callCount,
  }
}

const stubProvider: JsonChatCompletionsProvider = {
  async completeJson() {
    return { content: JSON.stringify(persona), model: 'synthetic-persona' }
  },
}

async function createRuntime(extra?: {
  readonly localProviders?: Parameters<typeof createClinMeshRuntime>[0]['localProviders']
  readonly llmAllowPrivateHosts?: readonly string[]
}) {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-policy-gateway-'))
  tempDirs.push(dir)
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    chatCompletionsProvider: stubProvider,
    consultationModel: 'synthetic-consultation',
    patientPersonaModel: 'synthetic-persona',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath: join(dir, 'clinmesh.sqlite'),
    demoPassword,
    migrationMode: 'apply',
    mockTokensPerSecond: 100_000,
    outboxRetryDelayMs: 0,
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [origin],
    ...(extra?.localProviders === undefined ? {} : { localProviders: extra.localProviders }),
    ...(extra?.llmAllowPrivateHosts === undefined ? {} : { llmAllowPrivateHosts: extra.llmAllowPrivateHosts }),
  })
  runtimes.push(runtime)
  return { runtime, dir }
}

function makeControlledFixtureManifest(): ClinMeshAssetManifest {
  return {
    schemaVersion: 'clinmesh.asset.v1',
    id: 'fixture.controlled.cardiology-cohort',
    version: '1.0.0',
    category: 'research',
    packKind: 'dataset-package',
    title: 'Controlled De-identified Negative Test Fixture',
    classification: 'controlled-deidentified',
    origin: 'deidentified-real',
    nature: 'observed',
    source: {
      publisher: 'ClinMesh QA',
      sourceId: 'controlled-fixture-01',
    },
    license: {
      id: 'LicenseRef-ClinMesh-DUA-Controlled',
      redistribution: false,
    },
    deidentification: {
      attestedBy: 'ClinMesh Governance QA',
      attestedAt: '2026-12-06T00:00:00Z',
      method: 'Synthetic controlled-deidentified negative test fixture (zero real PHI)',
      noDirectIdentifiers: true,
    },
    storage: {
      format: 'parquet',
      uri: 'blob://sha256/' + 'c'.repeat(64),
    },
    createdAt: '2026-12-06T00:00:00Z',
  }
}

describe('Data Governance Policy HTTP API (/api/data/v1/policy)', () => {
  it('enforces admin RBAC, strict XOR / narrow evaluate schema, non-admin audit redaction, and mode-change auditing', async () => {
    const { runtime } = await createRuntime()
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', demoPassword, origin)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', demoPassword, origin)

    // Register a controlled-deidentified negative test asset in Data Catalog
    runtime.dataGovernance!.catalog.registerAsset(makeControlledFixtureManifest())

    // 1. Unauthenticated GET rejected (401)
    const unauthRes = await runtime.app.request('/api/data/v1/policy')
    expect(unauthRes.status).toBe(401)

    // 2. Authenticated non-admin receives ONLY { workspaceId, enforcementMode, updatedAt? } (no auditEvents / updatedBy)
    const getDoctor1 = await runtime.app.request('/api/data/v1/policy', {
      headers: { cookie: doctorCookie },
    })
    expect(getDoctor1.status).toBe(200)
    const doctorPolicy1 = workspacePolicyResponseSchema.parse(await getDoctor1.json())
    expect(doctorPolicy1.enforcementMode).toBe('advisory')
    expect(doctorPolicy1.auditEvents).toBeUndefined()
    expect(doctorPolicy1.updatedBy).toBeUndefined()

    // 3. Non-admin clinician CANNOT update policy mode OR call POST /evaluate (403)
    const doctorPutRes = await runtime.app.request('/api/data/v1/policy', {
      method: 'PUT',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ enforcementMode: 'strict' }),
    })
    expect(doctorPutRes.status).toBe(403)

    const doctorEvalRes = await runtime.app.request('/api/data/v1/policy/evaluate', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        assetId: 'fixture.controlled.cardiology-cohort',
        operation: 'llm-egress',
        targetEgressZone: 'cloud',
      }),
    })
    expect(doctorEvalRes.status).toBe(403)

    // 4. POST /evaluate rejects invalid XOR (both or neither) and client-supplied workspaceId / enforcementMode with 400
    const bothAssetRes = await runtime.app.request('/api/data/v1/policy/evaluate', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        assetId: 'fixture.controlled.cardiology-cohort',
        asset: { classification: 'synthetic', nature: 'simulated' },
        operation: 'llm-egress',
      }),
    })
    expect(bothAssetRes.status).toBe(400)

    const neitherAssetRes = await runtime.app.request('/api/data/v1/policy/evaluate', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        operation: 'llm-egress',
      }),
    })
    expect(neitherAssetRes.status).toBe(400)

    const forgedModeRes = await runtime.app.request('/api/data/v1/policy/evaluate', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        assetId: 'fixture.controlled.cardiology-cohort',
        operation: 'llm-egress',
        enforcementMode: 'advisory',
        targetEgressZone: 'cloud',
      }),
    })
    expect(forgedModeRes.status).toBe(400)

    const forgedWorkspaceRes = await runtime.app.request('/api/data/v1/policy/evaluate', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: 'other-workspace',
        assetId: 'fixture.controlled.cardiology-cohort',
        operation: 'llm-egress',
        targetEgressZone: 'cloud',
      }),
    })
    expect(forgedWorkspaceRes.status).toBe(400)

    // 5. Admin evaluates controlled asset cloud LLM egress in default advisory mode -> allowed + advisory + audit
    const evalAdvRes = await runtime.app.request('/api/data/v1/policy/evaluate', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        assetId: 'fixture.controlled.cardiology-cohort',
        operation: 'llm-egress',
        targetEgressZone: 'cloud',
        providerId: 'claude:local',
      }),
    })
    expect(evalAdvRes.status).toBe(200)
    const evalAdv = policyEvaluationResultSchema.parse(await evalAdvRes.json())
    expect(evalAdv.allowed).toBe(true)
    expect(evalAdv.decision).toBe('advisory')
    expect(evalAdv.reasonCode).toBe('POLICY_LLM_EGRESS_ADVISORY')
    expect(evalAdv.advisoryWarnings.length).toBeGreaterThan(0)
    expect(evalAdv.auditEventId).toBeDefined()

    // 6. Admin switches workspace enforcementMode to 'strict' -> records POLICY_MODE_UPDATED audit event
    const adminPutStrict = await runtime.app.request('/api/data/v1/policy', {
      method: 'PUT',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ enforcementMode: 'strict' }),
    })
    expect(adminPutStrict.status).toBe(200)
    const strictCfg = workspacePolicyConfigSchema.parse(await adminPutStrict.json())
    expect(strictCfg.enforcementMode).toBe('strict')
    expect(strictCfg.updatedBy).toBeTruthy()

    // 7. Same controlled asset cloud LLM egress in strict mode -> blocked
    const evalStrictRes = await runtime.app.request('/api/data/v1/policy/evaluate', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        assetId: 'fixture.controlled.cardiology-cohort',
        operation: 'llm-egress',
        targetEgressZone: 'cloud',
        providerId: 'claude:local',
      }),
    })
    expect(evalStrictRes.status).toBe(200)
    const evalStrict = policyEvaluationResultSchema.parse(await evalStrictRes.json())
    expect(evalStrict.enforcementMode).toBe('strict')
    expect(evalStrict.allowed).toBe(false)
    expect(evalStrict.decision).toBe('deny')
    expect(evalStrict.reasonCode).toBe('POLICY_LLM_EGRESS_BLOCKED')
    expect(evalStrict.auditEventId).toBeDefined()

    // 8. Inline descriptor evaluation for permanent Case Truth guard -> always blocked
    const evalTruthRes = await runtime.app.request('/api/data/v1/policy/evaluate', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        asset: {
          classification: 'synthetic',
          nature: 'simulated',
          containsCaseTruth: true,
        },
        operation: 'read',
      }),
    })
    expect(evalTruthRes.status).toBe(200)
    const evalTruth = policyEvaluationResultSchema.parse(await evalTruthRes.json())
    expect(evalTruth.allowed).toBe(false)
    expect(evalTruth.reasonCode).toBe('POLICY_CASE_TRUTH_FORBIDDEN')
    expect(evalTruth.permanentGuardTriggered).toBe(true)

    // 9. Admin downgrades strict -> advisory -> ALWAYS records POLICY_MODE_DOWNGRADED_TO_ADVISORY audit event
    const adminPutDowngrade = await runtime.app.request('/api/data/v1/policy', {
      method: 'PUT',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ enforcementMode: 'advisory' }),
    })
    expect(adminPutDowngrade.status).toBe(200)

    // 10. Non-admin GET still sees ONLY { workspaceId, enforcementMode, updatedAt } (zero workspace-wide auditEvents)
    const getDoctor2 = await runtime.app.request('/api/data/v1/policy?limit=20', {
      headers: { cookie: doctorCookie },
    })
    expect(getDoctor2.status).toBe(200)
    const doctorPolicy2 = workspacePolicyResponseSchema.parse(await getDoctor2.json())
    expect(doctorPolicy2.enforcementMode).toBe('advisory')
    expect(doctorPolicy2.auditEvents).toBeUndefined()
    expect(doctorPolicy2.updatedBy).toBeUndefined()

    // 11. Admin GET sees full audit trail including mode updates and downgrade
    const getAdmin = await runtime.app.request('/api/data/v1/policy?limit=20', {
      headers: { cookie: adminCookie },
    })
    expect(getAdmin.status).toBe(200)
    const adminPolicy = workspacePolicyResponseSchema.parse(await getAdmin.json())
    expect(adminPolicy.enforcementMode).toBe('advisory')
    expect(adminPolicy.auditEvents).toBeDefined()
    expect(adminPolicy.auditEvents!.map(e => e.reasonCode)).toEqual([
      'POLICY_MODE_DOWNGRADED_TO_ADVISORY',
      'POLICY_CASE_TRUTH_FORBIDDEN',
      'POLICY_LLM_EGRESS_BLOCKED',
      'POLICY_MODE_UPDATED',
      'POLICY_LLM_EGRESS_ADVISORY',
    ])
  })
})

describe('Provider Registry egressZone & Agent Asset Egress Policy', () => {
  it('classifies cloud APIs, ~/.claude, ~/.codex, ~/.pi/agent cloud vs loopback/LAN self-hosted & mock endpoints', () => {
    expect(classifyProviderEgressZone({ provider: 'mock', isMock: true })).toBe('self-hosted')
    expect(classifyProviderEgressZone({ provider: 'anthropic' })).toBe('cloud')
    expect(classifyProviderEgressZone({ provider: 'gemini' })).toBe('cloud')
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1' })).toBe('cloud')
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1' })).toBe('self-hosted')
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'http://localhost:8000/v1' })).toBe('self-hosted')
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'http://192.168.1.42:8000/v1' })).toBe('self-hosted')
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'http://10.0.2.15:11434/v1' })).toBe('self-hosted')
    // Cloud metadata IP is NEVER self-hosted
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'http://169.254.169.254/latest' })).toBe('cloud')
    expect(classifyProviderEgressZone({ source: 'claude', baseUrl: 'https://api.anthropic.com' })).toBe('cloud')
    expect(classifyProviderEgressZone({ source: 'codex', baseUrl: 'https://chatgpt.com/backend-api' })).toBe('cloud')
    // Security counterexample 1: ~/.claude & ~/.codex behind local forwarding proxy stay 'cloud' by default
    expect(classifyProviderEgressZone({ source: 'claude', baseUrl: 'http://127.0.0.1:4000' })).toBe('cloud')
    expect(classifyProviderEgressZone({ source: 'codex', baseUrl: 'http://127.0.0.1:4000/v1' })).toBe('cloud')
    expect(
      classifyProviderEgressZone({ source: 'claude', baseUrl: 'http://127.0.0.1:4000', override: 'self-hosted' }),
    ).toBe('self-hosted')
    // Security counterexample 2: provider='mock' without isMock=true MUST NOT bypass cloud classification
    expect(classifyProviderEgressZone({ provider: 'mock', baseUrl: 'https://api.openai.com/v1' })).toBe('cloud')
    expect(classifyProviderEgressZone({ provider: 'mock' })).toBe('cloud')
    // Security counterexample 3: blanket *.internal is NOT trusted as self-hosted
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'https://metadata.google.internal/v1' })).toBe('cloud')
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'https://gateway.internal/v1' })).toBe('cloud')
    // Security counterexample 4: WHATWG IPv4-mapped IPv6 hex forms handled cleanly
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'http://[::ffff:7f00:1]:11434/v1' })).toBe('self-hosted')
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'http://[::ffff:0a00:0001]:8000/v1' })).toBe('self-hosted')
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'http://[::ffff:a9fe:a9fe]/latest' })).toBe('cloud')
    expect(classifyProviderEgressZone({ provider: 'openai-compatible', baseUrl: 'http://[::ffff:0808:0808]/v1' })).toBe('cloud')
    // Security counterexample 5: endpoint-scoped overrides never let blanket provider names override public cloud URLs
    const overrides = {
      'openai-compatible': 'self-hosted' as const,
      'openai-compatible@https://vllm.hospital.example': 'self-hosted' as const,
    }
    expect(resolveEndpointEgressZoneOverride(overrides, 'openai-compatible', 'https://api.openai.com/v1')).toBeUndefined()
    expect(resolveEndpointEgressZoneOverride(overrides, 'openai-compatible', 'https://vllm.hospital.example/v1')).toBe('self-hosted')
    // Explicit override always takes precedence
    expect(
      classifyProviderEgressZone({
        provider: 'openai-compatible',
        baseUrl: 'https://vllm.hospital.example.com/v1',
        override: 'self-hosted',
      }),
    ).toBe('self-hosted')
  })

  it('scopes registry egressZoneOverrides per exact normalized endpoint so blanket provider overrides cannot downgrade BYOK cloud URLs', async () => {
    const registry = new ClinMeshProviderRegistry({
      egressZoneOverrides: {
        'openai-compatible': 'self-hosted',
        'openai-compatible@https://vllm.hospital.example': 'self-hosted',
      },
    })
    const publicCloudTurn = registry.resolveTurnConfig('assistant', {
      [LLM_RUNTIME_HEADERS.mode]: 'byok',
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.baseUrl]: 'https://api.openai.com/v1',
      [LLM_RUNTIME_HEADERS.apiKey]: 'sk-test-cloud-1234',
      [LLM_RUNTIME_HEADERS.modelId]: 'gpt-4.1-mini',
    })!
    const hospitalVllmTurn = registry.resolveTurnConfig('assistant', {
      [LLM_RUNTIME_HEADERS.mode]: 'byok',
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.baseUrl]: 'https://vllm.hospital.example/v1',
      [LLM_RUNTIME_HEADERS.apiKey]: 'sk-test-vllm-1234',
      [LLM_RUNTIME_HEADERS.modelId]: 'qwen3-32b',
    })!
    expect(publicCloudTurn.egressZone).toBe('cloud')
    expect(hospitalVllmTurn.egressZone).toBe('self-hosted')
    await registry.close()
  })

  it('attaches egressZone to discovered ~/.claude, ~/.codex, ~/.pi/agent providers and enforces advisory vs strict egress on controlled assets', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'clinmesh-cli-egress-home-'))
    tempDirs.push(fakeHome)

    // Create ~/.claude pointing to Anthropic cloud
    mkdirSync(join(fakeHome, '.claude'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'claude-sonnet-4-6',
        env: { ANTHROPIC_API_KEY: 'sk-ant-test-key-0000' },
      }),
      'utf8',
    )

    // Create ~/.codex pointing to OpenAI cloud
    mkdirSync(join(fakeHome, '.codex'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.codex', 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'sk-openai-test-key-0000' }),
      'utf8',
    )

    // Create ~/.pi/agent with both a cloud provider and a local Ollama provider
    mkdirSync(join(fakeHome, '.pi', 'agent'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.pi', 'agent', 'models.json'),
      JSON.stringify({
        providers: {
          'cloud-proxy': {
            api: 'openai-completions',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'sk-pi-cloud-0000',
            models: [{ id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini' }],
          },
          'local-ollama': {
            api: 'openai-completions',
            baseUrl: 'http://127.0.0.1:11434/v1',
            apiKey: 'ollama-local-token',
            models: [{ id: 'qwen3:32b', name: 'Qwen3 32B Local' }],
          },
        },
      }),
      'utf8',
    )

    const registry = new ClinMeshProviderRegistry({
      localProviders: {
        enabled: true,
        homeDir: fakeHome,
        env: {},
      },
    })

    const catalogResponse = llmProviderCatalogResponseSchema.parse(registry.getCatalog({ force: true }))
    const byId = new Map(catalogResponse.localProviders.map(p => [p.id, p]))
    expect(byId.get('claude:local')?.egressZone).toBe('cloud')
    expect(byId.get('codex:openai')?.egressZone).toBe('cloud')
    expect(byId.get('pi:cloud-proxy')?.egressZone).toBe('cloud')
    expect(byId.get('pi:local-ollama')?.egressZone).toBe('self-hosted')

    const claudeTurn = registry.resolveTurnConfig('assistant', {
      [LLM_RUNTIME_HEADERS.mode]: 'local',
      [LLM_RUNTIME_HEADERS.localProvider]: 'claude:local',
    })!
    const codexTurn = registry.resolveTurnConfig('assistant', {
      [LLM_RUNTIME_HEADERS.mode]: 'local',
      [LLM_RUNTIME_HEADERS.localProvider]: 'codex:openai',
    })!
    const ollamaTurn = registry.resolveTurnConfig('assistant', {
      [LLM_RUNTIME_HEADERS.mode]: 'local',
      [LLM_RUNTIME_HEADERS.localProvider]: 'pi:local-ollama',
    })!
    const mockTurn = registry.resolveTurnConfig('assistant', {
      [LLM_RUNTIME_HEADERS.mode]: 'mock',
    })!

    expect(claudeTurn.egressZone).toBe('cloud')
    expect(codexTurn.egressZone).toBe('cloud')
    expect(ollamaTurn.egressZone).toBe('self-hosted')
    expect(mockTurn.egressZone).toBe('self-hosted')

    // End-to-end check against real DataGovernanceService (advisory default vs strict)
    const { runtime } = await createRuntime()
    const dataGov = runtime.dataGovernance!
    const controlledAsset = makeControlledFixtureManifest()
    dataGov.catalog.registerAsset(controlledAsset)

    // 1. Default advisory mode: ~/.claude allowed with advisory warning + audit record
    const advClaude = evaluateAgentAssetEgress({
      workspaceId: 'workspace-demo',
      actorId: 'doctor-1',
      provider: claudeTurn,
      asset: { assetId: controlledAsset.id, assetVersion: controlledAsset.version },
      policyGateway: dataGov,
    })
    expect(advClaude.allowed).toBe(true)
    expect(advClaude.decision).toBe('advisory')
    expect(advClaude.reasonCode).toBe('POLICY_LLM_EGRESS_ADVISORY')
    expect(advClaude.auditEventId).toBeDefined()

    // 2. Switch workspace to strict mode -> ~/.claude and ~/.codex BLOCKED; local Ollama & mock ALLOWED
    dataGov.updateWorkspacePolicy('workspace-demo', 'strict', 'admin-1')

    expect(() =>
      assertAgentAssetEgressAllowed({
        workspaceId: 'workspace-demo',
        actorId: 'doctor-1',
        provider: claudeTurn,
        asset: { assetId: controlledAsset.id, assetVersion: controlledAsset.version },
        policyGateway: dataGov,
      }),
    ).toThrow(AgentSessionError)

    const strictCodex = evaluateAgentAssetEgress({
      workspaceId: 'workspace-demo',
      actorId: 'doctor-1',
      provider: codexTurn,
      asset: { assetId: controlledAsset.id, assetVersion: controlledAsset.version },
      policyGateway: dataGov,
    })
    expect(strictCodex.allowed).toBe(false)
    expect(strictCodex.decision).toBe('deny')
    expect(strictCodex.reasonCode).toBe('POLICY_LLM_EGRESS_BLOCKED')

    const strictOllama = evaluateAgentAssetEgress({
      workspaceId: 'workspace-demo',
      actorId: 'doctor-1',
      provider: ollamaTurn,
      asset: { assetId: controlledAsset.id, assetVersion: controlledAsset.version },
      policyGateway: dataGov,
    })
    expect(strictOllama.allowed).toBe(true)
    expect(strictOllama.decision).toBe('allow')

    const strictMock = evaluateAgentAssetEgress({
      workspaceId: 'workspace-demo',
      actorId: 'doctor-1',
      provider: mockTurn,
      asset: { assetId: controlledAsset.id, assetVersion: controlledAsset.version },
      policyGateway: dataGov,
    })
    expect(strictMock.allowed).toBe(true)
    expect(strictMock.decision).toBe('allow')

    await registry.close()
  })

  it('wires Data Policy Gateway directly into real AgentSessionService turns (blocks strict cloud/CLI, allows & audits advisory)', async () => {
    const stubOpenAi = await startStubOpenAiServer()
    const fakeHome = mkdtempSync(join(tmpdir(), 'clinmesh-agent-egress-home-'))
    tempDirs.push(fakeHome)

    // Configure ~/.codex pointing at local forwarding stub — still classifies as 'cloud' by default!
    mkdirSync(join(fakeHome, '.codex'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.codex', 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'sk-codex-proxy-test-0000' }),
      'utf8',
    )
    writeFileSync(
      join(fakeHome, '.codex', 'config.toml'),
      `model = "gpt-5-codex"\n[model_providers.openai]\nbase_url = "${stubOpenAi.baseUrl}"\nwire_api = "chat"\n`,
      'utf8',
    )

    const { runtime } = await createRuntime({
      localProviders: { enabled: true, homeDir: fakeHome, env: {} },
      llmAllowPrivateHosts: ['127.0.0.1'],
    })

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', demoPassword, origin)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', demoPassword, origin)
    const controlledAsset = makeControlledFixtureManifest()
    runtime.dataGovernance!.catalog.registerAsset(controlledAsset)

    // Create real clinician assistant session
    const createSessionRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '受控数据外发策略测试会话' }),
    })
    expect(createSessionRes.status).toBe(201)
    const createdSession = (await createSessionRes.json()) as { session: { sessionId: string } }
    const sessionId = createdSession.session.sessionId

    // 1. Default 'advisory' mode: side-question on ~/.codex (cloud) with controlled referencedAssetIds -> ALLOWED + audited!
    const advSideChatRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/side-question`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'local',
        [LLM_RUNTIME_HEADERS.localProvider]: 'codex:openai',
      },
      body: JSON.stringify({
        question: '请概述该受控队列的基线结构',
        referencedAssetIds: [controlledAsset.id],
      }),
    })
    expect(advSideChatRes.status).toBe(200)
    expect(stubOpenAi.getCallCount()).toBe(1)

    // Verify advisory audit event was persisted in Data Catalog
    const auditAfterAdvisory = runtime.dataGovernance!.getWorkspacePolicy('workspace-demo', {
      includeAuditEvents: true,
      auditLimit: 10,
    })
    expect(auditAfterAdvisory.auditEvents?.[0]).toMatchObject({
      assetId: controlledAsset.id,
      operation: 'llm-egress',
      decision: 'advisory',
      reasonCode: 'POLICY_LLM_EGRESS_ADVISORY',
      targetEgressZone: 'cloud',
      providerId: 'codex:openai',
    })

    // 2. Switch workspace policy to 'strict' via real HTTP API
    const putStrictRes = await runtime.app.request('/api/data/v1/policy', {
      method: 'PUT',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ enforcementMode: 'strict' }),
    })
    expect(putStrictRes.status).toBe(200)

    // 3. In 'strict' mode, sending a clinician turn with controlled referencedAssetIds on ~/.codex (cloud) -> HTTP 403 BEFORE LLM call!
    const callsBeforeStrict = stubOpenAi.getCallCount()
    const strictMsgRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'local',
        [LLM_RUNTIME_HEADERS.localProvider]: 'codex:openai',
      },
      body: JSON.stringify({
        content: '请对受控队列进行云端推理',
        referencedAssetIds: [controlledAsset.id],
      }),
    })
    expect(strictMsgRes.status).toBe(403)
    const strictErr = (await strictMsgRes.json()) as { error?: { code?: string } }
    expect(strictErr.error?.code).toBe('POLICY_LLM_EGRESS_BLOCKED')
    // Must have been blocked BEFORE dispatching to the upstream provider
    expect(stubOpenAi.getCallCount()).toBe(callsBeforeStrict)

    // Verify deny audit event was persisted in Data Catalog
    const auditAfterStrict = runtime.dataGovernance!.getWorkspacePolicy('workspace-demo', {
      includeAuditEvents: true,
      auditLimit: 10,
    })
    expect(auditAfterStrict.auditEvents?.[0]).toMatchObject({
      assetId: controlledAsset.id,
      operation: 'llm-egress',
      decision: 'deny',
      reasonCode: 'POLICY_LLM_EGRESS_BLOCKED',
      targetEgressZone: 'cloud',
      providerId: 'codex:openai',
    })

    // 4. In 'strict' mode, self-hosted mock provider is ALLOWED for the same controlled asset
    const mockMsgRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({
        content: '请使用本地自托管模式总结队列字段',
        referencedAssetIds: [controlledAsset.id],
      }),
    })
    expect(mockMsgRes.status).toBe(202)
  })
})
