import type { LookupAddress, LookupAllOptions } from 'node:dns'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import { isVoiceSegmentCitable, voiceConfigResponseSchema, type VoiceSegment } from '@clinmesh/contracts/voice'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initializeLiveWorld } from '../src/live-init.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { startServer } from '../src/server.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'
import { rememberCookiePractitionerRole, practitionerRoleHeader } from './fixtures/request-role.ts'
import { createDefaultDeploymentPolicy, getPresetDefaultEnabledModuleIds, ServerCredentialStore } from '../src/kernel/index.ts'
import { voiceSttServerMessageSchema } from '@clinmesh/contracts/voice'
import { readServerConfig } from '../src/config.ts'
import { DeploymentPolicyService } from '../src/kernel/deployment-policy.ts'
import { VoiceService } from '../src/modules/voice/index.ts'

const speechDns = vi.hoisted(() => ({ addresses: [] as LookupAddress[] }))
vi.mock('node:dns', async importOriginal => {
  const actual = await importOriginal<typeof import('node:dns')>()
  return { ...actual, lookup(hostname: string, options: LookupAllOptions, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) {
    if (hostname === 'synthetic-speech-dns.example') { queueMicrotask(() => callback(null, speechDns.addresses)); return }
    actual.lookup(hostname, options, callback)
  } }
})

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const env = {
  CLINMESH_DATABASE_PATH: '/synthetic/voice-831.sqlite',
  CLINMESH_AUTH_SECRET: 'synthetic-831-auth-secret-at-least-32-characters',
  CLINMESH_CURSOR_SECRET: 'synthetic-831-cursor-secret-at-least-32-characters',
  CLINMESH_DEMO_PASSWORD: 'Synthetic-831-Password!',
}

async function cosyServer() {
  const behavior = { status: 200, contentType: 'application/octet-stream', pcm: Buffer.from([0, 0, 1, 0, 255, 127, 0, 128]), redirect: '', hang: false }
  const requests: Array<{ url: string; body: string; authorization: string | undefined }> = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += String(chunk)
    requests.push({ url: req.url ?? '', body, authorization: req.headers.authorization })
    if (behavior.hang) return
    res.writeHead(behavior.status, { 'Content-Type': behavior.contentType, ...(behavior.redirect ? { Location: behavior.redirect } : {}) })
    res.end(behavior.pcm)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  return { behavior, requests, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/inference_sft` }
}

async function funasrServer() {
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0, handleProtocols: () => false })
  await once(upstream, 'listening')
  const controls: Array<Record<string, unknown>> = []
  const audio: Buffer[] = []
  const requestedProtocols: Array<string | undefined> = []
  let peer: WebSocket | undefined
  upstream.on('connection', (socket, request) => {
    requestedProtocols.push(request.headers['sec-websocket-protocol'])
    peer = socket
    socket.on('message', (data, binary) => {
      if (binary) audio.push(Buffer.from(data as Buffer))
      else controls.push(JSON.parse(String(data)) as Record<string, unknown>)
    })
  })
  cleanup.push(() => new Promise<void>(resolve => { for (const client of upstream.clients) client.terminate(); upstream.close(() => resolve()) }))
  return { controls, audio, requestedProtocols, url: `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    send: (event: unknown) => peer!.send(JSON.stringify(event)),
    disconnect: () => peer!.terminate(), sendRaw: (value: string | Buffer) => peer!.send(value),
    connections: () => upstream.clients.size,
  }
}

function recorder() {
  const finals: Array<{ text: string; segments: VoiceSegment[] }> = []
  const interims: Array<{ text: string; segments: VoiceSegment[] }> = []
  const errors: string[] = []
  return { finals, interims, errors, callbacks: {
    onReady: vi.fn(), onEmpty: vi.fn(),
    onFinal: (text: string, segments: VoiceSegment[]) => { finals.push({ text, segments }) },
    onInterim: (text: string, segments: VoiceSegment[]) => { interims.push({ text, segments }) },
    onError: (code: string) => { errors.push(code) },
  } }
}

