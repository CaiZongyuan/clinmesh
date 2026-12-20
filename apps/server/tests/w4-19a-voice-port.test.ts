import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { voiceConfigResponseSchema, voiceSttServerMessageSchema, type VoiceSttServerMessage } from '@clinmesh/contracts/voice'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'
import { startServer } from '../src/server.ts'
import { createVoiceRouter, VoiceService } from '../src/modules/voice/index.ts'

function mailbox(socket: WebSocket) {
  const queue: VoiceSttServerMessage[] = []
  let notify: (() => void) | undefined
  socket.on('message', data => { queue.push(voiceSttServerMessageSchema.parse(JSON.parse(String(data)))); notify?.() })
  return {
    async next(): Promise<VoiceSttServerMessage> {
      if (!queue.length) await new Promise<void>(resolve => { notify = resolve })
      notify = undefined
      return queue.shift()!
    },
    queue,
  }
}

const sentence = (text: string, finalized: boolean, timing: Record<string, unknown> = {}) => ({
  header: { event: 'result-generated' },
  payload: { output: { sentence: { text, sentence_end: finalized, ...timing } } },
})

describe('W4-19a staff HTTP/WS with a controlled cloud protocol server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-830-'))
  let runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>
  let server: ReturnType<typeof startServer>
  let upstream: WebSocketServer
  let cookie: string
  let port: number
  let cloudSocket: WebSocket
  let autoStart = true
  let autoFinish = true
  let ttsFails = false
  const browserSockets: WebSocket[] = []
  const cloudRequests: Array<{ header: { action: string }; payload: { task?: string; model?: string } }> = []

  beforeAll(async () => {
    upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => upstream.once('listening', resolve))
    const cloudPort = (upstream.address() as AddressInfo).port
    upstream.on('connection', socket => {
      cloudSocket = socket
      socket.on('message', (data, binary) => {
        if (binary) return
        const request = JSON.parse(String(data)) as typeof cloudRequests[number]
        cloudRequests.push(request)
        if (request.header.action === 'run-task' && autoStart) socket.send(JSON.stringify({ header: { event: 'task-started' } }))
        if (request.header.action === 'run-task' && request.payload.task === 'tts') {
          if (ttsFails) {
            socket.send(JSON.stringify({ header: { event: 'task-failed', error_code: 'UPSTREAM_FAILURE', error_message: 'synthetic-secret-830' } }))
            return
          }
          const wav = Buffer.alloc(48)
          wav.write('RIFF', 0); wav.writeUInt32LE(40, 4); wav.write('WAVEfmt ', 8)
          wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
          wav.writeUInt32LE(16_000, 24); wav.writeUInt32LE(32_000, 28)
          wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(4, 40)
          socket.send(wav)
          socket.send(JSON.stringify({ header: { event: 'task-finished' } }))
        }
        if (request.header.action === 'finish-task' && autoFinish) socket.send(JSON.stringify({ header: { event: 'task-finished' } }))
      })
    })
    runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost', authSecret: 'test-auth-secret-32-characters-minimum-0830',
      cursorSecret: 'test-cursor-secret-32-characters-minimum-830', databasePath: join(dir, 'his.sqlite'),
      demoPassword: 'ClinMesh-test-password-2026!', localProviders: { enabled: false }, migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      voiceLimits: { sttControlBurst: 100 },
      voice: { bailianToken: 'synthetic-secret-830', bailianWsUrl: `ws://127.0.0.1:${cloudPort}` },
    })
    const login = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
      body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password: 'ClinMesh-test-password-2026!' }),
    })
    expect(login.status).toBe(200)
    cookie = login.headers.get('set-cookie')!.split(';')[0]!
    server = startServer({ app: runtime.app, hostname: '127.0.0.1', port: 0, identity: runtime.identity, voice: runtime.voice })
    await new Promise<void>(resolve => server.once('listening', resolve))
    port = (server.address() as AddressInfo).port
  })
  afterEach(async () => {
    for (const socket of browserSockets.splice(0)) {
      if (socket.readyState !== WebSocket.CLOSED) {
        const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
        socket.close()
        await closed
      }
    }
    for (const socket of upstream.clients) socket.terminate()
    autoStart = true; autoFinish = true; ttsFails = false; cloudRequests.length = 0
  })
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await new Promise<void>(resolve => upstream.close(() => resolve()))
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function open(mode: 'hold' | 'continuous' = 'continuous') {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/voice/stt`, { headers: { Cookie: cookie, Origin: 'http://localhost' } })
    browserSockets.push(socket)
    const messages = mailbox(socket)
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    socket.send(JSON.stringify({ type: 'start', mode }))
    if (autoStart) expect(await messages.next()).toEqual({ type: 'ready', provider: 'server', mode, sampleRate: 16_000 })
    return { socket, messages }
  }

  it('returns unconfigured STT errors as a rejected session promise for transport handlers', async () => {
    const voice = new VoiceService()
    const opening = voice.openSttSession({ mode: 'continuous', callbacks: {
      onReady() {}, onInterim() {}, onFinal() {}, onEmpty() {}, onError() {},
    } })
    await expect(opening).rejects.toMatchObject({ code: 'VOICE_PROVIDER_UNCONFIGURED', status: 503 })
  })

  it('reports independent STT/TTS availability and rejects execution of an unavailable capability', async () => {
    const synthesize = vi.fn(async () => { throw new Error('unavailable provider must not execute') })
    const voice = new VoiceService({
      sttProvider: { isAvailable: () => true, openSession: async () => ({ feedAudio() {}, commit() {}, stop() {}, cancel() {} }) },
      ttsProvider: { isAvailable: () => false, voices: [], defaultVoice: 'neutral', options: [], synthesize },
    })
    const router = createVoiceRouter({ identity: runtime.identity, voice })
    const configResponse = await router.request('/api/voice/config', { headers: { Cookie: cookie } })
    expect(voiceConfigResponseSchema.parse(await configResponse.json())).toMatchObject({
      sttAvailable: true, ttsAvailable: false, sttProvider: 'server', ttsProvider: 'web-speech', voices: [], defaultVoice: null,
    })
    const response = await router.request('/api/voice/tts', {
      method: 'POST', headers: { Cookie: cookie, Origin: 'http://localhost', 'Content-Type': 'application/json',
        'X-ClinMesh-Practitioner-Role': 'practitioner-role-outpatient-doctor' },
      body: JSON.stringify({ text: '不可用合成能力' }),
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'VOICE_PROVIDER_UNCONFIGURED' } })
    expect(synthesize).not.toHaveBeenCalled()
  })

  it('commits input while upstream task start is still pending and closes the empty session', async () => {
    autoStart = false
    const { socket, messages } = await open('hold')
    socket.send(JSON.stringify({ type: 'commit' }))
    await vi.waitFor(() => expect(cloudRequests).toHaveLength(1))
    cloudSocket.send(JSON.stringify({ header: { event: 'task-started' } }))
    expect(await messages.next()).toMatchObject({ type: 'ready' })
    expect(await messages.next()).toEqual({ type: 'empty' })
    expect(cloudRequests.filter(request => request.header.action === 'finish-task')).toHaveLength(1)
  })

  it('synthesizes WAV through real staff HTTP with generic voice and adapter-only cloud mapping', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/voice/tts`, {
      method: 'POST', headers: { Cookie: cookie, Origin: 'http://localhost', 'Content-Type': 'application/json',
        'X-ClinMesh-Practitioner-Role': 'practitioner-role-outpatient-doctor' },
      body: JSON.stringify({ text: '受控合成语音', voice: 'warm-female', rate: 0.9 }),
    })
    expect(response.status, response.ok ? undefined : await response.text()).toBe(200)
    expect(response.headers.get('content-type')).toBe('audio/wav')
    expect(response.headers.get('x-clinmesh-voice')).toBe('warm-female')
    expect(response.headers.get('x-clinmesh-voice-rate')).toBe('0.9')
    expect(Buffer.from(await response.arrayBuffer()).toString('ascii', 0, 4)).toBe('RIFF')
    expect(cloudRequests.map(request => request.payload.model)).toEqual(['sambert-zhiyue-v1'])
    expect(cloudRequests.map(request => request.header.action)).toEqual(['run-task'])
  })

  it('never reflects upstream credential-bearing error messages into the staff HTTP response', async () => {
    ttsFails = true
    const response = await fetch(`http://127.0.0.1:${port}/api/voice/tts`, {
      method: 'POST', headers: { Cookie: cookie, Origin: 'http://localhost', 'Content-Type': 'application/json',
        'X-ClinMesh-Practitioner-Role': 'practitioner-role-outpatient-doctor' },
      body: JSON.stringify({ text: '受控合成失败' }),
    })
    expect(response.status).toBe(502)
    const body = await response.text()
    expect(body).not.toContain('synthetic-secret-830')
    expect(JSON.parse(body)).toMatchObject({ error: { code: 'VOICE_UPSTREAM_FAILED' } })
  })

  it('rejects unavailable voices explicitly without making an upstream request', async () => {
    const response = await runtime.app.request('/api/voice/tts', {
      method: 'POST', headers: { Cookie: cookie, Origin: 'http://localhost', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '不支持的音色', voice: 'other-provider-voice' }),
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'VOICE_OPTION_UNSUPPORTED' } })
    expect(cloudRequests).toEqual([])
  })

  it('merges hold input once, retaining known finalized sentences and an unknown unfinalized tail', async () => {
    const { socket, messages } = await open('hold')
    cloudSocket.send(JSON.stringify(sentence('第一句。', true, { begin_time: 0, end_time: 320 })))
    await messages.next()
    cloudSocket.send(JSON.stringify(sentence('未定稿尾句', false)))
    const interim = await messages.next()
    socket.send(JSON.stringify({ type: 'commit' }))
    expect(await messages.next()).toEqual({
      type: 'final', text: '第一句。未定稿尾句', segments: [
        { id: 'segment-1', text: '第一句。', finalized: true, timing: { status: 'known', startMs: 0, endMs: 320 } },
        { id: 'segment-2', text: '未定稿尾句', finalized: false, timing: { status: 'unknown' } },
      ],
    })
    expect(interim).toMatchObject({ type: 'interim', text: '第一句。未定稿尾句' })
    expect(cloudRequests.filter(request => request.header.action === 'finish-task')).toHaveLength(1)
  })

  it.each([
    { begin_time: -1, end_time: 20 }, { begin_time: 2.5, end_time: 20 },
    { begin_time: 50, end_time: 20 }, { begin_time: 1, end_time: null },
    { begin_time: '10', end_time: 20 },
  ])('retains text but marks illegal upstream timing unknown: %j', async timing => {
    const { messages } = await open()
    cloudSocket.send(JSON.stringify(sentence('时间不可用', true, timing)))
    expect(await messages.next()).toEqual({ type: 'final', text: '时间不可用', segments: [
      { id: 'segment-1', text: '时间不可用', finalized: true, timing: { status: 'unknown' } },
    ] })
  })

  it.each(['continuous', 'hold'] as const)('keeps distinct anonymous sentences with identical text finalized in %s mode', async mode => {
    const { socket, messages } = await open(mode)
    cloudSocket.send(JSON.stringify(sentence('好的。', false)))
    expect(await messages.next()).toMatchObject({ type: 'interim', segments: [{ id: 'segment-1', finalized: false }] })
    cloudSocket.send(JSON.stringify(sentence('好的。', true)))
    expect(await messages.next()).toMatchObject({ type: mode === 'hold' ? 'interim' : 'final', segments: [{ id: 'segment-1', finalized: true }] })
    cloudSocket.send(JSON.stringify(sentence('好的。', false)))
    const interim = await messages.next()
    expect(interim).toMatchObject({ type: 'interim' })
    if (interim.type === 'interim') expect(interim.segments.at(-1)).toMatchObject({ id: 'segment-2', finalized: false })
    cloudSocket.send(JSON.stringify(sentence('好的。', true)))
    cloudSocket.send(JSON.stringify(sentence('好的。', true)))
    socket.send(JSON.stringify({ type: mode === 'hold' ? 'commit' : 'stop' }))
    const segments = [
      { id: 'segment-1', text: '好的。', finalized: true, timing: { status: 'unknown' } },
      { id: 'segment-2', text: '好的。', finalized: true, timing: { status: 'unknown' } },
    ]
    if (mode === 'hold') {
      expect(await messages.next()).toEqual({ type: 'interim', text: '好的。好的。', segments })
      expect(await messages.next()).toEqual({ type: 'final', text: '好的。好的。', segments })
    } else {
      expect(await messages.next()).toEqual({ type: 'final', text: '好的。', segments: [segments[1]] })
      expect(await messages.next()).toEqual({ type: 'empty' })
    }
    expect(messages.queue).toEqual([])
  })

  it('does not repeat finalized or late sentences when stopping continuous input', async () => {
    const { socket, messages } = await open()
    const final = sentence('已提交', true, { begin_time: 0, end_time: 120 })
    cloudSocket.send(JSON.stringify(final))
    expect(await messages.next()).toMatchObject({ type: 'final', text: '已提交' })
    cloudSocket.send(JSON.stringify(final))
    cloudSocket.send(JSON.stringify(sentence('迟到临时文本', false, { begin_time: 0 })))
    socket.send(JSON.stringify({ type: 'stop' }))
    expect(await messages.next()).toEqual({ type: 'empty' })
    expect(messages.queue).toEqual([])
  })

  it.each(['stop', 'disconnect', 'finish-timeout'] as const)('keeps an unfinalized tail on %s', async ending => {
    autoFinish = ending !== 'finish-timeout'
    const { socket, messages } = await open()
    cloudSocket.send(JSON.stringify(sentence('保留人工口述尾句', false)))
    await messages.next()
    if (ending === 'disconnect') cloudSocket.terminate()
    else socket.send(JSON.stringify({ type: 'stop' }))
    expect(await messages.next()).toEqual({ type: 'final', text: '保留人工口述尾句', segments: [
      { id: 'segment-1', text: '保留人工口述尾句', finalized: false, timing: { status: 'unknown' } },
    ] })
    expect(await messages.next()).toEqual({ type: 'empty' })
    if (ending === 'disconnect') expect(await messages.next()).toMatchObject({ type: 'error', code: 'VOICE_UPSTREAM_FAILED' })
  }, 12_000)

  it('discards canceled input and starts a fresh session without stale tail submissions', async () => {
    const { socket, messages } = await open('hold')
    cloudSocket.send(JSON.stringify(sentence('取消的旧患者内容', false)))
    await messages.next()
    socket.send(JSON.stringify({ type: 'cancel' }))
    socket.send(JSON.stringify({ type: 'start', mode: 'hold' }))
    expect(await messages.next()).toMatchObject({ type: 'ready' })
    socket.send(JSON.stringify({ type: 'commit' }))
    expect(await messages.next()).toEqual({ type: 'empty' })
  })

  it('reports generic independent capabilities through the real config HTTP endpoint', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/voice/config`, { headers: { Cookie: cookie } })
    expect(response.status).toBe(200)
    const raw = await response.text()
    expect(raw).not.toMatch(/synthetic-secret-830|sambert|paraformer/)
    const config = voiceConfigResponseSchema.parse(JSON.parse(raw))
    expect(config).toMatchObject({ sttProvider: 'server', ttsProvider: 'server', sttAvailable: true, ttsAvailable: true })
    expect(config.voices.map(voice => voice.id)).toContain('standard-male')
  })

  it('keeps a stable segment id when acoustic times first arrive with the finalized revision', async () => {
    const { messages } = await open()
    cloudSocket.send(JSON.stringify(sentence('胸闷', false)))
    const interim = await messages.next()
    cloudSocket.send(JSON.stringify(sentence('胸闷两天', true, { begin_time: 120, end_time: 840 })))
    const final = await messages.next()
    expect(interim).toMatchObject({ segments: [{ id: 'segment-1', finalized: false, timing: { status: 'unknown' } }] })
    expect(final).toEqual({ type: 'final', text: '胸闷两天', segments: [
      { id: 'segment-1', text: '胸闷两天', finalized: true, timing: { status: 'known', startMs: 120, endMs: 840 } },
    ] })
  })
})
