import type { LookupAddress, LookupAllOptions } from 'node:dns'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LLM_RUNTIME_HEADERS, testLlmProviderResponseSchema } from '@clinmesh/contracts/agent-sessions'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import { VOICE_RUNTIME_HEADERS, voiceSttServerMessageSchema } from '@clinmesh/contracts/voice'
import { afterEach, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import {
  DEPLOYMENT_POLICY_PORT,
  DeploymentPolicyError,
  ServerCredentialStore,
  createDefaultDeploymentPolicy,
  getPresetDefaultEnabledModuleIds,
} from '../src/kernel/index.ts'
import { readServerConfig } from '../src/config.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { startServer } from '../src/server.ts'
import { rememberCookiePractitionerRole, practitionerRoleHeader } from './fixtures/request-role.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const syntheticDnsLookup = vi.hoisted(() => vi.fn())
const registeredDnsLookup = vi.hoisted(() => vi.fn<(hostname: string) => LookupAddress[]>())

vi.mock('node:dns', async importOriginal => {
  const actual = await importOriginal<typeof import('node:dns')>()
  return {
    ...actual,
    lookup(
      hostname: string,
      options: LookupAllOptions,
      callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
    ) {
      if (hostname === 'synthetic-dns.example') {
        syntheticDnsLookup(hostname)
        queueMicrotask(() => callback(null, [{ address: '127.0.0.1', family: 4 }]))
        return
      }
      if (hostname === 'hospital-model.internal' || hostname === 'hospital-blocked-model.internal') {
        queueMicrotask(() => callback(null, registeredDnsLookup(hostname)))
        return
      }
      actual.lookup(hostname, options, callback)
    },
  }
})

const origin = 'http://localhost'
const adminEmail = 'admin@synthetic-w5-10.example'
const password = 'Synthetic-W5-10-Password!'
const masterKey = 'synthetic-w5-10-credential-master-key'
const serverBaseUrl = 'http://10.24.0.5:8000/v1'
const model = 'gpt-4.1-mini'
const directories: string[] = []
const runtimes: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function bootLive(endpointOptions: Partial<Parameters<typeof createClinMeshRuntime>[0]> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w5-10-'))
  directories.push(directory)
  const databasePath = join(directory, 'live.sqlite')
  await initializeLiveWorld({
    databasePath,
    adminEmail,
    adminDisplayName: '合成管理员',
    adminPassword: password,
    hospitalOrganizationId: 'org-w5-10',
    hospitalName: '合成医院',
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
  })
  const runtime = await createClinMeshRuntime({
    assembly: {
      preset: 'p-01',
      worldMode: 'live',
      capabilityScope: 'specialist-lite',
      enabledModules: [...getPresetDefaultEnabledModuleIds({ preset: 'p-01' }), 'agent-runtime', 'voice'],
    },
    ai: {
      apiKey: 'synthetic-server-key',
      baseUrl: serverBaseUrl,
      briefModel: model,
      investigationModel: model,
      maxResponseBytes: 64_000,
      timeoutMs: 5_000,
    },
    authBaseUrl: origin,
    authSecret: 'synthetic-w5-10-auth-secret-at-least-32-chars',
    cursorSecret: 'synthetic-w5-10-cursor-secret-at-least-32-chars',
    credentialMasterKey: masterKey,
    databasePath,
    dataGovernance: { runtimeDataDir: directory, syncOnBoot: false },
    deploymentPolicy: { ...createDefaultDeploymentPolicy('live'), byokModelKeys: true, cloudAndBrowserVoice: true },
    llmAllowPrivateHosts: ['10.24.0.0/16'],
    migrationMode: 'verify',
    onPremLlmEndpoints: [serverBaseUrl],
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    skipStartupExamVerification: true,
    trustedOrigins: [origin],
    ...endpointOptions,
  })
  runtimes.push(runtime)
  const signedIn = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ email: adminEmail, password }),
  })
  expect(signedIn.status).toBe(200)
  const cookie = signedIn.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  await rememberCookiePractitionerRole(runtime, cookie)
  const headers = { cookie, origin, 'content-type': 'application/json', ...practitionerRoleHeader(cookie) }
  return { runtime, directory, headers }
}

async function expectDeploymentRejection(response: Response) {
  expect(response.status, await response.clone().text()).toBe(403)
  expect(apiErrorSchema.parse(await response.json()).error.code).toBe('DEPLOYMENT_POLICY_DISABLED')
}