describe('W4-19b actual on-prem voice protocols', () => {
  it('connects to the C++ Runtime without a negotiated subprotocol and sends binary PCM', async () => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode: 'hold', callbacks: events.callbacks })
    const pcm = new Uint8Array([0, 0, 1, 0])
    session.feedAudio(pcm)
    await vi.waitFor(() => expect(upstream.audio).toHaveLength(1))
    expect(upstream.requestedProtocols).toEqual([undefined])
    expect(upstream.controls[0]).toMatchObject({ mode: '2pass', wav_format: 'pcm', audio_fs: 16_000, is_speaking: true })
    expect(upstream.audio).toEqual([Buffer.from(pcm)])
    expect(events.callbacks.onReady).toHaveBeenCalledOnce()
    expect(events.errors).toEqual([])
    session.cancel()
    await vi.waitFor(() => expect(upstream.connections()).toBe(0))
  })
  it('enables actual staff HTTP/WS on live with cloud/browser closed and no Bailian credentials', async () => {
    const asr = await funasrServer()
    const tts = await cosyServer()
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-831-live-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const databasePath = join(directory, 'live.sqlite')
    const password = 'Synthetic-831-Password!'
    await initializeLiveWorld({ databasePath, adminEmail: 'admin@synthetic-831.example', adminDisplayName: '合成语音管理员', adminPassword: password,
      hospitalOrganizationId: 'org-831', hospitalName: '合成医院', passwordHasher: FAST_TEST_PASSWORD_HASHER })
    const runtime = await createClinMeshRuntime({
      assembly: { preset: 'p-01', worldMode: 'live', capabilityScope: 'specialist-lite', enabledModules: [...getPresetDefaultEnabledModuleIds({ preset: 'p-01' }), 'voice'] },
      databasePath, authBaseUrl: 'http://localhost', authSecret: env.CLINMESH_AUTH_SECRET, cursorSecret: env.CLINMESH_CURSOR_SECRET,
      dataGovernance: { runtimeDataDir: directory, syncOnBoot: false }, passwordHasher: FAST_TEST_PASSWORD_HASHER,
      credentialMasterKey: 'synthetic-831-credential-master-key',
      trustedOrigins: ['http://localhost'], deploymentPolicy: createDefaultDeploymentPolicy('live'), migrationMode: 'verify', skipStartupExamVerification: true,
      onPremSpeechEndpoints: [`asr=${asr.url}`, `tts=${tts.url}`],
      voice: { sttProvider: 'funasr', sttEndpointId: 'asr', ttsProvider: 'cosyvoice', ttsEndpointId: 'tts' },
    })
    cleanup.push(() => runtime.close())
    const login = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@synthetic-831.example', password }) })
    expect(login.status).toBe(200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!
    await rememberCookiePractitionerRole(runtime, cookie)
    const headers = { Cookie: cookie, Origin: 'http://localhost', 'Content-Type': 'application/json', ...practitionerRoleHeader(cookie) }
    const config = await runtime.app.request('/api/voice/config', { headers })
    expect(config.status).toBe(200)
    expect(voiceConfigResponseSchema.parse(await config.json())).toMatchObject({ sttAvailable: true, ttsAvailable: true, browserFallbackAllowed: false, policyDisabled: false })
    const response = await runtime.app.request('/api/voice/tts', { method: 'POST', headers, body: JSON.stringify({ text: '院内合成' }) })
    expect(response.status, await response.clone().text()).toBe(200)
    expect(Buffer.from(await response.arrayBuffer()).toString('ascii', 0, 4)).toBe('RIFF')
    const server = startServer({ app: runtime.app, hostname: '127.0.0.1', port: 0, identity: runtime.identity, voice: runtime.voice })
    await once(server, 'listening')
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const deniedHeaders = { ...headers, 'x-clinmesh-voice-workspace': 'http://127.0.0.1/private' }
    const rejectedUpgrade = await new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
      const denied = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/voice/stt`, { headers: deniedHeaders })
      denied.on('error', reject)
      denied.once('open', () => { resolve({ status: 101, body: null }); denied.terminate() })
      denied.once('unexpected-response', (_request, response) => {
        void (async () => {
          let body = ''
          for await (const chunk of response) body += String(chunk)
          resolve({ status: response.statusCode, body: JSON.parse(body) })
          denied.terminate()
        })().catch(reject)
      })
    })
    expect(rejectedUpgrade.status).toBe(403)
    expect(apiErrorSchema.parse(rejectedUpgrade.body)).toMatchObject({ error: { code: 'DEPLOYMENT_POLICY_DISABLED' } })
    expect(asr.connections()).toBe(0)
    expect(asr.controls).toEqual([])
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/voice/stt`, { headers })
    const messages: unknown[] = []
    socket.on('message', data => messages.push(voiceSttServerMessageSchema.parse(JSON.parse(String(data)))))
    await once(socket, 'open')
    cleanup.push(async () => { socket.terminate(); await once(socket, 'close') })
    socket.send(JSON.stringify({ type: 'start', mode: 'hold' }))
    await vi.waitFor(() => expect(messages).toContainEqual({ type: 'ready', provider: 'server', mode: 'hold', sampleRate: 16_000 }))
    await vi.waitFor(() => expect(asr.controls).toHaveLength(1))
    const wav_name = asr.controls[0]!.wav_name
    socket.send(new Uint8Array(16_000))
    asr.send({ mode: '2pass-online', wav_name, text: '人工口述', is_final: false })
    await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ type: 'interim', text: '人工口述' })))
    socket.send(JSON.stringify({ type: 'commit' }))
    await vi.waitFor(() => expect(asr.controls).toHaveLength(2))
    asr.send({ mode: '2pass-offline', wav_name, text: '人工口述。', is_final: true, timestamp: '[[0,500]]' })
    await vi.waitFor(() => expect(messages).toContainEqual({ type: 'final', text: '人工口述。', segments: [{ id: 'segment-1', text: '人工口述。', finalized: true, timing: { status: 'known', startMs: 0, endMs: 500 } }] }))
    expect(tts.requests).toHaveLength(1)
    for (const [path, method] of [['/api/voice/config', 'GET'], ['/api/voice/tts', 'POST']] as const) {
      const rejected = await runtime.app.request(path, { method, headers: deniedHeaders, ...(method === 'POST' ? { body: JSON.stringify({ text: '拒绝客户端地址' }) } : {}) })
      expect(rejected.status).toBe(403)
      expect(apiErrorSchema.parse(await rejected.json())).toMatchObject({ error: { code: 'DEPLOYMENT_POLICY_DISABLED' } })
    }
    socket.send(JSON.stringify({ type: 'start', mode: 'hold', workspace: 'untrusted-workspace' }))
    await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ type: 'error', code: 'DEPLOYMENT_POLICY_DISABLED' })))
    expect(asr.controls).toHaveLength(2)
    const actor = await runtime.identity!.resolveRequestActor(new Headers(headers), 'GET', '/api/voice/config')
    const oldStore = new ServerCredentialStore({ worldMode: 'live', runtimeDataDir: directory, masterKey: 'synthetic-831-credential-master-key' })
    oldStore.setVoiceCredential(actor.actorId, { apiKey: 'synthetic-old-key', workspace: 'untrusted-workspace' })
    const storedRejected = await runtime.app.request('/api/voice/config', { headers })
    expect(storedRejected.status).toBe(403)
    expect(apiErrorSchema.parse(await storedRejected.json())).toMatchObject({ error: { code: 'DEPLOYMENT_POLICY_DISABLED' } })
    expect(tts.requests).toHaveLength(1)
  })

  it.each(['continuous', 'hold'] as const)('accepts the v1.4.29 modeless empty stop packet and preserves the tail in %s mode', async mode => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode, callbacks: events.callbacks })
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(1))
    const wav_name = upstream.controls[0]!.wav_name
    upstream.send({ mode: '2pass-online', wav_name, index: 0, text: '已定稿', is_final: false })
    upstream.send({ mode: '2pass-offline', wav_name, index: 0, text: '已定稿。', is_final: false })
    upstream.send({ mode: '2pass-online', wav_name, index: 1, text: '保留尾句', is_final: false })
    await vi.waitFor(() => expect(events.interims.at(-1)?.text).toContain('保留尾句'))
    session.stop()
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(2))
    upstream.send({ wav_name, text: '', is_final: true, timestamp: 1_700_000_000_000 })
    await vi.waitFor(() => expect(upstream.connections()).toBe(0), { timeout: 500 })
    expect(events.errors).toEqual([])
    expect(events.finals.flatMap(event => event.segments)).toEqual([
      { id: 'segment-1', text: '已定稿。', finalized: true, timing: { status: 'unknown' } },
      { id: 'segment-2', text: '保留尾句', finalized: false, timing: { status: 'unknown' } },
    ])
    expect(events.finals).toHaveLength(mode === 'hold' ? 1 : 2)
  })

  it.each([
    { stopping: false, text: '', is_final: true },
    { stopping: true, text: '', is_final: false },
    { stopping: true, text: 'missing mode', is_final: true },
  ])('rejects a modeless packet outside the empty stop shape: %j', async ({ stopping, text, is_final }) => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode: 'continuous', callbacks: events.callbacks })
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(1))
    if (stopping) session.stop()
    upstream.send({ wav_name: upstream.controls[0]!.wav_name, text, is_final })
    await vi.waitFor(() => expect(events.errors).toEqual(['VOICE_UPSTREAM_FAILED']))
    await vi.waitFor(() => expect(upstream.connections()).toBe(0))
  })

  it.each(['continuous', 'hold'] as const)('distinguishes repeated indexed sentences from retransmission in %s mode', async mode => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode, callbacks: events.callbacks })
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(1))
    const wav_name = upstream.controls[0]!.wav_name
    const first = { mode: '2pass-offline', wav_name, index: 0, text: '没有。', is_final: false }
    upstream.send(first)
    upstream.send(first)
    upstream.send({ mode: '2pass-online', wav_name, index: 1, text: '没', is_final: false })
    upstream.send(first)
    upstream.send({ mode: '2pass-online', wav_name, index: 1, text: '有', is_final: false })
    await vi.waitFor(() => expect(events.interims.at(-1)?.segments.at(-1)?.text).toBe('没有'))
    const pendingId = events.interims.at(-1)!.segments.at(-1)!.id
    upstream.send({ ...first, index: 1 })
    upstream.send({ ...first, index: 1 })
    upstream.send({ ...first, index: 2 })
    upstream.send({ ...first, index: 2 })
    session.stop()
    upstream.send({ mode: '2pass-offline', wav_name, text: '', is_final: true })
    await vi.waitFor(() => expect(upstream.connections()).toBe(0))
    const segments = events.finals.flatMap(event => event.segments)
    expect(segments).toEqual([
      { id: 'segment-1', text: '没有。', finalized: true, timing: { status: 'unknown' } },
      { id: pendingId, text: '没有。', finalized: true, timing: { status: 'unknown' } },
      { id: 'segment-3', text: '没有。', finalized: true, timing: { status: 'unknown' } },
    ])
    expect(new Set(segments.map(segment => segment.id)).size).toBe(3)
    expect(events.finals).toHaveLength(mode === 'hold' ? 1 : 3)
    expect(events.errors).toEqual([])
  })

  it('waits for offline correction after a terminal online packet while stopping', async () => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode: 'hold', callbacks: events.callbacks })
    session.feedAudio(new Uint8Array(16_000))
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(1))
    const wav_name = upstream.controls[0]!.wav_name
    session.stop()
    upstream.send({ mode: '2pass-online', wav_name, text: '胸门', is_final: true })
    await vi.waitFor(() => expect(events.interims).toHaveLength(1))
    expect(events.finals).toEqual([])
    upstream.send({ mode: '2pass-offline', wav_name, text: '胸闷。', is_final: true, timestamp: '[[0,500]]' })
    await vi.waitFor(() => expect(events.finals).toHaveLength(1))
    expect(events.finals[0]?.text).toBe('胸闷。')
    expect(events.finals[0]?.segments[0]?.finalized).toBe(true)
  })

  it('does not submit a late offline revision again when its end time changes', async () => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode: 'continuous', callbacks: events.callbacks })
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(1))
    const wav_name = upstream.controls[0]!.wav_name
    session.feedAudio(new Uint8Array(32_000))
    upstream.send({ mode: '2pass-offline', wav_name, text: '胸闷。', is_final: false, timestamp: '[[100,500]]' })
    await vi.waitFor(() => expect(events.finals).toHaveLength(1))
    upstream.send({ mode: '2pass-offline', wav_name, text: '胸闷两天。', is_final: false, timestamp: '[[100,840]]' })
    session.stop()
    upstream.send({ mode: '2pass-offline', wav_name, text: '', is_final: true })
    await vi.waitFor(() => expect(events.callbacks.onEmpty).toHaveBeenCalledOnce())
    expect(events.finals.map(event => event.text)).toEqual(['胸闷。'])
  })

  it('preserves online acoustic timing independently and closes on a repeated terminal offline result', async () => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode: 'continuous', callbacks: events.callbacks })
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(1))
    const wav_name = upstream.controls[0]!.wav_name
    session.feedAudio(new Uint8Array(16_000))
    const partial = { mode: '2pass-online', wav_name, text: '有时间的临时句', is_final: false, timestamp: '[[100,500]]' }
    upstream.send(partial)
    await vi.waitFor(() => expect(events.interims).toHaveLength(1))
    expect(events.interims[0]?.segments[0]).toMatchObject({ finalized: false, timing: { status: 'known', startMs: 100, endMs: 500 } })
    const final = { ...partial, mode: '2pass-offline', text: '已修订。' }
    upstream.send(final)
    await vi.waitFor(() => expect(events.finals).toHaveLength(1))
    session.stop()
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(2))
    upstream.send({ ...final, is_final: true })
    await vi.waitFor(() => expect(events.callbacks.onEmpty).toHaveBeenCalledOnce(), { timeout: 500 })
    expect(events.finals).toHaveLength(1)
  })

  it.each(['continuous', 'hold'] as const)('merges FunASR online deltas and offline revision once in %s mode', async mode => {
    const upstream = await funasrServer()
    const config = readServerConfig({ ...env, CLINMESH_VOICE_STT_PROVIDER: 'funasr', CLINMESH_VOICE_STT_ENDPOINT_ID: 'asr', CLINMESH_VOICE_TTS_PROVIDER: 'disabled' })
    const policy = new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] })
    const voice = new VoiceService({ config: config.voice, deploymentPolicy: policy })
    expect(voice.getConfig()).toMatchObject({ sttAvailable: true, ttsAvailable: false, browserFallbackAllowed: false })
    const events = recorder()
    const session = await voice.openSttSession({ mode, callbacks: events.callbacks })
    const pcm = new Uint8Array(32_000)
    pcm.set([0, 0, 1, 0])
    session.feedAudio(pcm)
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(1))
    expect(upstream.controls[0]).toMatchObject({ mode: '2pass', is_speaking: true, wav_format: 'pcm', audio_fs: 16_000, chunk_size: [5, 10, 5] })
    const wav_name = upstream.controls[0]!.wav_name
    upstream.send({ mode: '2pass-online', wav_name, text: '胸闷', is_final: false })
    upstream.send({ mode: '2pass-online', wav_name, text: '两天', is_final: false })
    await vi.waitFor(() => expect(events.interims.at(-1)?.text).toBe('胸闷两天'))
    const revision = { mode: '2pass-offline', wav_name, text: '胸闷两天。', is_final: false, timestamp: '[[120,300],[300,840]]' }
    upstream.send(revision)
    upstream.send(revision)
    await vi.waitFor(() => expect((mode === 'hold' ? events.interims : events.finals).at(-1)?.text).toBe('胸闷两天。'))
    session.commit()
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(2))
    expect(upstream.controls[1]).toEqual({ is_speaking: false })
    upstream.send({ mode: '2pass-offline', wav_name, text: '', is_final: true })
    await vi.waitFor(() => expect(events.finals).toHaveLength(1))
    expect(events.finals).toEqual([{ text: '胸闷两天。', segments: [{ id: 'segment-1', text: '胸闷两天。', finalized: true, timing: { status: 'known', startMs: 120, endMs: 840 } }] }])
    expect(upstream.audio.map(bytes => [...bytes])).toEqual([[...pcm]])
    expect(events.errors).toEqual([])
    session.cancel()
  })
  it.each(['stop', 'timeout', 'disconnect', 'cancel'] as const)('preserves only delivered manual tails on %s and releases upstream', async ending => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr', finishTimeoutMs: 50 }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode: 'hold', callbacks: events.callbacks })
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(1))
    const wav_name = upstream.controls[0]!.wav_name
    upstream.send({ mode: '2pass-online', wav_name, text: '未定稿尾句', is_final: false })
    await vi.waitFor(() => expect(events.interims).toHaveLength(1))
    if (ending === 'cancel') session.cancel()
    else if (ending === 'disconnect') upstream.disconnect()
    else {
      session.stop()
      if (ending === 'stop') upstream.send({ mode: '2pass-offline', wav_name, text: '', is_final: true })
    }
    await vi.waitFor(() => expect(upstream.connections()).toBe(0))
    expect(events.finals).toEqual(ending === 'cancel' ? [] : [{ text: '未定稿尾句', segments: [{ id: 'segment-1', text: '未定稿尾句', finalized: false, timing: { status: 'unknown' } }] }])
    expect(events.errors).toEqual(ending === 'disconnect' ? ['VOICE_UPSTREAM_FAILED'] : [])
  })

  it.each([
    { timestamp: '[[1700000000000,1700000000500]]' },
    { timestamp: '[[0,101]]' },
    { timestamp: '[[150,200]]' },
    { stamp_sents: [{ start: 1_700_000_000_000, end: 1_700_000_000_500 }] },
    { stamp_sents: [{ start: 0, end: 101 }] },
    { stamp_sents: [{ start: 150, end: 200 }] },
  ])('retains text but rejects acoustic times outside the sent audio session: %j', async timing => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode: 'continuous', callbacks: events.callbacks })
    session.feedAudio(new Uint8Array(3_200))
    await vi.waitFor(() => expect(upstream.audio).toHaveLength(1))
    const wav_name = upstream.controls[0]!.wav_name
    upstream.send({ mode: '2pass-online', wav_name, index: 0, text: '保留文本', is_final: false, ...timing })
    await vi.waitFor(() => expect(events.interims).toHaveLength(1))
    expect(events.interims[0]?.segments).toEqual([{ id: 'segment-1', text: '保留文本', finalized: false, timing: { status: 'unknown' } }])
    upstream.send({ mode: '2pass-offline', wav_name, index: 0, text: '保留文本。', is_final: false, ...timing })
    await vi.waitFor(() => expect(events.finals).toHaveLength(1))
    expect(events.finals[0]?.segments).toEqual([{ id: 'segment-1', text: '保留文本。', finalized: true, timing: { status: 'unknown' } }])
    expect(isVoiceSegmentCitable(events.finals[0]!.segments[0]!)).toBe(false)
    expect(events.errors).toEqual([])
    session.cancel()
  })

  it.each([
    { timestamp: '[[20,60],[60,100]]' },
    { timestamp: [[20,60],[60,100]] },
    { stamp_sents: [{ start: 20, end: 60 }, { start: 60, end: 100 }] },
  ])('accepts upstream times at the accumulated PCM session boundary: %j', async timing => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode: 'continuous', callbacks: events.callbacks })
    session.feedAudio(new Uint8Array(1_600))
    session.feedAudio(new Uint8Array(1_600))
    await vi.waitFor(() => expect(upstream.audio).toHaveLength(2))
    upstream.send({ mode: '2pass-offline', wav_name: upstream.controls[0]!.wav_name, text: '有效时间。', is_final: false, ...timing })
    await vi.waitFor(() => expect(events.finals).toHaveLength(1))
    expect(events.finals[0]?.segments).toEqual([{ id: 'segment-1', text: '有效时间。', finalized: true, timing: { status: 'known', startMs: 20, endMs: 100 } }])
    expect(isVoiceSegmentCitable(events.finals[0]!.segments[0]!)).toBe(true)
    session.cancel()
  })

  it.each([undefined, 'invalid', '[[50,10]]', '[[0,10.5]]', '[[-1,10]]', '[[0,10],[5,20]]'])('marks missing or illegal acoustic times unknown: %s', async timestamp => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode: 'continuous', callbacks: events.callbacks })
    await vi.waitFor(() => expect(upstream.controls).toHaveLength(1))
    upstream.send({ mode: '2pass-offline', wav_name: upstream.controls[0]!.wav_name, text: '修订文本', is_final: false, timestamp })
    await vi.waitFor(() => expect(events.finals).toHaveLength(1))
    expect(events.finals[0]?.segments[0]).toMatchObject({ finalized: true, timing: { status: 'unknown' } })
    session.cancel()
  })

  it.each(['not-json', JSON.stringify({ mode: 'alien', text: 'synthetic-secret' }), Buffer.from([1, 2])])('rejects malformed recognition responses and releases the socket', async payload => {
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    await voice.openSttSession({ mode: 'continuous', callbacks: events.callbacks })
    upstream.sendRaw(payload)
    await vi.waitFor(() => expect(events.errors).toEqual(['VOICE_UPSTREAM_FAILED']))
    await vi.waitFor(() => expect(upstream.connections()).toBe(0))
  })

  it.each([
    { status: 401, code: 'VOICE_UPSTREAM_AUTH_FAILED' },
    { status: 500, code: 'VOICE_UPSTREAM_FAILED' },
    { status: 302, code: 'VOICE_UPSTREAM_FAILED' },
    { contentType: 'application/json', code: 'VOICE_INVALID_AUDIO' },
    { pcm: Buffer.from([1]), code: 'VOICE_INVALID_AUDIO' },
    { pcm: Buffer.alloc(0), code: 'VOICE_INVALID_AUDIO' },
    { pcm: Buffer.alloc(10 * 1024 * 1024 + 2), code: 'VOICE_INVALID_AUDIO' },
  ])('returns stable CosyVoice failure without following redirects: $code', async behavior => {
    const upstream = await cosyServer()
    Object.assign(upstream.behavior, behavior, { redirect: `${upstream.url}/outside` })
    const voice = new VoiceService({ config: { ttsProvider: 'cosyvoice', ttsEndpointId: 'tts', ttsToken: 'synthetic-server-token' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`tts=${upstream.url}`] }) })
    await expect(voice.synthesize({ text: '合成失败' })).rejects.toMatchObject({ code: behavior.code })
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]?.authorization).toBe('Bearer synthetic-server-token')
  })

  it.each(['cancel', 'timeout'] as const)('aborts a stalled CosyVoice response on %s', async ending => {
    const upstream = await cosyServer()
    upstream.behavior.hang = true
    const voice = new VoiceService({ config: { ttsProvider: 'cosyvoice', ttsEndpointId: 'tts', upstreamTimeoutMs: 100 }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`tts=${upstream.url}`] }) })
    const controller = new AbortController()
    const result = voice.synthesize({ text: '合成等待' }, undefined, controller.signal)
    const rejected = expect(result).rejects.toMatchObject({ code: ending === 'cancel' ? 'VOICE_SESSION_ABORTED' : 'VOICE_UPSTREAM_TIMEOUT' })
    if (ending === 'cancel') { await vi.waitFor(() => expect(upstream.requests).toHaveLength(1)); controller.abort() }
    await rejected
  })

  it.each([401, 302, 500])('rejects FunASR handshake HTTP %s without redirects or upstream error disclosure', async status => {
    const upstream = await cosyServer()
    upstream.behavior.status = status
    upstream.behavior.redirect = upstream.url + '/outside'
    const address = upstream.url.replace('http:', 'ws:')
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${address}`] }) })
    await expect(voice.openSttSession({ mode: 'hold', callbacks: recorder().callbacks })).rejects.toMatchObject({ code: status === 401 ? 'VOICE_UPSTREAM_AUTH_FAILED' : 'VOICE_UPSTREAM_FAILED' })
    expect(upstream.requests).toHaveLength(1)
  })

  it('cancels a pending FunASR handshake and rejects odd PCM16 frames without forwarding them', async () => {
    const stalled = await cosyServer()
    stalled.behavior.hang = true
    const pendingVoice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${stalled.url.replace('http:', 'ws:')}`] }) })
    const controller = new AbortController()
    const opening = pendingVoice.openSttSession({ mode: 'hold', callbacks: recorder().callbacks, signal: controller.signal })
    const rejected = expect(opening).rejects.toMatchObject({ code: 'VOICE_SESSION_ABORTED' })
    await vi.waitFor(() => expect(stalled.requests).toHaveLength(1))
    controller.abort()
    await rejected
    const upstream = await funasrServer()
    const voice = new VoiceService({ config: { sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`asr=${upstream.url}`] }) })
    const events = recorder()
    const session = await voice.openSttSession({ mode: 'hold', callbacks: events.callbacks })
    session.feedAudio(new Uint8Array([1]))
    await vi.waitFor(() => expect(upstream.connections()).toBe(0))
    expect(events.errors).toEqual(['VOICE_INVALID_AUDIO'])
    expect(upstream.audio).toEqual([])
  })

  it('checks actual speech DNS answers before connecting, including registered private hosts', async () => {
    const tts = await cosyServer()
    const asr = await funasrServer()
    const policy = new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [
      `tts=${tts.url.replace('127.0.0.1', 'synthetic-speech-dns.example')}`,
      `asr=${asr.url.replace('127.0.0.1', 'synthetic-speech-dns.example')}`,
    ] })
    const voice = new VoiceService({ config: { ttsProvider: 'cosyvoice', ttsEndpointId: 'tts', sttProvider: 'funasr', sttEndpointId: 'asr' }, deploymentPolicy: policy })
    speechDns.addresses = [{ address: '169.254.169.254', family: 4 }]
    await expect(voice.synthesize({ text: '禁止元数据地址' })).rejects.toMatchObject({ code: 'VOICE_UPSTREAM_FAILED' })
    await expect(voice.openSttSession({ mode: 'hold', callbacks: recorder().callbacks })).rejects.toMatchObject({ code: 'VOICE_UPSTREAM_FAILED' })
    expect(tts.requests).toEqual([])
    expect(asr.controls).toEqual([])
    speechDns.addresses = [{ address: '127.0.0.1', family: 4 }]
    expect((await voice.synthesize({ text: '允许登记的回环服务' })).wav.byteLength).toBe(52)
    const session = await voice.openSttSession({ mode: 'hold', callbacks: recorder().callbacks })
    session.cancel()
    await vi.waitFor(() => expect(asr.connections()).toBe(0))
  })

  it('rejects unsupported options, excessive text and wrong-category or unregistered endpoints without requests', async () => {
    const upstream = await cosyServer()
    const policy = new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`tts=${upstream.url}`], onPremRecognitionEndpoints: [`wrong=${upstream.url}`] })
    const voice = new VoiceService({ config: { ttsProvider: 'cosyvoice', ttsEndpointId: 'tts' }, deploymentPolicy: policy })
    await expect(voice.synthesize({ text: '语速', rate: 1.2 })).rejects.toMatchObject({ code: 'VOICE_OPTION_UNSUPPORTED' })
    await expect(voice.synthesize({ text: '字'.repeat(1001) })).rejects.toThrow()
    for (const id of ['missing', 'wrong']) {
      const unavailable = new VoiceService({ config: { ttsProvider: 'cosyvoice', ttsEndpointId: id }, deploymentPolicy: policy })
      expect(unavailable.getConfig().ttsAvailable).toBe(false)
      await expect(unavailable.synthesize({ text: '配置缺失' })).rejects.toMatchObject({ code: 'VOICE_PROVIDER_UNCONFIGURED' })
    }
    expect(upstream.requests).toEqual([])
  })

  it('selects registered CosyVoice independently with cloud/browser disabled and returns playable PCM WAV', async () => {
    const upstream = await cosyServer()
    const config = readServerConfig({ ...env,
      CLINMESH_VOICE_TTS_PROVIDER: 'cosyvoice', CLINMESH_VOICE_TTS_ENDPOINT_ID: 'tts',
      CLINMESH_VOICE_STT_PROVIDER: 'disabled',
    })
    const policy = new DeploymentPolicyService({ worldMode: 'live', onPremSpeechEndpoints: [`tts=${upstream.url}`] })
    const voice = new VoiceService({ config: config.voice, deploymentPolicy: policy })
    expect(voice.getConfig()).toMatchObject({ sttAvailable: false, ttsAvailable: true, ttsProvider: 'server', browserFallbackAllowed: false })
    const result = await voice.synthesize({ text: '您好，合成患者。', voice: 'warm-female' })
    const wav = Buffer.from(result.wav)
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.toString('ascii', 8, 16)).toBe('WAVEfmt ')
    expect(wav.readUInt32LE(24)).toBe(22_050)
    expect(wav.readUInt16LE(22)).toBe(1)
    expect(wav.readUInt16LE(34)).toBe(16)
    expect([...wav.subarray(44)]).toEqual([0, 0, 1, 0, 255, 127, 0, 128])
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]?.url).toBe('/inference_sft')
    expect(new URLSearchParams(upstream.requests[0]?.body).get('spk_id')).toBe('中文女')
    expect(new URLSearchParams(upstream.requests[0]?.body).get('tts_text')).toBe('您好，合成患者。')
    expect(upstream.requests[0]?.authorization).toBeUndefined()
  })
})