it('rejects live inference addresses supplied in requests or saved credentials even with BYOK enabled', async () => {
  const upstream = vi.fn(() => new Response(null, { status: 502 }))
  vi.stubGlobal('fetch', upstream)
  const { runtime, directory, headers } = await bootLive()
  const probe = { mode: 'live', provider: 'openai-compatible', modelId: model }

  await expectDeploymentRejection(await runtime.app.request('/api/agents/providers/test', {
    method: 'POST',
    headers: { ...headers, [LLM_RUNTIME_HEADERS.apiKey]: 'synthetic-byo-key' },
    body: JSON.stringify({ ...probe, baseUrl: serverBaseUrl }),
  }))
  await expectDeploymentRejection(await runtime.app.request('/api/agents/providers/test', {
    method: 'POST',
    headers: { ...headers, [LLM_RUNTIME_HEADERS.baseUrl]: serverBaseUrl },
    body: JSON.stringify(probe),
  }))
  await expectDeploymentRejection(await runtime.app.request('/api/agents/providers/test', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...probe, provider: 'anthropic' }),
  }))
  await expectDeploymentRejection(await runtime.app.request('/api/agents/side-question', {
    method: 'POST',
    headers: { ...headers, [LLM_RUNTIME_HEADERS.baseUrl]: serverBaseUrl },
    body: JSON.stringify({ question: '合成推理请求' }),
  }))
  await expectDeploymentRejection(await runtime.app.request('/api/settings/v1/credentials/llm', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ provider: probe.provider, apiKey: 'synthetic-byo-key', baseUrl: serverBaseUrl }),
  }))

  const actor = await runtime.identity!.resolveRequestActor(new Headers(headers), 'GET', '/api/settings/v1/credentials')
  const previousStore = new ServerCredentialStore({ worldMode: 'live', runtimeDataDir: directory, masterKey })
  previousStore.setLlmCredential(actor.actorId, {
    provider: 'openai-compatible', apiKey: 'synthetic-old-key', baseUrl: serverBaseUrl,
  })
  await expectDeploymentRejection(await runtime.app.request('/api/agents/providers/test', {
    method: 'POST',
    headers,
    body: JSON.stringify(probe),
  }))
  await expectDeploymentRejection(await runtime.app.request('/api/agents/side-question', {
    method: 'POST',
    headers,
    body: JSON.stringify({ question: '合成推理请求' }),
  }))
  expect(upstream).not.toHaveBeenCalled()
})

it('rejects both live consultation operations at the world gate before model selection', async () => {
  const upstream = vi.fn(() => new Response(null, { status: 502 }))
  vi.stubGlobal('fetch', upstream)
  const { runtime, headers } = await bootLive({
    consultationModel: model,
  })
  for (const [action, input] of [
    ['ask-consultation-question', { expectedConsultationVersion: 2, message: '合成问诊' }],
    ['retry-consultation-reply', { expectedConsultationVersion: 2 }],
  ] as const) {
    const response = await runtime.app.request(`/api/his/v1/encounters/synthetic-encounter/actions/${action}`, {
      method: 'POST',
      headers: { ...headers, [LLM_RUNTIME_HEADERS.baseUrl]: serverBaseUrl, 'idempotency-key': action },
      body: JSON.stringify({ expectedVersions: {}, input }),
    })
    expect(response.status, await response.clone().text()).toBe(403)
    expect(apiErrorSchema.parse(await response.json()).error.code).toBe('OPERATION_WORLD_NOT_ALLOWED')
  }
  expect(upstream).not.toHaveBeenCalled()
})

const configEnv = {
  CLINMESH_DATABASE_PATH: '/synthetic/w5-10.sqlite',
  CLINMESH_AUTH_SECRET: 'synthetic-w5-10-auth-secret-at-least-32-chars',
  CLINMESH_CURSOR_SECRET: 'synthetic-w5-10-cursor-secret-at-least-32-chars',
  CLINMESH_DEMO_PASSWORD: password,
}

it('makes all three categories of configured endpoints available to modules in live', async () => {
  const config = readServerConfig({
    ...configEnv,
    CLINMESH_ON_PREM_LLM_ENDPOINTS: serverBaseUrl,
    CLINMESH_ON_PREM_RECOGNITION_ENDPOINTS: 'regional=http://10.24.1.5/ocr,https://recognition.hospital.example',
    CLINMESH_ON_PREM_SPEECH_ENDPOINTS: 'regional=wss://[fd00::5]/speech,asr=ws://10.24.2.5/asr',
  })
  const { runtime } = await bootLive({
    deploymentPolicy: createDefaultDeploymentPolicy('live'),
    onPremLlmEndpoints: config.onPremLlmEndpoints,
    onPremRecognitionEndpoints: config.onPremRecognitionEndpoints,
    onPremSpeechEndpoints: config.onPremSpeechEndpoints,
  })
  const guard = runtime.resolvePort(DEPLOYMENT_POLICY_PORT)
  expect(guard.getRegisteredEndpoint('llm', 'llm-10-24-0-5-8000-1')).toBe(serverBaseUrl)
  expect(guard.getRegisteredEndpoint('recognition', 'regional')).toBe('http://10.24.1.5/ocr')
  expect(guard.getRegisteredEndpoint('speech', 'regional')).toBe('wss://[fd00::5]/speech')
  expect(guard.getRegisteredEndpoint('speech', 'asr')).toBe('ws://10.24.2.5/asr')
  expect(guard.getRegisteredEndpoint('recognition', 'asr')).toBeUndefined()
  expect(() => guard.assertRegisteredEndpoint('recognition', 'http://10.24.1.5/ocr/extract')).not.toThrow()
  expect(() => guard.assertRegisteredEndpoint('speech', 'wss://[fd00::5]/speech/stream')).not.toThrow()
  expect(() => guard.assertRegisteredEndpoint('speech', 'wss://[fd00::5]/speech-other')).toThrow(DeploymentPolicyError)
  expect(() => guard.assertRegisteredEndpoint('speech', 'wss://[fd00::5]:8443/speech')).toThrow(DeploymentPolicyError)
  expect(() => guard.assertRegisteredEndpoint('speech', 'http://10.24.1.5/ocr')).toThrow(DeploymentPolicyError)
  expect(() => guard.assertRegisteredEndpoint('speech', 'wss://user@[fd00::5]/speech')).toThrow(DeploymentPolicyError)
})

it.each([
  ['CLINMESH_ON_PREM_LLM_ENDPOINTS', 'http://[::]'],
  ['CLINMESH_ON_PREM_RECOGNITION_ENDPOINTS', 'ocr=http://synthetic:secret@10.24.1.5/ocr'],
  ['CLINMESH_ON_PREM_RECOGNITION_ENDPOINTS', 'ocr=ws://10.24.1.5/ocr'],
  ['CLINMESH_ON_PREM_RECOGNITION_ENDPOINTS', 'ocr=http://169.254.169.254'],
  ['CLINMESH_ON_PREM_SPEECH_ENDPOINTS', 'asr=wss://[fe80::1]'],
  ['CLINMESH_ON_PREM_SPEECH_ENDPOINTS', 'asr=wss://240.0.0.1'],
  ['CLINMESH_ON_PREM_SPEECH_ENDPOINTS', 'asr=ftp://10.24.2.5'],
])('fails startup configuration for %s entry %s', (variable, entry) => {
  const read = () => readServerConfig({ ...configEnv, [variable]: entry })
  expect(read).toThrow(new RegExp(variable + '.*' + (entry.includes('=') ? entry.split('=')[0] : '#1')))
  expect(read).not.toThrow(/synthetic:secret/)
})

it('rejects live voice endpoint selectors from HTTP requests and stored voice credentials', async () => {
  const voiceConnectUpstream = vi.fn(() => Promise.reject(new Error('Unexpected voice dispatch')))
  const { runtime, directory, headers } = await bootLive({
    voice: { bailianToken: 'synthetic-server-voice' },
    voiceConnectUpstream,
  })
  const voiceBody = JSON.stringify({ text: '合成语音' })

  await expectDeploymentRejection(await runtime.app.request('/api/voice/tts', {
    method: 'POST',
    headers: {
      ...headers,
      [VOICE_RUNTIME_HEADERS.apiKey]: 'synthetic-voice',
      [VOICE_RUNTIME_HEADERS.workspace]: 'synthetic-workspace',
    },
    body: voiceBody,
  }))
  await expectDeploymentRejection(await runtime.app.request('/api/settings/v1/credentials/voice', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ apiKey: 'synthetic-voice', workspace: 'synthetic-workspace' }),
  }))

  const actor = await runtime.identity!.resolveRequestActor(new Headers(headers), 'GET', '/api/settings/v1/credentials')
  const previousStore = new ServerCredentialStore({ worldMode: 'live', runtimeDataDir: directory, masterKey })
  previousStore.setVoiceCredential(actor.actorId, { apiKey: 'synthetic-old-voice', workspace: 'synthetic-workspace' })
  await expectDeploymentRejection(await runtime.app.request('/api/voice/tts', {
    method: 'POST',
    headers,
    body: voiceBody,
  }))
  await expectDeploymentRejection(await runtime.app.request('/api/voice/config', { headers }))
  expect(voiceConnectUpstream).not.toHaveBeenCalled()
})

it('rejects a live STT start workspace override after an authenticated WebSocket upgrade', async () => {
  const voiceConnectUpstream = vi.fn(() => Promise.reject(new Error('Unexpected voice dispatch')))
  const { runtime, headers } = await bootLive({
    voice: { bailianToken: 'synthetic-server-voice' },
    voiceConnectUpstream,
  })
  const server = startServer({
    app: runtime.app, identity: runtime.identity, voice: runtime.voice, hostname: '127.0.0.1', port: 0,
  })
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Expected a loopback listening socket')
  const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/voice/stt`, { headers })
  try {
    await once(client, 'open')
    const response = once(client, 'message', { signal: AbortSignal.timeout(2_000) })
    client.send(JSON.stringify({ type: 'start', mode: 'hold', sampleRate: 16_000, workspace: 'synthetic-workspace' }))
    const [data] = await response
    expect(voiceSttServerMessageSchema.parse(JSON.parse(String(data)))).toMatchObject({
      type: 'error', code: 'DEPLOYMENT_POLICY_DISABLED',
    })
    expect(voiceConnectUpstream).not.toHaveBeenCalled()
  } finally {
    const closed = once(client, 'close')
    client.terminate()
    await closed
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

async function bootSandbox(options: Partial<Parameters<typeof createClinMeshRuntime>[0]> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w5-10-'))
  directories.push(directory)
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: configEnv.CLINMESH_AUTH_SECRET,
    cursorSecret: configEnv.CLINMESH_CURSOR_SECRET,
    databasePath: join(directory, 'sandbox.sqlite'),
    dataGovernance: { runtimeDataDir: directory, syncOnBoot: false },
    demoPassword: password,
    llmAllowPrivateHosts: ['10.24.0.0/16', '127.0.0.1', '::1', 'synthetic-dns.example'],
    migrationMode: 'apply',
    onPremLlmEndpoints: [serverBaseUrl],
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    skipStartupExamVerification: true,
    trustedOrigins: [origin],
    ...options,
  })
  runtimes.push(runtime)
  const signedIn = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password }),
  })
  expect(signedIn.status).toBe(200)
  const cookie = signedIn.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  await rememberCookiePractitionerRole(runtime, cookie)
  return { runtime, directory, headers: { cookie, origin, 'content-type': 'application/json', ...practitionerRoleHeader(cookie) } }
}

it('rejects sandbox client private destinations even when the server trusts the host', async () => {
  const upstream = vi.fn(() => new Response(null, { status: 502 }))
  vi.stubGlobal('fetch', upstream)
  const { runtime, directory, headers } = await bootSandbox()
  const probe = { mode: 'live', provider: 'openai-compatible', modelId: model }

  for (const baseUrl of [
    serverBaseUrl,
    'https://127.0.0.1/v1',
    'https://2130706433/v1',
    'https://0177.0.0.1/v1',
    'https://[::1]/v1',
    'https://[fd00::5]/v1',
    'https://[::ffff:127.0.0.1]/v1',
    'https://169.254.169.254/v1',
  ]) {
    const result = await runtime.app.request('/api/agents/providers/test', {
      method: 'POST',
      headers: { ...headers, [LLM_RUNTIME_HEADERS.apiKey]: 'synthetic-byo-key' },
      body: JSON.stringify({ ...probe, baseUrl }),
    })
    expect(result.status, baseUrl).toBe(200)
    expect(testLlmProviderResponseSchema.parse(await result.json()), baseUrl).toMatchObject({
      ok: false, errorCode: 'LLM_SSRF_BLOCKED',
    })
  }
  const save = await runtime.app.request('/api/settings/v1/credentials/llm', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ provider: probe.provider, apiKey: 'synthetic-byo-key', baseUrl: serverBaseUrl }),
  })
  expect(save.status).toBe(400)
  expect(apiErrorSchema.parse(await save.json()).error.code).toBe('LLM_SSRF_BLOCKED')

  const actor = await runtime.identity!.resolveRequestActor(new Headers(headers), 'GET', '/api/settings/v1/credentials')
  const previousStore = new ServerCredentialStore({ worldMode: 'sandbox', runtimeDataDir: directory })
  previousStore.setLlmCredential(actor.actorId, {
    provider: 'openai-compatible', apiKey: 'synthetic-old-key', baseUrl: serverBaseUrl,
  })
  const result = await runtime.app.request('/api/agents/side-question', {
    method: 'POST',
    headers,
    body: JSON.stringify({ question: '合成推理请求' }),
  })
  expect(result.status).toBe(400)
  expect(apiErrorSchema.parse(await result.json()).error.code).toBe('LLM_SSRF_BLOCKED')
  expect(upstream).not.toHaveBeenCalled()
})

function syntheticModelReply() {
  const event = (delta: object, finishReason: string | null) => JSON.stringify({
    id: 'chatcmpl-w5-10',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })
  return new Response([
    `data: ${event({ role: 'assistant', content: 'OK' }, null)}\n\n`,
    `data: ${event({}, 'stop')}\n\n`,
    'data: [DONE]\n\n',
  ].join(''), { headers: { 'content-type': 'text/event-stream' } })
}

it('uses the registered live default without borrowing the private host allowlist', async () => {
  const upstream = vi.fn(syntheticModelReply)
  vi.stubGlobal('fetch', upstream)
  const { runtime, headers } = await bootLive({ llmAllowPrivateHosts: [] })
  const probe = { mode: 'live', provider: 'openai-compatible', modelId: model }
  const result = await runtime.app.request('/api/agents/providers/test', {
    method: 'POST',
    headers,
    body: JSON.stringify(probe),
  })
  expect(result.status).toBe(200)
  expect(testLlmProviderResponseSchema.parse(await result.json())).toMatchObject({ ok: true, replyPreview: 'OK' })
  expect(upstream).toHaveBeenCalledWith(new URL(`${serverBaseUrl}/chat/completions`), expect.any(Object))

  const keyOnly = await runtime.app.request('/api/agents/providers/test', {
    method: 'POST',
    headers: { ...headers, [LLM_RUNTIME_HEADERS.apiKey]: 'synthetic-client-key' },
    body: JSON.stringify(probe),
  })
  expect(keyOnly.status).toBe(200)
  expect(testLlmProviderResponseSchema.parse(await keyOnly.json())).toMatchObject({ ok: true, replyPreview: 'OK' })
  expect(upstream).toHaveBeenLastCalledWith(
    new URL(`${serverBaseUrl}/chat/completions`),
    expect.objectContaining({ headers: expect.any(Headers) }),
  )
})

it('allows registered private DNS answers through the real connection and rejects a forbidden answer', async () => {
  // Include the loopback fixture first so neither synthetic address requires an external connection.
  registeredDnsLookup.mockImplementation(hostname => [
    { address: '127.0.0.1', family: 4 },
    { address: hostname === 'hospital-model.internal' ? '10.24.0.5' : '169.254.169.254', family: 4 },
  ])
  const upstream = vi.fn()
  const server = createServer(async (request, response) => {
    upstream(request.headers.host, request.url)
    response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
    response.end(await syntheticModelReply().text())
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Expected a loopback listening socket')
    const { port } = address
    const allowedBaseUrl = `http://hospital-model.internal:${port}/v1`
    const blockedBaseUrl = `http://hospital-blocked-model.internal:${port}/v1`
    const { runtime, headers } = await bootLive({
      ai: {
        apiKey: 'synthetic-server-key', baseUrl: allowedBaseUrl, briefModel: model, investigationModel: model,
        maxResponseBytes: 64_000, timeoutMs: 5_000,
      },
      llmAllowPrivateHosts: [],
      onPremLlmEndpoints: [allowedBaseUrl, blockedBaseUrl],
    })
    const first = await runtime.app.request('/api/agents/providers/test', {
      method: 'POST', headers,
      body: JSON.stringify({ mode: 'live', provider: 'openai-compatible', modelId: model }),
    })
    expect(first.status).toBe(200)
    expect(testLlmProviderResponseSchema.parse(await first.json())).toMatchObject({ ok: true, replyPreview: 'OK' })
    expect(registeredDnsLookup).toHaveBeenCalledWith('hospital-model.internal')
    expect(upstream).toHaveBeenCalledExactlyOnceWith(`hospital-model.internal:${port}`, '/v1/chat/completions')

    const blocked = await bootLive({
      ai: {
        apiKey: 'synthetic-server-key', baseUrl: blockedBaseUrl, briefModel: model, investigationModel: model,
        maxResponseBytes: 64_000, timeoutMs: 5_000,
      },
      llmAllowPrivateHosts: [],
      onPremLlmEndpoints: [allowedBaseUrl, blockedBaseUrl],
    })
    const denied = await blocked.runtime.app.request('/api/agents/providers/test', {
      method: 'POST', headers: blocked.headers,
      body: JSON.stringify({ mode: 'live', provider: 'openai-compatible', modelId: model }),
    })
    expect(denied.status).toBe(200)
    expect(testLlmProviderResponseSchema.parse(await denied.json())).toMatchObject({
      ok: false, errorCode: 'LLM_SSRF_BLOCKED', message: expect.stringContaining('169.254.169.254'),
    })
    expect(registeredDnsLookup).toHaveBeenCalledWith('hospital-blocked-model.internal')
    expect(upstream).toHaveBeenCalledTimes(1)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

it('keeps a sandbox public BYOK endpoint usable and rejects a private DNS answer', async () => {
  const { runtime, headers } = await bootSandbox()
  const probeHeaders = { ...headers, [LLM_RUNTIME_HEADERS.apiKey]: 'synthetic-byo-key' }
  const probe = (baseUrl: string) => runtime.app.request('/api/agents/providers/test', {
    method: 'POST',
    headers: probeHeaders,
    body: JSON.stringify({ mode: 'live', provider: 'openai-compatible', modelId: model, baseUrl }),
  })
  const blocked = await probe('https://synthetic-dns.example:44443/v1')
  expect(blocked.status).toBe(200)
  expect(syntheticDnsLookup).toHaveBeenCalledWith('synthetic-dns.example')
  expect(testLlmProviderResponseSchema.parse(await blocked.json())).toMatchObject({ ok: false, errorCode: 'LLM_SSRF_BLOCKED' })

  const upstream = vi.fn(syntheticModelReply)
  vi.stubGlobal('fetch', upstream)
  const publicBaseUrl = 'https://synthetic-model.example/v1'
  const allowed = await probe(publicBaseUrl)
  expect(allowed.status).toBe(200)
  expect(testLlmProviderResponseSchema.parse(await allowed.json())).toMatchObject({ ok: true, replyPreview: 'OK' })
  expect(upstream).toHaveBeenCalledWith(new URL(`${publicBaseUrl}/chat/completions`), expect.any(Object))
})

it('rejects a sandbox client address matching the private server default even without a client key', async () => {
  const upstream = vi.fn(syntheticModelReply)
  vi.stubGlobal('fetch', upstream)
  const { runtime, headers } = await bootSandbox({
    ai: {
      apiKey: 'synthetic-server-key',
      baseUrl: serverBaseUrl,
      briefModel: model,
      investigationModel: model,
      maxResponseBytes: 64_000,
      timeoutMs: 5_000,
    },
  })
  const result = await runtime.app.request('/api/agents/side-question', {
    method: 'POST',
    headers: { ...headers, [LLM_RUNTIME_HEADERS.baseUrl]: serverBaseUrl },
    body: JSON.stringify({ question: '合成推理请求' }),
  })
  expect(result.status).toBe(400)
  expect(apiErrorSchema.parse(await result.json()).error.code).toBe('LLM_SSRF_BLOCKED')
  expect(upstream).not.toHaveBeenCalled()
})

it('uses the live server default through the server-only allowlist', async () => {
  const upstream = vi.fn(syntheticModelReply)
  vi.stubGlobal('fetch', upstream)
  const { runtime, headers } = await bootLive({ onPremLlmEndpoints: [] })
  const result = await runtime.app.request('/api/agents/providers/test', {
    method: 'POST',
    headers,
    body: JSON.stringify({ mode: 'live', provider: 'openai-compatible', modelId: model }),
  })
  expect(result.status).toBe(200)
  expect(testLlmProviderResponseSchema.parse(await result.json())).toMatchObject({ ok: true, replyPreview: 'OK' })
  expect(upstream).toHaveBeenCalledWith(new URL(`${serverBaseUrl}/chat/completions`), expect.any(Object))
})
