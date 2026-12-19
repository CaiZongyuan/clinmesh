import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as netConnect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  VOICE_PCM_FRAME_BYTES,
  VOICE_RUNTIME_HEADERS,
  selectPatientSambertVoice,
  syncActiveVoiceProviderResponseSchema,
  voiceConfigResponseSchema,
  voiceSttClientMessageSchema,
  voiceSttServerMessageSchema,
  type VoiceSttServerMessage,
} from '@clinmesh/contracts/voice'
import { readServerConfig } from '../src/config.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { startServer } from '../src/server.ts'
import {
  DEFAULT_DASHSCOPE_WS_URL,
  connectDashScopeWebSocket,
  resolveBailianCredentials,
  resolveVoiceProxyUrl,
  VoiceServiceError,
  type ConnectVoiceUpstream,
  type ResolvedBailianCredentials,
  type VoiceUpstreamSocket,
} from '../src/infrastructure/voice/bailian-voice-config.ts'
import {
  createParaformerSession,
  type ParaformerSessionTelemetry,
} from '../src/infrastructure/voice/paraformer-realtime-client.ts'
import {
  repairFinishedWav,
  synthesizeSambertWav,
} from '../src/infrastructure/voice/sambert-tts-client.ts'
import {
  DEFAULT_VOICE_RATE_LIMIT_CONFIG,
  VoiceRateLimiter,
  type VoiceRateLimitConfig,
} from '../src/infrastructure/voice/voice-rate-limiter.ts'
import { PrevisitVoiceBindings } from '../src/infrastructure/voice/previsit-voice-bindings.ts'
import { VoiceService } from '../src/modules/voice/application/voice-service.ts'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { commandHeaders, createRegisteredCase } from './fixtures/outpatient-workflow-http-helpers.ts'

interface FakeUpstreamController {
  socket: VoiceUpstreamSocket
  sentText: string[]
  sentBinary: Uint8Array[]
  closed: boolean
  onClientText: (handler: (payload: string) => void) => void
  emitText: (event: unknown) => void
  emitBinary: (chunk: Uint8Array) => void
  emitClose: (code?: number, reason?: string) => void
  emitError: (error: Error) => void
}

function createFakeUpstream(): FakeUpstreamController {
  const sentText: string[] = []
  const sentBinary: Uint8Array[] = []
  const clientTextHandlers: Array<(payload: string) => void> = []
  const textHandlers: Array<(payload: string) => void> = []
  const binaryHandlers: Array<(chunk: Uint8Array) => void> = []
  const closeHandlers: Array<(code: number, reason: string) => void> = []
  const errorHandlers: Array<(error: Error) => void> = []
  const controller: FakeUpstreamController = {
    sentText,
    sentBinary,
    closed: false,
    onClientText: (handler) => { clientTextHandlers.push(handler) },
    socket: {
      sendText: (payload) => {
        sentText.push(payload)
        for (const handler of clientTextHandlers) handler(payload)
      },
      sendBinary: (chunk) => { sentBinary.push(new Uint8Array(chunk)) },
      close: () => { controller.closed = true },
      onText: (handler) => { textHandlers.push(handler) },
      onBinary: (handler) => { binaryHandlers.push(handler) },
      onClose: (handler) => { closeHandlers.push(handler) },
      onError: (handler) => { errorHandlers.push(handler) },
    },
    emitText: (event) => {
      const payload = typeof event === 'string' ? event : JSON.stringify(event)
      for (const handler of textHandlers) handler(payload)
    },
    emitBinary: (chunk) => {
      for (const handler of binaryHandlers) handler(chunk)
    },
    emitClose: (code = 1000, reason = '') => {
      for (const handler of closeHandlers) handler(code, reason)
    },
    emitError: (error) => {
      for (const handler of errorHandlers) handler(error)
    },
  }
  return controller
}

function makeSentinelWav(pcmPayloadBytes: number, withListChunk = false): Uint8Array {
  const listChunk = withListChunk
    ? (() => {
        const bytes = new Uint8Array(12)
        bytes.set(Buffer.from('LIST', 'ascii'), 0)
        new DataView(bytes.buffer).setUint32(4, 4, true)
        bytes.set(Buffer.from('INFO', 'ascii'), 8)
        return bytes
      })()
    : new Uint8Array(0)

  const headerSize = 12 + 24 + listChunk.byteLength + 8
  const raw = new Uint8Array(headerSize + pcmPayloadBytes)
  const view = new DataView(raw.buffer)
  raw.set(Buffer.from('RIFF', 'ascii'), 0)
  view.setUint32(4, 0x7fffffbf, true) // Sambert streaming sentinel
  raw.set(Buffer.from('WAVE', 'ascii'), 8)
  raw.set(Buffer.from('fmt ', 'ascii'), 12)
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, 16_000, true)
  view.setUint32(28, 32_000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)

  let offset = 36
  if (listChunk.byteLength > 0) {
    raw.set(listChunk, offset)
    offset += listChunk.byteLength
  }
  raw.set(Buffer.from('data', 'ascii'), offset)
  view.setUint32(offset + 4, 0x7fffff9b, true) // Sambert streaming sentinel
  for (let i = 0; i < pcmPayloadBytes; i += 1) {
    raw[offset + 8 + i] = i % 251
  }
  return raw
}

const activeRuntimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
const tempDirectories: string[] = []
afterEach(async () => {
  await Promise.all(activeRuntimes.splice(0).map(rt => rt.close().catch(() => undefined)))
  while (tempDirectories.length > 0) {
    const dir = tempDirectories.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Voice protocol helpers (WAV repair & patient voice matching)', () => {
  it('repairs Sambert streaming WAV sentinel sizes for standard and extra-chunk headers', () => {
    const rawStandard = makeSentinelWav(640, false)
    const repairedStandard = repairFinishedWav(rawStandard)
    const viewStandard = new DataView(repairedStandard.buffer, repairedStandard.byteOffset, repairedStandard.byteLength)
    expect(viewStandard.getUint32(4, true)).toBe(rawStandard.byteLength - 8)
    expect(viewStandard.getUint32(40, true)).toBe(640)

    const rawWithList = makeSentinelWav(320, true)
    const repairedWithList = repairFinishedWav(rawWithList)
    const viewWithList = new DataView(repairedWithList.buffer, repairedWithList.byteOffset, repairedWithList.byteLength)
    expect(viewWithList.getUint32(4, true)).toBe(rawWithList.byteLength - 8)
    // `data` size sits right after 36 + 12 = 48 + 4 = 52
    expect(viewWithList.getUint32(52, true)).toBe(320)
  })

  it('rejects truncated or non-WAV buffers', () => {
    expect(() => repairFinishedWav(new Uint8Array(12))).toThrow(/truncated/i)
    const fake = new Uint8Array(64)
    fake.set(Buffer.from('OggS', 'ascii'), 0)
    expect(() => repairFinishedWav(fake)).toThrow(/RIFF\/WAVE/i)
  })

  it('selects age- and gender-appropriate Sambert voices', () => {
    const now = new Date('2026-11-28T00:00:00Z')
    expect(selectPatientSambertVoice({ gender: 'female', birthDate: '2018-04-01', now }).voice).toBe('sambert-zhiying-v1')
    expect(selectPatientSambertVoice({ gender: 'female', birthDate: '1958-01-01', now })).toEqual({
      voice: 'sambert-zhistella-v1',
      rate: 0.92,
    })
    expect(selectPatientSambertVoice({ gender: 'male', birthDate: '1990-05-10', now })).toEqual({
      voice: 'sambert-zhishuo-v1',
      rate: 1.0,
    })
    expect(selectPatientSambertVoice({ gender: 'male', birthDate: '1955-05-10', now })).toEqual({
      voice: 'sambert-zhishu-v1',
      rate: 0.92,
    })
  })
})

describe('Sambert TTS & Paraformer STT upstream clients', () => {
  const credentials: ResolvedBailianCredentials = {
    token: 'test-bailian-secret-token',
    wsUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference',
    source: 'server',
  }

  it('synthesizes WAV with a single run-task and NEVER sends finish-task', async () => {
    const fake = createFakeUpstream()
    const rawWav = makeSentinelWav(400)
    const connectUpstream: ConnectVoiceUpstream = async () => fake.socket

    const promise = synthesizeSambertWav({
      credentials,
      connectUpstream,
      text: '医生您好，我胸口闷了两天。',
      voice: 'sambert-zhiyue-v1',
      rate: 0.95,
    })

    // Let run-task send
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(fake.sentText).toHaveLength(1)
    const runTask = JSON.parse(fake.sentText[0]!) as {
      header: { action: string; streaming: string }
      payload: { model: string; input: { text: string }; parameters: { format: string; rate: number } }
    }
    expect(runTask.header.action).toBe('run-task')
    expect(runTask.header.streaming).toBe('out')
    expect(runTask.payload.model).toBe('sambert-zhiyue-v1')
    expect(runTask.payload.parameters.format).toBe('wav')
    expect(runTask.payload.parameters.rate).toBe(0.95)

    fake.emitText({ header: { event: 'task-started' } })
    fake.emitBinary(rawWav.subarray(0, 128))
    fake.emitBinary(rawWav.subarray(128))
    fake.emitText({ header: { event: 'task-finished' } })

    const wav = await promise
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
    expect(view.getUint32(4, true)).toBe(rawWav.byteLength - 8)
    expect(view.getUint32(40, true)).toBe(400)
    // Verify protocol invariant: NO finish-task was ever sent to Sambert.
    expect(fake.sentText).toHaveLength(1)
    expect(fake.closed).toBe(true)
  })

  it('buffers Paraformer PCM frames until task-started and supports continuous & hold modes', async () => {
    const fakeContinuous = createFakeUpstream()
    const interims: string[] = []
    const finals: string[] = []
    let readyCount = 0

    const session = await createParaformerSession({
      credentials,
      connectUpstream: async () => fakeContinuous.socket,
      mode: 'continuous',
      callbacks: {
        onReady: () => { readyCount += 1 },
        onInterim: (text) => { interims.push(text) },
        onFinal: (text) => { finals.push(text) },
        onEmpty: () => {},
        onError: () => {},
      },
    })

    const chunk1 = new Uint8Array([1, 2, 3, 4])
    const chunk2 = new Uint8Array([5, 6, 7, 8])
    session.feedAudio(chunk1)
    expect(fakeContinuous.sentBinary).toHaveLength(0)

    fakeContinuous.emitText({ header: { event: 'task-started' } })
    expect(readyCount).toBe(1)
    expect(fakeContinuous.sentBinary).toHaveLength(1)
    expect(Array.from(fakeContinuous.sentBinary[0]!)).toEqual([1, 2, 3, 4])

    session.feedAudio(chunk2)
    expect(fakeContinuous.sentBinary).toHaveLength(2)

    // Heartbeat must be ignored
    fakeContinuous.emitText({
      header: { event: 'result-generated' },
      payload: { output: { sentence: { text: 'noise', heartbeat: true, sentence_end: true } } },
    })
    fakeContinuous.emitText({
      header: { event: 'result-generated' },
      payload: { output: { sentence: { text: '请问发热', sentence_end: false } } },
    })
    fakeContinuous.emitText({
      header: { event: 'result-generated' },
      payload: { output: { sentence: { text: '请问发热几天了？', sentence_end: true } } },
    })

    expect(interims).toEqual(['请问发热'])
    expect(finals).toEqual(['请问发热几天了？'])
    session.cancel()

    // Hold mode stitches multiple sentences and emits one final on commit -> task-finished
    const fakeHold = createFakeUpstream()
    const holdInterims: string[] = []
    const holdFinals: string[] = []

    const holdSession = await createParaformerSession({
      credentials,
      connectUpstream: async () => fakeHold.socket,
      mode: 'hold',
      callbacks: {
        onReady: () => {},
        onInterim: (text) => { holdInterims.push(text) },
        onFinal: (text) => { holdFinals.push(text) },
        onEmpty: () => {},
        onError: () => {},
      },
    })

    fakeHold.emitText({ header: { event: 'task-started' } })
    fakeHold.emitText({
      header: { event: 'result-generated' },
      payload: { output: { sentence: { text: '最近有没有胸痛，', sentence_end: true } } },
    })
    fakeHold.emitText({
      header: { event: 'result-generated' },
      payload: { output: { sentence: { text: '活动后气促？', sentence_end: false } } },
    })
    expect(holdFinals).toEqual([])
    expect(holdInterims.at(-1)).toBe('最近有没有胸痛，活动后气促？')

    holdSession.commit()
    expect(fakeHold.sentText.some(item => item.includes('"action":"finish-task"'))).toBe(true)
    fakeHold.emitText({ header: { event: 'task-finished' } })
    expect(holdFinals).toEqual(['最近有没有胸痛，活动后气促？'])
  })

  it('safely ignores malformed JSON and schema-invalid Bailian WS frames in Paraformer and Sambert clients (#641)', async () => {
    // 1. Paraformer: malformed text frames must never crash or fire bogus callbacks, and subsequent valid frames still work
    const fakeParaformer = createFakeUpstream()
    const readyEvents: number[] = []
    const interims: string[] = []
    const finals: string[] = []
    const empties: number[] = []
    const errors: Array<{ code: string; message: string }> = []

    const session = await createParaformerSession({
      credentials,
      connectUpstream: async () => fakeParaformer.socket,
      mode: 'continuous',
      callbacks: {
        onReady: () => { readyEvents.push(1) },
        onInterim: (text) => { interims.push(text) },
        onFinal: (text) => { finals.push(text) },
        onEmpty: () => { empties.push(1) },
        onError: (code, message) => { errors.push({ code, message }) },
      },
    })

    const malformedParaformerFrames: readonly unknown[] = [
      '{not-valid-json',
      'null',
      '123',
      '"plain-string"',
      '[]',
      {},
      { header: null },
      { header: 'task-started' },
      { header: { event: '' } },
      { header: { event: 123 } },
      { header: { event: 'task-failed', error_code: 500, error_message: ['bad'] } },
      { header: { event: 'result-generated' }, payload: 'corrupt-payload' },
      { header: { event: 'result-generated' }, payload: { output: 'corrupt-output' } },
      { header: { event: 'result-generated' }, payload: { output: { sentence: 'corrupt-sentence' } } },
      { header: { event: 'result-generated' }, payload: { output: { sentence: { text: 42, sentence_end: true } } } },
      { header: { event: 'result-generated' }, payload: { output: { sentence: { text: 'bad', sentence_end: 'true' } } } },
      { header: { event: 'result-generated' }, payload: { output: { sentence: { text: 'bad', heartbeat: 'yes' } } } },
    ]
    for (const frame of malformedParaformerFrames) {
      expect(() => fakeParaformer.emitText(frame)).not.toThrow()
    }
    expect(readyEvents).toEqual([])
    expect(interims).toEqual([])
    expect(finals).toEqual([])
    expect(empties).toEqual([])
    expect(errors).toEqual([])
    expect(fakeParaformer.closed).toBe(false)

    // Valid frames after malformed noise still process normally
    fakeParaformer.emitText({ header: { event: 'task-started', task_id: 't1' }, payload: {} })
    fakeParaformer.emitText({
      header: { event: 'result-generated' },
      payload: { output: { sentence: { text: '血常规复查', sentence_end: true } } },
    })
    expect(readyEvents).toEqual([1])
    expect(finals).toEqual(['血常规复查'])
    session.cancel()

    // 2. Sambert: malformed control frames must be ignored without rejecting or resolving prematurely
    const fakeSambert = createFakeUpstream()
    const rawWav = makeSentinelWav(320)
    const wavPromise = synthesizeSambertWav({
      credentials,
      connectUpstream: async () => fakeSambert.socket,
      text: '请明天空腹复查肝功能。',
      voice: 'sambert-zhiyue-v1',
    })
    await new Promise(resolve => setTimeout(resolve, 0))

    const malformedSambertFrames: readonly unknown[] = [
      '{broken-json',
      'null',
      '[]',
      '42',
      {},
      { header: null },
      { header: { event: 123 } },
      { header: { event: '' } },
      { header: { event: 'task-failed', error_code: 500 } },
      { header: { event: 'task-failed', error_message: { bad: true } } },
      { header: { event: 'task-finished' }, payload: 'non-object-payload' },
    ]
    for (const frame of malformedSambertFrames) {
      expect(() => fakeSambert.emitText(frame)).not.toThrow()
    }
    expect(fakeSambert.closed).toBe(false)

    // Subsequent valid audio + task-finished resolves cleanly
    fakeSambert.emitText({ header: { event: 'task-started' }, payload: {} })
    fakeSambert.emitBinary(rawWav)
    fakeSambert.emitText({ header: { event: 'task-finished' }, payload: { usage: { characters: 11 } } })
    const repaired = await wavPromise
    const view = new DataView(repaired.buffer, repaired.byteOffset, repaired.byteLength)
    expect(view.getUint32(40, true)).toBe(320)
  })

  it('resolves HTTPS/HTTP proxy env vars while respecting no_proxy and loopback bypasses', () => {
    const dashScope = new URL(DEFAULT_DASHSCOPE_WS_URL)
    expect(resolveVoiceProxyUrl(dashScope, { https_proxy: 'http://127.0.0.1:7890' })?.href).toBe('http://127.0.0.1:7890/')
    expect(resolveVoiceProxyUrl(dashScope, { HTTPS_PROXY: 'http://proxy.local:8443' })?.href).toBe('http://proxy.local:8443/')
    expect(resolveVoiceProxyUrl(dashScope, { https_proxy: 'http://127.0.0.1:7890', no_proxy: 'dashscope.aliyuncs.com' })).toBeUndefined()
    expect(resolveVoiceProxyUrl(dashScope, { https_proxy: 'http://127.0.0.1:7890', NO_PROXY: '.aliyuncs.com' })).toBeUndefined()
    expect(resolveVoiceProxyUrl(dashScope, { https_proxy: 'http://127.0.0.1:7890', NO_PROXY: '*.aliyuncs.com' })).toBeUndefined()
    expect(resolveVoiceProxyUrl(dashScope, { https_proxy: 'http://127.0.0.1:7890', NO_PROXY: '*' })).toBeUndefined()
    expect(resolveVoiceProxyUrl(dashScope, { https_proxy: 'socks5://127.0.0.1:7890' })).toBeUndefined()
    expect(resolveVoiceProxyUrl(new URL('wss://127.0.0.1:9000/ws'), { https_proxy: 'http://127.0.0.1:7890' })).toBeUndefined()
    expect(resolveVoiceProxyUrl(new URL('wss://localhost:9000/ws'), { https_proxy: 'http://127.0.0.1:7890' })).toBeUndefined()
  })

  it('tunnels both ws:// and wss:// DashScope WebSockets through HTTP CONNECT proxy and propagates errors', async () => {
    const certDir = mkdtempSync(join(tmpdir(), 'clinmesh-voice-tls-'))
    tempDirectories.push(certDir)
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(certDir, 'key.pem'),
      '-out', join(certDir, 'cert.pem'),
      '-days', '1',
      '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:proxy-target.test',
    ], { stdio: 'ignore' })
    const key = readFileSync(join(certDir, 'key.pem'))
    const cert = readFileSync(join(certDir, 'cert.pem'))

    const wsServer = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => wsServer.once('listening', resolve))
    wsServer.on('connection', (socket, req) => {
      socket.on('message', (data) => {
        socket.send(`plain:${req.headers.authorization}:${data.toString()}`)
      })
    })

    const httpsServer = createHttpsServer({ key, cert })
    const wssServer = new WebSocketServer({ server: httpsServer })
    await new Promise<void>(resolve => httpsServer.listen(0, '127.0.0.1', resolve))
    wssServer.on('connection', (socket, req) => {
      socket.on('message', (data) => {
        socket.send(`tls:${req.headers.authorization}:${req.headers['x-dashscope-workspace']}:${data.toString()}`)
      })
    })

    const seenConnects: string[] = []
    const proxySockets = new Set<Duplex>()
    let rejectNextConnect = false
    const proxyServer = createHttpServer()
    proxyServer.on('connect', (req, clientSocket, head) => {
      proxySockets.add(clientSocket)
      clientSocket.once('close', () => proxySockets.delete(clientSocket))
      seenConnects.push(req.url ?? '')
      if (rejectNextConnect) {
        clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n')
        return
      }
      const [host, rawPort] = (req.url ?? '').split(':')
      const targetHost = host === 'proxy-target.test' ? '127.0.0.1' : host
      const upstream = netConnect(Number(rawPort), targetHost, () => {
        proxySockets.add(upstream)
        upstream.once('close', () => proxySockets.delete(upstream))
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      upstream.on('error', () => clientSocket.destroy())
      upstream.on('close', () => clientSocket.destroy())
      clientSocket.on('error', () => upstream.destroy())
      clientSocket.on('close', () => upstream.destroy())
    })
    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', resolve))

    try {
      const proxyPort = (proxyServer.address() as AddressInfo).port
      const wsPort = (wsServer.address() as AddressInfo).port
      const wssPort = (httpsServer.address() as AddressInfo).port
      const proxyEnv: NodeJS.ProcessEnv = {
        http_proxy: `http://127.0.0.1:${proxyPort}`,
        https_proxy: `http://127.0.0.1:${proxyPort}`,
        NO_PROXY: '',
      }

      const plainSocket = await connectDashScopeWebSocket({
        token: 'sk-proxy-plain-secret',
        wsUrl: `ws://proxy-target.test:${wsPort}/api-ws/v1/inference`,
        source: 'byok',
      }, undefined, 3_000, proxyEnv)
      const plainReply = await new Promise<string>((resolve) => {
        plainSocket.onText(resolve)
        plainSocket.sendText('ping-plain')
      })
      expect(plainReply).toBe('plain:Bearer sk-proxy-plain-secret:ping-plain')
      plainSocket.close()

      const tlsSocket = await connectDashScopeWebSocket({
        token: 'sk-proxy-tls-secret',
        wsUrl: `wss://proxy-target.test:${wssPort}/api-ws/v1/inference`,
        workspace: 'ws-proxy-1',
        source: 'byok',
      }, undefined, 3_000, proxyEnv, { ca: cert })
      const tlsReply = await new Promise<string>((resolve) => {
        tlsSocket.onText(resolve)
        tlsSocket.sendText('ping-tls')
      })
      expect(tlsReply).toBe('tls:Bearer sk-proxy-tls-secret:ws-proxy-1:ping-tls')
      tlsSocket.close()

      expect(seenConnects).toEqual([
        `proxy-target.test:${wsPort}`,
        `proxy-target.test:${wssPort}`,
      ])

      rejectNextConnect = true
      await expect(connectDashScopeWebSocket({
        token: 'sk-proxy-secret-never-leaks',
        wsUrl: `wss://proxy-target.test:${wssPort}/api-ws/v1/inference`,
        source: 'byok',
      }, undefined, 3_000, proxyEnv, { ca: cert })).rejects.toMatchObject({
        code: 'VOICE_UPSTREAM_FAILED',
      })
    } finally {
      for (const s of proxySockets) {
        if (!s.destroyed) s.destroy()
      }
      for (const client of wssServer.clients) client.terminate()
      for (const client of wsServer.clients) client.terminate()
      proxyServer.closeAllConnections()
      httpsServer.closeAllConnections()
      await Promise.all([
        new Promise<void>(resolve => proxyServer.close(() => resolve())),
        new Promise<void>(resolve => wssServer.close(() => resolve())),
        new Promise<void>(resolve => httpsServer.close(() => resolve())),
        new Promise<void>(resolve => wsServer.close(() => resolve())),
      ])
    }
  })

  it('reports upstream failure on premature close(1000) before task-started and times out stalled handshakes', async () => {
    const fakePremature = createFakeUpstream()
    const prematureErrors: Array<{ code: string; message: string }> = []
    await createParaformerSession({
      credentials,
      connectUpstream: async () => fakePremature.socket,
      mode: 'hold',
      startTimeoutMs: 5_000,
      callbacks: {
        onReady: () => {},
        onInterim: () => {},
        onFinal: () => {},
        onEmpty: () => {},
        onError: (code, message) => { prematureErrors.push({ code, message }) },
      },
    })
    fakePremature.emitClose(1000, 'eof-before-start')
    expect(prematureErrors).toHaveLength(1)
    expect(prematureErrors[0]?.code).toBe('VOICE_UPSTREAM_FAILED')

    const fakeStalled = createFakeUpstream()
    const timeoutErrors: Array<{ code: string; message: string }> = []
    await createParaformerSession({
      credentials,
      connectUpstream: async () => fakeStalled.socket,
      mode: 'hold',
      startTimeoutMs: 50,
      callbacks: {
        onReady: () => {},
        onInterim: () => {},
        onFinal: () => {},
        onEmpty: () => {},
        onError: (code, message) => { timeoutErrors.push({ code, message }) },
      },
    })
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(timeoutErrors).toEqual([{
      code: 'VOICE_UPSTREAM_TIMEOUT',
      message: 'Timed out waiting for Paraformer task-started',
    }])
    expect(fakeStalled.closed).toBe(true)
  })

  it('queues >128 KB audio and deferred commit before task-started, flushes cleanly, and emits zero-PHI telemetry', async () => {
    const validStart = voiceSttClientMessageSchema.parse({
      type: 'start',
      mode: 'hold',
      sampleRate: 16_000,
      traceId: 'tr_para_1',
      recordingId: 'rec_para_1',
    })
    expect(validStart).toMatchObject({ type: 'start', traceId: 'tr_para_1', recordingId: 'rec_para_1' })
    expect(() => voiceSttClientMessageSchema.parse({
      type: 'start',
      mode: 'hold',
      unexpectedField: true,
    })).toThrow()

    const fake = createFakeUpstream()
    const events: string[] = []
    const finals: string[] = []
    const errors: Array<{ code: string; message: string }> = []
    const telemetries: ParaformerSessionTelemetry[] = []

    fake.onClientText((payload) => {
      const parsed = JSON.parse(payload) as { header?: { action?: string } }
      if (parsed.header?.action) {
        events.push(`upstream:${parsed.header.action}`)
      }
      if (parsed.header?.action === 'finish-task') {
        fake.emitText({
          header: { event: 'result-generated' },
          payload: { output: { sentence: { text: '左耳疼三天', sentence_end: true } } },
        })
        fake.emitText({ header: { event: 'task-finished' } })
      }
    })

    const session = await createParaformerSession({
      credentials,
      connectUpstream: async () => fake.socket,
      mode: 'hold',
      startTimeoutMs: 5_000,
      finishTimeoutMs: 2_000,
      traceId: 'tr_para_1',
      recordingId: 'rec_para_1',
      onTelemetry: (telemetry) => {
        telemetries.push(telemetry)
      },
      callbacks: {
        onReady: () => { events.push('client:ready') },
        onInterim: () => {},
        onFinal: (text) => {
          finals.push(text)
          events.push('client:final')
        },
        onEmpty: () => { events.push('client:empty') },
        onError: (code, message) => { errors.push({ code, message }) },
      },
    })

    const frameCount = 64
    const frameBytes = VOICE_PCM_FRAME_BYTES // 64 * 3200 = 204,800 bytes (> 128 KB)
    for (let i = 0; i < frameCount; i += 1) {
      const frame = new Uint8Array(frameBytes)
      frame[0] = i & 0xff
      session.feedAudio(frame)
    }
    session.commit()

    // Ensure deferred commit before task-started does not fire a premature timeout
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(errors).toEqual([])
    expect(fake.sentBinary).toHaveLength(0)
    expect(events).toEqual(['upstream:run-task'])

    fake.emitText({ header: { event: 'task-started' } })
    const deadline = Date.now() + 1_000
    while ((finals.length === 0 || telemetries.length === 0) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    expect(errors).toEqual([])
    expect(finals).toEqual(['左耳疼三天'])
    const totalSentBytes = fake.sentBinary.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    expect(totalSentBytes).toBe(frameCount * frameBytes)
    expect(fake.sentBinary[0]?.[0]).toBe(0)
    expect(fake.sentBinary[63]?.[0]).toBe(63)
    expect(events).toEqual([
      'upstream:run-task',
      'client:ready',
      'upstream:finish-task',
      'client:final',
    ])

    const telemetry = telemetries[0]!
    expect(telemetry).toMatchObject({
      traceId: 'tr_para_1',
      recordingId: 'rec_para_1',
      audioFramesForwarded: frameCount,
      audioBytesForwarded: frameCount * frameBytes,
      closeReason: 'USER_RELEASED',
    })
    expect(typeof telemetry.taskStartedMs).toBe('number')
    expect(telemetry.taskStartedMs!).toBeGreaterThanOrEqual(0)
    expect(typeof telemetry.firstAudioSentMs).toBe('number')
    expect(telemetry.firstAudioSentMs!).toBeGreaterThanOrEqual(0)
    const serialized = JSON.stringify(telemetry)
    expect(serialized).not.toContain('左耳疼三天')
    expect(serialized).not.toContain(credentials.token)
  })
})

describe('Voice HTTP routes & authenticated /api/voice/stt WebSocket', () => {
  async function createSignedInRuntime(options?: {
    bailianToken?: string
    connectUpstream?: ConnectVoiceUpstream
    databasePath?: string
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'clinmesh-voice-test-'))
    tempDirectories.push(dir)
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-characters-minimum-0001',
      cursorSecret: 'test-cursor-secret-32-characters-minimum-01',
      databasePath: options?.databasePath ?? join(dir, 'clinmesh.sqlite'),
      demoPassword: 'ClinMesh-test-password-2026!',
      localProviders: { enabled: false },
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      ...(options?.bailianToken ? { voice: { bailianToken: options.bailianToken } } : {}),
      ...(options?.connectUpstream ? { voiceConnectUpstream: options.connectUpstream } : {}),
    })
    activeRuntimes.push(runtime)

    const signInResponse = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost',
      },
      body: JSON.stringify({
        email: 'doctor@demo.clinmesh.local',
        password: 'ClinMesh-test-password-2026!',
      }),
    })
    expect(signInResponse.status).toBe(200)
    const rawSetCookie = signInResponse.headers.get('set-cookie') ?? ''
    const cookie = rawSetCookie.split(';')[0] ?? ''
    expect(cookie.length).toBeGreaterThan(0)
    return { runtime, cookie }
  }

  it('serves /api/voice/config safely without leaking secrets and enforces auth on /api/voice/tts', async () => {
    const rawWav = makeSentinelWav(256)
    const seenTokens: string[] = []
    const connectUpstream: ConnectVoiceUpstream = async (creds) => {
      seenTokens.push(creds.token)
      const fakeTts = createFakeUpstream()
      fakeTts.onClientText((payload) => {
        if (payload.includes('"action":"run-task"')) {
          fakeTts.emitText({ header: { event: 'task-started' } })
          fakeTts.emitBinary(rawWav)
          fakeTts.emitText({ header: { event: 'task-finished' } })
        }
      })
      return fakeTts.socket
    }

    const { runtime, cookie } = await createSignedInRuntime({ connectUpstream })
    // Unauthenticated request rejected
    const unauth = await runtime.app.request('/api/voice/config')
    expect(unauth.status).toBe(401)

    // No token configured -> web-speech fallback
    const configRes = await runtime.app.request('/api/voice/config', {
      headers: { Cookie: cookie },
    })
    expect(configRes.status).toBe(200)
    const configData = voiceConfigResponseSchema.parse(await configRes.json())
    expect(configData.sttProvider).toBe('web-speech')
    expect(configData.ttsProvider).toBe('web-speech')
    expect(configData.bailianConfigured).toBe(false)

    // TTS without token returns 503 VOICE_PROVIDER_UNCONFIGURED
    const unconfiguredTts = await runtime.app.request('/api/voice/tts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        Origin: 'http://localhost',
      },
      body: JSON.stringify({ text: '测试语音' }),
    })
    expect(unconfiguredTts.status).toBe(503)
    const unconfiguredJson = await unconfiguredTts.json() as { error: { code: string } }
    expect(unconfiguredJson.error.code).toBe('VOICE_PROVIDER_UNCONFIGURED')

    // BYOK header enables Paraformer + Sambert and never echoes the token back
    const byokSecret = 'sk-byok-secret-never-leak-12345'
    const byokConfigRes = await runtime.app.request('/api/voice/config', {
      headers: {
        Cookie: cookie,
        [VOICE_RUNTIME_HEADERS.apiKey]: byokSecret,
      },
    })
    const byokConfigText = await byokConfigRes.text()
    expect(byokConfigText).not.toContain(byokSecret)
    const byokConfig = voiceConfigResponseSchema.parse(JSON.parse(byokConfigText))
    expect(byokConfig.sttProvider).toBe('paraformer-realtime-v2')
    expect(byokConfig.ttsProvider).toBe('sambert')
    expect(byokConfig.bailianConfigured).toBe(true)

    // BYOK TTS returns repaired audio/wav and auto-matched female voice header
    const ttsRes = await runtime.app.request('/api/voice/tts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        Origin: 'http://localhost',
        [VOICE_RUNTIME_HEADERS.apiKey]: byokSecret,
      },
      body: JSON.stringify({
        text: '医生您好，我今天有点头晕。',
        patientGender: 'female',
        patientBirthDate: '1988-06-12',
      }),
    })
    expect(ttsRes.status).toBe(200)
    expect(ttsRes.headers.get('content-type')).toBe('audio/wav')
    expect(ttsRes.headers.get('x-clinmesh-voice-model')).toBe('sambert-zhiyue-v1')
    const wavBytes = new Uint8Array(await ttsRes.arrayBuffer())
    const wavView = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength)
    expect(wavView.getUint32(4, true)).toBe(wavBytes.byteLength - 8)
    expect(wavView.getUint32(40, true)).toBe(256)
    expect(seenTokens).toEqual([byokSecret])
  })

  it('预问诊页面可使用受限的院内语音转写，必须绑定本次患者页面', async () => {
    const fake = createFakeUpstream()
    fake.onClientText(raw => {
      if (raw.includes('"action":"run-task"')) fake.emitText({ header: { event: 'task-started' } })
      if (raw.includes('"action":"finish-task"')) {
        fake.emitText({ header: { event: 'result-generated' }, payload: { output: { sentence: { text: '左耳', sentence_end: false } } } })
        fake.emitText({ header: { event: 'result-generated' }, payload: { output: { sentence: { text: '左耳嗡嗡响', sentence_end: true } } } })
        fake.emitText({ header: { event: 'task-finished' } })
      }
    })
    const tokens: string[] = []
    const { runtime, cookie: staffCookie } = await createSignedInRuntime({
      bailianToken: 'synthetic-voice-token',
      connectUpstream: async creds => {
        tokens.push(creds.token)
        if (tokens.length > 1) return fake.socket
        const tts = createFakeUpstream()
        tts.onClientText(raw => {
          if (!raw.includes('"action":"run-task"')) return
          tts.emitText({ header: { event: 'task-started' } })
          tts.emitBinary(makeSentinelWav(256))
          tts.emitText({ header: { event: 'task-finished' } })
        })
        return tts.socket
      },
    })
    const visit = await createRegisteredCase(runtime, 'ClinMesh-test-password-2026!')
    const issued = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST', headers: commandHeaders(visit.registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
    })
    const { entryToken } = issueEntryResponseSchema.parse(await issued.json())
    const exchanged = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ entryToken }),
    })
    const cookie = exchanged.headers.get('set-cookie')!.split(';')[0]!
    const page = exchanged.headers.get('x-patient-page')!
    const path = '/api/patient-channel/previsit/voice'
    const config = await runtime.app.request(path, { headers: { cookie, 'x-patient-page': page } })
    expect(config.status).toBe(200)
    expect(await config.json()).toEqual({ available: true })
    expect((await runtime.app.request(path, { headers: { cookie: staffCookie } })).ok).toBe(false)
    const read = (binding: string, extra = {}, origin = 'http://localhost') => runtime.app.request(path + '/tts', {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/json', 'x-patient-page': binding,
        [VOICE_RUNTIME_HEADERS.apiKey]: 'synthetic-ignored' },
      body: JSON.stringify({ text: '什么时候开始的？', ...extra }),
    })
    expect((await read('wrong-page')).ok).toBe(false)
    expect((await read(page, {}, 'https://untrusted.invalid')).ok).toBe(false)
    expect((await read(page, { rate: 2 })).status).toBe(400)
    const audio = await read(page)
    expect(audio.status).toBe(200)
    expect(audio.headers.get('content-type')).toBe('audio/wav')
    expect(audio.headers.get('cache-control')).toBe('no-store')
    expect(tokens).toEqual(['synthetic-voice-token'])
    const server = startServer({ app: runtime.app, hostname: '127.0.0.1', identity: runtime.identity, port: 0, voice: runtime.voice })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${path}`
    const open = (binding: string) => new WebSocket(url, ['cm-previsit-v1', binding], { headers: { Origin: 'http://localhost', Cookie: cookie } })
    try {
      const invalid = open('wrong-page')
      const status = await new Promise<number>((resolve, reject) => {
        invalid.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode ?? 0) })
        invalid.on('error', reject)
      })
      expect([401, 403]).toContain(status)
      const interims: string[] = []
      const run = (extra: Record<string, unknown>) => new Promise<VoiceSttServerMessage>((resolve, reject) => {
        const ws = open(page)
        ws.on('error', reject)
        ws.on('open', () => {
          expect(ws.protocol).toBe('cm-previsit-v1')
          expect(ws.protocol).not.toContain(page)
          ws.send(JSON.stringify({ type: 'start', mode: 'hold', ...extra }))
        })
        ws.on('message', data => {
          const m = voiceSttServerMessageSchema.parse(JSON.parse(String(data)))
          if (m.type === 'ready') {
            ws.send(new Uint8Array(640))
            ws.send(JSON.stringify({ type: 'commit' }))
          } else if (m.type === 'interim') {
            interims.push(m.text)
          } else {
            ws.close()
            resolve(m)
          }
        })
      })
      expect(await run({ apiKey: 'unsupported' })).toMatchObject({ type: 'error' })
      expect(fake.sentText).toEqual([])
      expect(await run({})).toEqual({ type: 'final', text: '左耳嗡嗡响' })
      expect(interims).toEqual(['左耳', '左耳嗡嗡响'])
      expect(fake.sentBinary).toHaveLength(1)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('syncs workbench Bailian BYOK credentials into previsit RAM without .env BAILIAN_TOKEN and preserves clear precedence', async () => {
    const upstreamCalls: Array<{ apiKey: string; workspace?: string | undefined }> = []
    let fake = createFakeUpstream()
    const connectUpstream: ConnectVoiceUpstream = async (credentials) => {
      upstreamCalls.push({
        apiKey: credentials.token,
        ...(credentials.workspace !== undefined ? { workspace: credentials.workspace } : {}),
      })
      fake = createFakeUpstream()
      fake.onClientText((raw) => {
        if (raw.includes('"action":"run-task"')) {
          fake.emitText({ header: { event: 'task-started' } })
          if (raw.includes('"model":"sambert')) {
            fake.emitBinary(makeSentinelWav(128))
            fake.emitText({ header: { event: 'task-finished' } })
          }
        }
        if (raw.includes('"action":"finish-task"')) {
          fake.emitText({ header: { event: 'result-generated' }, payload: { output: { sentence: { text: '耳鸣两天', sentence_end: true } } } })
          fake.emitText({ header: { event: 'task-finished' } })
        }
      })
      return fake.socket
    }

    const { runtime, cookie: staffCookie } = await createSignedInRuntime({ connectUpstream })
    const visit = await createRegisteredCase(runtime, 'ClinMesh-test-password-2026!')

    // 1. 签发预问诊二维码时携带工作台 Bailian BYOK 请求头（不依赖 .env BAILIAN_TOKEN）
    const issued = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: {
        ...commandHeaders(visit.registrarCookie),
        [VOICE_RUNTIME_HEADERS.apiKey]: 'sk-previsit-byok-voice-1',
        [VOICE_RUNTIME_HEADERS.workspace]: 'ws-previsit-1',
      },
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
    })
    expect(issued.status).toBe(200)
    const { entryToken } = issueEntryResponseSchema.parse(await issued.json())
    const exchanged = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ entryToken }),
    })
    expect(exchanged.status).toBe(200)
    const patientCookie = exchanged.headers.get('set-cookie')!.split(';')[0]!
    const page = exchanged.headers.get('x-patient-page')!

    const voiceConfigPath = '/api/patient-channel/previsit/voice'
    const config1 = await runtime.app.request(voiceConfigPath, {
      headers: { cookie: patientCookie, 'x-patient-page': page },
    })
    expect(config1.status).toBe(200)
    expect(await config1.json()).toEqual({ available: true })

    const server = startServer({ app: runtime.app, hostname: '127.0.0.1', identity: runtime.identity, port: 0, voice: runtime.voice })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${voiceConfigPath}`
    const runPrevisitDictation = (extra: Record<string, unknown> = {}) => new Promise<VoiceSttServerMessage>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, ['cm-previsit-v1', page], {
        headers: { Origin: 'http://localhost', Cookie: patientCookie },
      })
      ws.on('error', reject)
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'start', mode: 'hold', ...extra }))
      })
      ws.on('message', (data) => {
        const msg = voiceSttServerMessageSchema.parse(JSON.parse(String(data)))
        if (msg.type === 'ready') {
          ws.send(new Uint8Array(640))
          ws.send(JSON.stringify({ type: 'commit' }))
        } else if (msg.type !== 'interim') {
          ws.close()
          resolve(msg)
        }
      })
    })

    try {
      // 患者端自行传入凭据仍被严格拒绝，未传入时使用二维码绑定凭据
      expect(await runPrevisitDictation({ apiKey: 'sk-client-spoofed' })).toMatchObject({ type: 'error' })
      expect(await runPrevisitDictation()).toEqual({ type: 'final', text: '耳鸣两天' })
      expect(upstreamCalls).toEqual([{ apiKey: 'sk-previsit-byok-voice-1', workspace: 'ws-previsit-1' }])

      // 2. 通过 POST /api/voice/active 热切换百炼 Key -> 已签发会话无需重扫立即生效
      const switchRes = await runtime.app.request('/api/voice/active', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: staffCookie,
          Origin: 'http://localhost',
          [VOICE_RUNTIME_HEADERS.apiKey]: 'sk-previsit-byok-voice-2',
        },
        body: '{}',
      })
      expect(switchRes.status).toBe(200)
      expect(switchRes.headers.get('cache-control')).toBe('no-store')
      expect(syncActiveVoiceProviderResponseSchema.parse(await switchRes.json())).toEqual({
        synced: true,
        bailianConfigured: true,
        source: 'workspace-byok',
      })

      expect(await runPrevisitDictation()).toEqual({ type: 'final', text: '耳鸣两天' })
      expect(upstreamCalls).toEqual([
        { apiKey: 'sk-previsit-byok-voice-1', workspace: 'ws-previsit-1' },
        { apiKey: 'sk-previsit-byok-voice-2' },
      ])

      // 3. 清空工作台 Key 覆盖更早的 QR 绑定 -> 立即不可用并拒绝 WS 升级
      const clearRes = await runtime.app.request('/api/voice/active', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: staffCookie,
          Origin: 'http://localhost',
        },
        body: '{}',
      })
      expect(clearRes.status).toBe(200)
      expect(syncActiveVoiceProviderResponseSchema.parse(await clearRes.json())).toEqual({
        synced: true,
        bailianConfigured: false,
        source: 'unconfigured',
      })

      const configAfterClear = await runtime.app.request(voiceConfigPath, {
        headers: { cookie: patientCookie, 'x-patient-page': page },
      })
      expect(await configAfterClear.json()).toEqual({ available: false })

      const rejectedStatus = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, ['cm-previsit-v1', page], {
          headers: { Origin: 'http://localhost', Cookie: patientCookie },
        })
        ws.on('unexpected-response', (_req, res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        ws.on('error', reject)
      })
      expect(rejectedStatus).toBe(403)

      // 4. 工作台通过 POST /api/voice/tts（试听）成功使用 BYOK Key 后，自动热同步到内存供预问诊使用
      const ttsWarmRes = await runtime.app.request('/api/voice/tts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: staffCookie,
          Origin: 'http://localhost',
          [VOICE_RUNTIME_HEADERS.apiKey]: 'sk-previsit-byok-from-tts',
        },
        body: JSON.stringify({ text: '试听一段语音。' }),
      })
      expect(ttsWarmRes.status).toBe(200)

      const configAfterTts = await runtime.app.request(voiceConfigPath, {
        headers: { cookie: patientCookie, 'x-patient-page': page },
      })
      expect(await configAfterTts.json()).toEqual({ available: true })

      expect(await runPrevisitDictation()).toEqual({ type: 'final', text: '耳鸣两天' })
      expect(upstreamCalls.at(-1)).toEqual({ apiKey: 'sk-previsit-byok-from-tts' })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('buffers >128 KB pre-ready audio and early commit over previsit WS without truncation', async () => {
    let fake: FakeUpstreamController | undefined
    const connectUpstream: ConnectVoiceUpstream = async () => {
      await new Promise(resolve => setTimeout(resolve, 40))
      const created = createFakeUpstream()
      fake = created
      created.onClientText((raw) => {
        if (raw.includes('"action":"run-task"')) {
          created.emitText({ header: { event: 'task-started' } })
        }
        if (raw.includes('"action":"finish-task"')) {
          created.emitText({
            header: { event: 'result-generated' },
            payload: { output: { sentence: { text: '右耳鸣三天', sentence_end: true } } },
          })
          created.emitText({ header: { event: 'task-finished' } })
        }
      })
      return created.socket
    }

    const { runtime } = await createSignedInRuntime({ connectUpstream })
    const visit = await createRegisteredCase(runtime, 'ClinMesh-test-password-2026!')
    const issued = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: {
        ...commandHeaders(visit.registrarCookie),
        [VOICE_RUNTIME_HEADERS.apiKey]: 'sk-previsit-buffer-200kb',
      },
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
    })
    expect(issued.status).toBe(200)
    const { entryToken } = issueEntryResponseSchema.parse(await issued.json())
    const exchanged = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ entryToken }),
    })
    expect(exchanged.status).toBe(200)
    const patientCookie = exchanged.headers.get('set-cookie')!.split(';')[0]!
    const page = exchanged.headers.get('x-patient-page')!

    const server = startServer({ app: runtime.app, hostname: '127.0.0.1', identity: runtime.identity, port: 0, voice: runtime.voice })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/patient-channel/previsit/voice`

    try {
      const frameCount = 64
      const result = await new Promise<VoiceSttServerMessage>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, ['cm-previsit-v1', page], {
          headers: { Origin: 'http://localhost', Cookie: patientCookie },
        })
        ws.on('error', reject)
        ws.on('open', () => {
          ws.send(JSON.stringify({
            type: 'start',
            mode: 'hold',
            sampleRate: 16_000,
            traceId: 'tr_ws_200kb',
            recordingId: 'rec_ws_200kb',
          }))
          for (let i = 0; i < frameCount; i += 1) {
            const chunk = new Uint8Array(VOICE_PCM_FRAME_BYTES)
            chunk[0] = i & 0xff
            ws.send(chunk)
          }
          ws.send(JSON.stringify({ type: 'commit' }))
        })
        ws.on('message', (data) => {
          const msg = voiceSttServerMessageSchema.parse(JSON.parse(String(data)))
          if (msg.type === 'final' || msg.type === 'empty' || msg.type === 'error') {
            ws.close()
            resolve(msg)
          }
        })
      })

      expect(result).toEqual({ type: 'final', text: '右耳鸣三天' })
      expect(fake?.sentBinary).toHaveLength(frameCount)
      const forwardedBytes = fake?.sentBinary.reduce((sum, chunk) => sum + chunk.byteLength, 0) ?? 0
      expect(forwardedBytes).toBe(frameCount * VOICE_PCM_FRAME_BYTES)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('encrypts workspace & QR voice BYOK bindings in .previsit-voice.enc across restarts while honoring expiry and explicit clear', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clinmesh-voice-bindings-'))
    tempDirectories.push(dir)
    const databasePath = join(dir, 'test.sqlite')
    const encFile = `${databasePath}.previsit-voice.enc`
    const authSecret = 'test-auth-secret-with-at-least-32-characters'
    let nowMs = Date.parse('2026-12-17T08:00:00Z')
    const openService = (secret = authSecret) => new VoiceService({
      now: () => new Date(nowMs),
      previsitStorage: { databasePath, authSecret: secret },
    })

    const first = openService()
    expect(first.syncWorkspaceVoiceOverrides('ws-a', { apiKey: 'sk-persist-secret-1', workspace: 'dash-a' })).toEqual({
      synced: true,
      bailianConfigured: true,
      source: 'workspace-byok',
    })
    expect(first.syncWorkspaceVoiceOverrides('ws-b', { apiKey: 'sk-persist-secret-2' })).toEqual({
      synced: true,
      bailianConfigured: true,
      source: 'workspace-byok',
    })
    expect(first.bindPrevisitVoiceOverrides(
      'ws-a',
      'sess-active',
      new Date(nowMs + 5_000).toISOString(),
      { apiKey: 'sk-persist-session-secret' },
      new Date(nowMs).toISOString(),
    )).toBe(true)
    expect(first.bindPrevisitVoiceOverrides(
      'ws-a',
      'sess-removed',
      new Date(nowMs + 5_000).toISOString(),
      { apiKey: 'sk-persist-removed-secret' },
      new Date(nowMs).toISOString(),
    )).toBe(true)
    first.clearPrevisitVoiceSession('sess-removed')
    first.close()

    const rawEncrypted = readFileSync(encFile)
    expect(rawEncrypted.includes('sk-persist-secret-1')).toBe(false)
    expect(rawEncrypted.includes('sk-persist-session-secret')).toBe(false)
    if (process.platform !== 'win32') {
      expect(statSync(encFile).mode & 0o777).toBe(0o600)
    }

    // Reopen simulates server / tsx-watch reload: both workspace & valid session keys restore automatically
    const reopened = openService()
    expect(reopened.resolvePrevisitVoiceOverrides('ws-a', 'sess-active')).toEqual({ apiKey: 'sk-persist-session-secret' })
    expect(reopened.resolvePrevisitVoiceOverrides('ws-b', 'sess-active')).toEqual({ apiKey: 'sk-persist-secret-2' })
    expect(reopened.resolvePrevisitVoiceOverrides('ws-a', 'sess-removed')).toEqual({ apiKey: 'sk-persist-secret-1', workspace: 'dash-a' })

    // Once session expires, ws-a falls back cleanly to workspace binding
    nowMs += 5_100
    expect(reopened.resolvePrevisitVoiceOverrides('ws-a', 'sess-active')).toEqual({ apiKey: 'sk-persist-secret-1', workspace: 'dash-a' })

    // Explicit clear persists across restarts and blocks stale background restore tabs
    expect(reopened.syncWorkspaceVoiceOverrides('ws-a')).toEqual({
      synced: true,
      bailianConfigured: false,
      source: 'unconfigured',
    })
    reopened.close()

    const afterClear = openService()
    expect(afterClear.syncWorkspaceVoiceOverrides('ws-a', { apiKey: 'sk-stale-tab-key' }, { restore: true })).toEqual({
      synced: false,
      bailianConfigured: false,
      source: 'unconfigured',
    })
    expect(afterClear.isPrevisitVoiceAvailable('ws-a', 'sess-active')).toBe(false)
    expect(afterClear.resolvePrevisitVoiceOverrides('ws-b')).toEqual({ apiKey: 'sk-persist-secret-2' })
    afterClear.close()

    // Wrong authSecret or tampered ciphertext must fail cleanly without exposing secret content
    expect(() => openService('wrong-auth-secret-with-at-least-32-characters')).toThrow('无法解密')
    const tampered = readFileSync(encFile)
    tampered[0] = tampered[0]! ^ 1
    writeFileSync(encFile, tampered)
    expect(() => new PrevisitVoiceBindings({ databasePath, authSecret })).toThrow('无法解密')
  })

  it('never writes .previsit-voice.enc to disk for :memory: databases and blocks mismatched restore scope with 403', async () => {
    const strayEnc = join(process.cwd(), ':memory:.previsit-voice.enc')
    expect(existsSync(strayEnc)).toBe(false)
    const memBindings = new PrevisitVoiceBindings({
      databasePath: ':memory:',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
    })
    memBindings.setWorkspace('ws-mem', { apiKey: 'sk-mem-key' })
    expect(existsSync(strayEnc)).toBe(false)

    const { runtime, cookie } = await createSignedInRuntime({ databasePath: ':memory:' })
    const okSyncRes = await runtime.app.request('/api/voice/active', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        Origin: 'http://localhost',
        [VOICE_RUNTIME_HEADERS.apiKey]: 'sk-mem-sync-key',
      },
      body: '{}',
    })
    expect(okSyncRes.status).toBe(200)
    expect(existsSync(strayEnc)).toBe(false)

    const mismatchUserRes = await runtime.app.request('/api/voice/active', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        Origin: 'http://localhost',
        [VOICE_RUNTIME_HEADERS.apiKey]: 'sk-cross-account-stale',
        'x-clinmesh-voice-restore': '1',
        'x-clinmesh-restore-workspace': 'workspace-demo',
        'x-clinmesh-restore-user': 'other-user-id',
      },
      body: '{}',
    })
    expect(mismatchUserRes.status).toBe(403)
    expect(existsSync(strayEnc)).toBe(false)
  })

  it('authenticates /api/voice/stt WebSocket upgrades and streams PCM16 -> Paraformer transcripts', async () => {
    const fakeStt = createFakeUpstream()
    fakeStt.onClientText((payload) => {
      if (payload.includes('"action":"run-task"')) {
        fakeStt.emitText({ header: { event: 'task-started' } })
      } else if (payload.includes('"action":"finish-task"')) {
        fakeStt.emitText({ header: { event: 'task-finished' } })
      }
    })
    const connectUpstream: ConnectVoiceUpstream = async () => fakeStt.socket

    const { runtime, cookie } = await createSignedInRuntime({
      bailianToken: 'server-bailian-token-xyz',
      connectUpstream,
    })
    const server = startServer({
      app: runtime.app,
      hostname: '127.0.0.1',
      identity: runtime.identity,
      port: 0,
      voice: runtime.voice,
    })

    await new Promise<void>(resolve => server.once('listening', () => resolve()))
    const address = server.address() as AddressInfo
    const wsUrl = `ws://127.0.0.1:${address.port}/api/voice/stt`

    try {
      // 1. Reject unauthenticated upgrade
      const unauthStatus = await new Promise<number>((resolve) => {
        const client = new WebSocket(wsUrl, {
          headers: { Origin: 'http://localhost' },
        })
        client.once('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0)
          client.terminate()
        })
        client.once('error', () => resolve(401))
      })
      expect(unauthStatus).toBe(401)

      // 2. Authenticated upgrade with trusted Origin succeeds and relays events
      const received: VoiceSttServerMessage[] = []
      await new Promise<void>((resolve, reject) => {
        const client = new WebSocket(wsUrl, {
          headers: {
            Cookie: cookie,
            Origin: 'http://localhost',
          },
        })
        client.once('error', reject)
        client.once('open', () => {
          client.send(JSON.stringify({ type: 'start', mode: 'hold', sampleRate: 16_000 }))
        })
        client.on('message', (data) => {
          const parsed = voiceSttServerMessageSchema.parse(JSON.parse(String(data)))
          received.push(parsed)
          if (parsed.type === 'ready') {
            client.send(new Uint8Array([10, 20, 30, 40]), { binary: true })
            setTimeout(() => {
              fakeStt.emitText({
                header: { event: 'result-generated' },
                payload: { output: { sentence: { text: '胸闷持续两天', sentence_end: true } } },
              })
              client.send(JSON.stringify({ type: 'commit' }))
            }, 20)
          } else if (parsed.type === 'final') {
            client.close()
            resolve()
          }
        })
      })

      expect(received.map(item => item.type)).toEqual(['ready', 'interim', 'final'])
      expect(received[2]).toEqual({ type: 'final', text: '胸闷持续两天' })
      expect(fakeStt.sentBinary.length).toBeGreaterThanOrEqual(1)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('keeps server Bailian credentials pinned to server workspace and ignores invalid host-injection workspaces', () => {
    const serverCreds = resolveBailianCredentials(
      { bailianToken: 'server-secret-token', bailianWorkspace: 'ws-trusted-1' },
      { workspace: 'attacker.example#' },
    )
    expect(serverCreds).toEqual({
      token: 'server-secret-token',
      wsUrl: 'wss://ws-trusted-1.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference',
      workspace: 'ws-trusted-1',
      source: 'server',
    })

    const byokInjected = resolveBailianCredentials(
      undefined,
      { apiKey: 'byok-token', workspace: 'attacker.example#' },
    )
    expect(byokInjected).toEqual({
      token: 'byok-token',
      wsUrl: DEFAULT_DASHSCOPE_WS_URL,
      source: 'byok',
    })
  })

  it('flushes trailing continuous Paraformer transcripts cleanly on client stop without dropping them', async () => {
    const fakeStt = createFakeUpstream()
    fakeStt.onClientText((payload) => {
      if (payload.includes('"action":"run-task"')) {
        fakeStt.emitText({ header: { event: 'task-started' } })
      } else if (payload.includes('"action":"finish-task"')) {
        // Upstream flushes one finalized sentence and then completes the task
        fakeStt.emitText({
          header: { event: 'result-generated' },
          payload: { output: { sentence: { text: '完善心电图检查', sentence_end: true } } },
        })
        fakeStt.emitText({ header: { event: 'task-finished' } })
      }
    })

    const { runtime, cookie } = await createSignedInRuntime({
      bailianToken: 'server-bailian-token-stop-test',
      connectUpstream: async () => fakeStt.socket,
    })
    const server = startServer({
      app: runtime.app,
      hostname: '127.0.0.1',
      identity: runtime.identity,
      port: 0,
      voice: runtime.voice,
    })

    await new Promise<void>(resolve => server.once('listening', () => resolve()))
    const address = server.address() as AddressInfo
    const wsUrl = `ws://127.0.0.1:${address.port}/api/voice/stt`

    try {
      const received: VoiceSttServerMessage[] = []
      await new Promise<void>((resolve, reject) => {
        const client = new WebSocket(wsUrl, {
          headers: {
            Cookie: cookie,
            Origin: 'http://localhost',
          },
        })
        client.once('error', reject)
        client.once('open', () => {
          client.send(JSON.stringify({ type: 'start', mode: 'continuous', sampleRate: 16_000 }))
        })
        client.on('message', (data) => {
          const parsed = voiceSttServerMessageSchema.parse(JSON.parse(String(data)))
          received.push(parsed)
          if (parsed.type === 'ready') {
            fakeStt.emitText({
              header: { event: 'result-generated' },
              payload: { output: { sentence: { text: '完善心电图', sentence_end: false } } },
            })
            client.send(JSON.stringify({ type: 'stop' }))
          } else if (parsed.type === 'empty') {
            client.close()
            resolve()
          }
        })
      })

      expect(received).toEqual([
        { type: 'ready', provider: 'paraformer-realtime-v2', mode: 'continuous' },
        { type: 'interim', text: '完善心电图' },
        { type: 'final', text: '完善心电图检查' },
        { type: 'empty' },
      ])
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

})

describe('Voice concurrency & tiered rate-limit guardrails (#627)', () => {
  async function createRuntimeWithLimits(options?: {
    bailianToken?: string
    connectUpstream?: ConnectVoiceUpstream
    voiceLimits?: Partial<VoiceRateLimitConfig>
    now?: () => Date
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'clinmesh-voice-limit-test-'))
    tempDirectories.push(dir)
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-characters-minimum-0001',
      cursorSecret: 'test-cursor-secret-32-characters-minimum-01',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: 'ClinMesh-test-password-2026!',
      localProviders: { enabled: false },
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      ...(options?.bailianToken ? { voice: { bailianToken: options.bailianToken } } : {}),
      ...(options?.voiceLimits ? { voiceLimits: options.voiceLimits } : {}),
      ...(options?.connectUpstream ? { voiceConnectUpstream: options.connectUpstream } : {}),
      ...(options?.now ? { now: options.now } : {}),
    })
    activeRuntimes.push(runtime)
    return runtime
  }

  async function signInAs(
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    email: string,
  ): Promise<string> {
    const res = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost',
      },
      body: JSON.stringify({
        email,
        password: 'ClinMesh-test-password-2026!',
      }),
    })
    expect(res.status).toBe(200)
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    expect(cookie.length).toBeGreaterThan(0)
    return cookie
  }

  type WsUpgradeOutcome =
    | { ok: true; ws: WebSocket }
    | { ok: false; status: number; retryAfter: string | undefined; body: unknown }

  function connectWsOrReject(
    wsUrl: string,
    cookie: string,
  ): Promise<WsUpgradeOutcome> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: {
          Cookie: cookie,
          Origin: 'http://localhost',
        },
      })
      let settled = false
      ws.once('open', () => {
        if (settled) return
        settled = true
        resolve({ ok: true, ws })
      })
      ws.once('unexpected-response', (_req, res) => {
        if (settled) return
        settled = true
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
        res.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let body: unknown = text
          try { body = JSON.parse(text) } catch { /* leave as text */ }
          const rawRetry = res.headers['retry-after']
          const retryAfter = Array.isArray(rawRetry) ? rawRetry[0] : rawRetry
          resolve({
            ok: false,
            status: res.statusCode ?? 0,
            retryAfter,
            body,
          })
        })
      })
      ws.once('error', (error) => {
        if (settled) return
        settled = true
        reject(error)
      })
    })
  }

  async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`)
      }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  it('mounts voiceLimits unconditionally on ServerConfig even in BYOK-only deployments without server DashScope tokens', () => {
    const baseEnv = {
      CLINMESH_AUTH_SECRET: 'auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: '/var/lib/clinmesh/clinmesh.sqlite',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
    }
    const defaultConfig = readServerConfig(baseEnv, '/clinmesh-voice-config-isolated')
    expect(defaultConfig.voice).toBeUndefined()
    expect(defaultConfig.voiceLimits).toEqual(DEFAULT_VOICE_RATE_LIMIT_CONFIG)

    const overriddenConfig = readServerConfig({
      ...baseEnv,
      CLINMESH_VOICE_STT_MAX_CONCURRENT_PER_USER: '3',
      CLINMESH_VOICE_STT_MAX_CONCURRENT_GLOBAL: '24',
      CLINMESH_VOICE_STT_IDLE_TIMEOUT_MS: '45000',
      CLINMESH_VOICE_STT_MAX_CONTROL_PER_MIN: '40',
      CLINMESH_VOICE_STT_CONTROL_BURST: '12',
      CLINMESH_VOICE_STT_MAX_AUDIO_BYTES_PER_SEC: '128000',
      CLINMESH_VOICE_STT_AUDIO_BURST_BYTES: '300000',
      CLINMESH_VOICE_STT_MAX_AUDIO_FRAMES_PER_SEC: '90',
      CLINMESH_VOICE_STT_AUDIO_BURST_FRAMES: '140',
      CLINMESH_VOICE_TTS_MAX_CONCURRENT_PER_USER: '4',
      CLINMESH_VOICE_TTS_MAX_CONCURRENT_GLOBAL: '20',
      CLINMESH_VOICE_TTS_MAX_REQUESTS_PER_MIN_PER_USER: '50',
      CLINMESH_VOICE_TTS_MAX_REQUESTS_PER_MIN_GLOBAL: '200',
    }, '/clinmesh-voice-config-isolated')
    expect(overriddenConfig.voice).toBeUndefined()
    expect(overriddenConfig.voiceLimits).toEqual({
      sttMaxConcurrentPerUser: 3,
      sttMaxConcurrentGlobal: 24,
      sttIdleTimeoutMs: 45_000,
      sttMaxControlPerMin: 40,
      sttControlBurst: 12,
      sttMaxAudioBytesPerSec: 128_000,
      sttAudioBurstBytes: 300_000,
      sttMaxAudioFramesPerSec: 90,
      sttAudioBurstFrames: 140,
      ttsMaxConcurrentPerUser: 4,
      ttsMaxConcurrentGlobal: 20,
      ttsMaxRequestsPerMinPerUser: 50,
      ttsMaxRequestsPerMinGlobal: 200,
    })

    expect(() => readServerConfig({
      ...baseEnv,
      CLINMESH_VOICE_STT_MAX_CONCURRENT_PER_USER: '0',
    })).toThrow()
    expect(() => readServerConfig({
      ...baseEnv,
      CLINMESH_VOICE_TTS_MAX_REQUESTS_PER_MIN_PER_USER: '-5',
    })).toThrow()
  })

  it('allows sustained 16kHz PCM16 streams (AudioWorklet + 48kHz/96kHz ScriptProcessorNode) with zero false positives and rejects floods deterministically', () => {
    let nowMs = 1_000_000
    const limiter = new VoiceRateLimiter({ now: () => nowMs })

    // 1. AudioWorklet cadence: 1600 samples = 3200 bytes every 100ms (10 fps, 32 KB/s) for 60s
    const workletAttempt = limiter.acquireSttConnection('actor-worklet')
    expect(workletAttempt.allowed).toBe(true)
    if (!workletAttempt.allowed) return
    for (let i = 0; i < 600; i += 1) {
      expect(workletAttempt.lease.consumeAudio(3_200)).toEqual({ allowed: true })
      nowMs += 100
    }
    workletAttempt.lease.release()
    // Double release is strictly idempotent and never drops below 0
    workletAttempt.lease.release()
    expect(limiter.activeSttGlobal).toBe(0)
    expect(limiter.activeSttForUser('actor-worklet')).toBe(0)

    // 2. ScriptProcessorNode @ 48kHz (bufferSize=2048 -> ~23.4375 fps, ~1366 bytes/frame, ~32 KB/s) for 60s
    const sp48Attempt = limiter.acquireSttConnection('actor-sp48')
    expect(sp48Attempt.allowed).toBe(true)
    if (!sp48Attempt.allowed) return
    const sp48IntervalMs = (2048 / 48_000) * 1_000
    for (let i = 0; i < 1_400; i += 1) {
      expect(sp48Attempt.lease.consumeAudio(1_366)).toEqual({ allowed: true })
      nowMs += sp48IntervalMs
    }
    sp48Attempt.lease.release()

    // 3. ScriptProcessorNode @ 96kHz (bufferSize=2048 -> ~46.875 fps, ~682 bytes/frame, ~32 KB/s) for 60s
    const sp96Attempt = limiter.acquireSttConnection('actor-sp96')
    expect(sp96Attempt.allowed).toBe(true)
    if (!sp96Attempt.allowed) return
    const sp96IntervalMs = (2048 / 96_000) * 1_000
    for (let i = 0; i < 2_800; i += 1) {
      expect(sp96Attempt.lease.consumeAudio(682)).toEqual({ allowed: true })
      nowMs += sp96IntervalMs
    }
    sp96Attempt.lease.release()

    // 4. Bandwidth flood (sending 64 KB bursts at t=0 quickly exceeds 256 KB burst)
    const bwFloodAttempt = limiter.acquireSttConnection('actor-bw-flood')
    expect(bwFloodAttempt.allowed).toBe(true)
    if (!bwFloodAttempt.allowed) return
    for (let i = 0; i < 4; i += 1) {
      expect(bwFloodAttempt.lease.consumeAudio(64_000)).toEqual({ allowed: true })
    }
    const bwDenied = bwFloodAttempt.lease.consumeAudio(64_000)
    expect(bwDenied.allowed).toBe(false)
    if (!bwDenied.allowed) {
      expect(bwDenied.reason).toBe('rate-limit')
      expect(bwDenied.retryAfterSec).toBeGreaterThanOrEqual(1)
    }
    bwFloodAttempt.lease.release()

    // 5. Frame-rate flood (sending tiny 8-byte frames at t=0 exceeds 120-frame burst)
    const fpsFloodAttempt = limiter.acquireSttConnection('actor-fps-flood')
    expect(fpsFloodAttempt.allowed).toBe(true)
    if (!fpsFloodAttempt.allowed) return
    for (let i = 0; i < 120; i += 1) {
      expect(fpsFloodAttempt.lease.consumeAudio(8)).toEqual({ allowed: true })
    }
    const fpsDenied = fpsFloodAttempt.lease.consumeAudio(8)
    expect(fpsDenied.allowed).toBe(false)
    if (!fpsDenied.allowed) {
      expect(fpsDenied.reason).toBe('rate-limit')
      expect(fpsDenied.retryAfterSec).toBeGreaterThanOrEqual(1)
    }
    fpsFloodAttempt.lease.release()
    expect(limiter.activeSttGlobal).toBe(0)
  })

  it('enforces /api/voice/stt per-user & global concurrency (429 + Retry-After) in BYOK-only mode and releases slots on abrupt drop', async () => {
    // BYOK-only runtime: NO server bailianToken configured
    const runtime = await createRuntimeWithLimits({
      voiceLimits: {
        sttMaxConcurrentPerUser: 2,
        sttMaxConcurrentGlobal: 3,
      },
    })
    const doctorCookie = await signInAs(runtime, 'doctor@demo.clinmesh.local')
    const adminCookie = await signInAs(runtime, 'admin@demo.clinmesh.local')
    const registrarCookie = await signInAs(runtime, 'registrar@demo.clinmesh.local')

    const server = startServer({
      app: runtime.app,
      hostname: '127.0.0.1',
      identity: runtime.identity,
      port: 0,
      voice: runtime.voice,
    })
    await new Promise<void>(resolve => server.once('listening', () => resolve()))
    const address = server.address() as AddressInfo
    const wsUrl = `ws://127.0.0.1:${address.port}/api/voice/stt`
    const opened: WebSocket[] = []

    try {
      // Doctor opens 2 concurrent STT sockets (reaches per-user limit of 2)
      const c1 = await connectWsOrReject(wsUrl, doctorCookie)
      const c2 = await connectWsOrReject(wsUrl, doctorCookie)
      expect(c1.ok).toBe(true)
      expect(c2.ok).toBe(true)
      if (c1.ok) opened.push(c1.ws)
      if (c2.ok) opened.push(c2.ws)
      expect(runtime.voice!.limiter!.activeSttGlobal).toBe(2)

      // 3rd connection for same doctor is rejected with HTTP 429 + Retry-After + JSON error envelope
      const c3 = await connectWsOrReject(wsUrl, doctorCookie)
      expect(c3.ok).toBe(false)
      if (!c3.ok) {
        expect(c3.status).toBe(429)
        expect(c3.retryAfter).toBe('1')
        expect(c3.body).toMatchObject({
          error: {
            code: 'VOICE_CONCURRENCY_LIMIT',
            message: expect.any(String),
          },
        })
      }

      // Different user (admin) can still connect (global count becomes 3 / 3)
      const adminConn = await connectWsOrReject(wsUrl, adminCookie)
      expect(adminConn.ok).toBe(true)
      if (adminConn.ok) opened.push(adminConn.ws)
      expect(runtime.voice!.limiter!.activeSttGlobal).toBe(3)

      // 3rd user (registrar) hits global concurrency limit (3 / 3) -> 429 + Retry-After
      const registrarConn = await connectWsOrReject(wsUrl, registrarCookie)
      expect(registrarConn.ok).toBe(false)
      if (!registrarConn.ok) {
        expect(registrarConn.status).toBe(429)
        expect(registrarConn.retryAfter).toBe('1')
        expect(registrarConn.body).toMatchObject({
          error: {
            code: 'VOICE_CONCURRENCY_LIMIT',
            message: expect.any(String),
          },
        })
      }

      // Abruptly terminate all sockets (simulates TCP drop without clean WS close)
      for (const ws of opened.splice(0)) {
        ws.terminate()
      }
      await waitForCondition(() => runtime.voice!.limiter!.activeSttGlobal === 0)
      expect(runtime.voice!.limiter!.activeSttGlobal).toBe(0)
      expect(runtime.voice!.limiter!.activeSttForUser('actor-outpatient-doctor')).toBe(0)

      // Subsequent connection from doctor succeeds cleanly after slot release
      const recovered = await connectWsOrReject(wsUrl, doctorCookie)
      expect(recovered.ok).toBe(true)
      if (recovered.ok) {
        recovered.ws.close()
      }
      await waitForCondition(() => runtime.voice!.limiter!.activeSttGlobal === 0)
    } finally {
      for (const ws of opened) {
        try { ws.terminate() } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('closes silent /api/voice/stt connections on idle timeout and frees their concurrency slot', async () => {
    const runtime = await createRuntimeWithLimits({
      voiceLimits: {
        sttMaxConcurrentPerUser: 1,
        sttIdleTimeoutMs: 120,
      },
    })
    const doctorCookie = await signInAs(runtime, 'doctor@demo.clinmesh.local')
    const server = startServer({
      app: runtime.app,
      hostname: '127.0.0.1',
      identity: runtime.identity,
      port: 0,
      voice: runtime.voice,
    })
    await new Promise<void>(resolve => server.once('listening', () => resolve()))
    const address = server.address() as AddressInfo
    const wsUrl = `ws://127.0.0.1:${address.port}/api/voice/stt`

    try {
      const conn = await connectWsOrReject(wsUrl, doctorCookie)
      expect(conn.ok).toBe(true)
      if (!conn.ok) return

      const result = await new Promise<{ messages: VoiceSttServerMessage[]; closeCode: number }>((resolve) => {
        const messages: VoiceSttServerMessage[] = []
        conn.ws.on('message', (data) => {
          messages.push(voiceSttServerMessageSchema.parse(JSON.parse(String(data))))
        })
        conn.ws.once('close', (code) => {
          resolve({ messages, closeCode: code })
        })
      })

      expect(result.messages).toEqual([
        {
          type: 'error',
          code: 'VOICE_IDLE_TIMEOUT',
          message: expect.stringMatching(/inactivity/i),
        },
      ])
      expect(result.closeCode).toBe(4008)
      await waitForCondition(() => runtime.voice!.limiter!.activeSttGlobal === 0)

      // Slot is freed so the same user can immediately reconnect
      const next = await connectWsOrReject(wsUrl, doctorCookie)
      expect(next.ok).toBe(true)
      if (next.ok) next.ws.close()
      await waitForCondition(() => runtime.voice!.limiter!.activeSttGlobal === 0)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('rejects and closes /api/voice/stt connections on JSON control floods (aborting in-flight handshakes) and binary audio floods', async () => {
    const observedSignals: AbortSignal[] = []
    const slowConnectUpstream: ConnectVoiceUpstream = async (_creds, signal) => {
      if (signal !== undefined) observedSignals.push(signal)
      return await new Promise<VoiceUpstreamSocket>((_resolve, reject) => {
        const onAbort = () => {
          reject(new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled'))
        }
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    const runtime = await createRuntimeWithLimits({
      connectUpstream: slowConnectUpstream,
      voiceLimits: {
        sttControlBurst: 3,
        sttMaxControlPerMin: 6,
        sttAudioBurstBytes: 8_192,
        sttMaxAudioBytesPerSec: 4_096,
        sttAudioBurstFrames: 4,
        sttMaxAudioFramesPerSec: 4,
      },
    })
    const doctorCookie = await signInAs(runtime, 'doctor@demo.clinmesh.local')
    const adminCookie = await signInAs(runtime, 'admin@demo.clinmesh.local')
    const registrarCookie = await signInAs(runtime, 'registrar@demo.clinmesh.local')

    const server = startServer({
      app: runtime.app,
      hostname: '127.0.0.1',
      identity: runtime.identity,
      port: 0,
      voice: runtime.voice,
    })
    await new Promise<void>(resolve => server.once('listening', () => resolve()))
    const address = server.address() as AddressInfo
    const wsUrl = `ws://127.0.0.1:${address.port}/api/voice/stt`

    try {
      // 1. Control frame flood (`start` spam) -> rejected on 4th frame, closed with 1008, and previous in-flight handshakes aborted
      const controlConn = await connectWsOrReject(wsUrl, doctorCookie)
      expect(controlConn.ok).toBe(true)
      if (!controlConn.ok) return
      const controlClose = new Promise<{ messages: VoiceSttServerMessage[]; closeCode: number }>((resolve) => {
        const messages: VoiceSttServerMessage[] = []
        controlConn.ws.on('message', (data) => {
          messages.push(voiceSttServerMessageSchema.parse(JSON.parse(String(data))))
        })
        controlConn.ws.once('close', (code) => resolve({ messages, closeCode: code }))
      })
      for (let i = 0; i < 4; i += 1) {
        controlConn.ws.send(JSON.stringify({
          type: 'start',
          mode: 'hold',
          sampleRate: 16_000,
          apiKey: 'sk-byok-control-flood-test',
        }))
      }
      const controlResult = await controlClose
      expect(controlResult.closeCode).toBe(1008)
      expect(controlResult.messages.some(m => m.type === 'error' && m.code === 'VOICE_RATE_LIMITED')).toBe(true)
      expect(observedSignals.length).toBe(3)
      expect(observedSignals.every(s => s.aborted)).toBe(true)
      await waitForCondition(() => runtime.voice!.limiter!.activeSttGlobal === 0)

      // 2. Binary audio bandwidth flood (3 x 4096 bytes > 8192 burst) -> closed with 1008
      const bwConn = await connectWsOrReject(wsUrl, adminCookie)
      expect(bwConn.ok).toBe(true)
      if (!bwConn.ok) return
      const bwClose = new Promise<{ messages: VoiceSttServerMessage[]; closeCode: number }>((resolve) => {
        const messages: VoiceSttServerMessage[] = []
        bwConn.ws.on('message', (data) => {
          messages.push(voiceSttServerMessageSchema.parse(JSON.parse(String(data))))
        })
        bwConn.ws.once('close', (code) => resolve({ messages, closeCode: code }))
      })
      const chunk4k = new Uint8Array(4_096)
      bwConn.ws.send(chunk4k, { binary: true })
      bwConn.ws.send(chunk4k, { binary: true })
      bwConn.ws.send(chunk4k, { binary: true })
      const bwResult = await bwClose
      expect(bwResult.closeCode).toBe(1008)
      expect(bwResult.messages).toContainEqual({
        type: 'error',
        code: 'VOICE_RATE_LIMITED',
        message: expect.stringMatching(/bandwidth/i),
      })
      await waitForCondition(() => runtime.voice!.limiter!.activeSttGlobal === 0)

      // 3. Binary audio frame-rate flood (5 x 16 bytes > 4-frame burst) -> closed with 1008
      const fpsConn = await connectWsOrReject(wsUrl, registrarCookie)
      expect(fpsConn.ok).toBe(true)
      if (!fpsConn.ok) return
      const fpsClose = new Promise<{ messages: VoiceSttServerMessage[]; closeCode: number }>((resolve) => {
        const messages: VoiceSttServerMessage[] = []
        fpsConn.ws.on('message', (data) => {
          messages.push(voiceSttServerMessageSchema.parse(JSON.parse(String(data))))
        })
        fpsConn.ws.once('close', (code) => resolve({ messages, closeCode: code }))
      })
      const tinyChunk = new Uint8Array(16)
      for (let i = 0; i < 5; i += 1) {
        fpsConn.ws.send(tinyChunk, { binary: true })
      }
      const fpsResult = await fpsClose
      expect(fpsResult.closeCode).toBe(1008)
      expect(fpsResult.messages).toContainEqual({
        type: 'error',
        code: 'VOICE_RATE_LIMITED',
        message: expect.stringMatching(/frame rate/i),
      })
      await waitForCondition(() => runtime.voice!.limiter!.activeSttGlobal === 0)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('enforces POST /api/voice/tts per-user & global concurrency (429 + Retry-After + error envelope) in BYOK-only mode and releases slots on error', async () => {
    const rawWav = makeSentinelWav(256)
    const pendingResolvers: Array<(fail?: boolean) => void> = []
    const connectUpstream: ConnectVoiceUpstream = async () => {
      const fakeTts = createFakeUpstream()
      fakeTts.onClientText((payload) => {
        if (payload.includes('"action":"run-task"')) {
          pendingResolvers.push((fail = false) => {
            if (fail) {
              fakeTts.emitText({
                header: { event: 'task-failed', error_code: 'UPSTREAM_ERR', error_message: 'Synthetic upstream failure' },
              })
              return
            }
            fakeTts.emitText({ header: { event: 'task-started' } })
            fakeTts.emitBinary(rawWav)
            fakeTts.emitText({ header: { event: 'task-finished' } })
          })
        }
      })
      return fakeTts.socket
    }

    // BYOK-only runtime (no server bailianToken)
    const runtime = await createRuntimeWithLimits({
      connectUpstream,
      voiceLimits: {
        ttsMaxConcurrentPerUser: 2,
        ttsMaxConcurrentGlobal: 3,
      },
    })
    const doctorCookie = await signInAs(runtime, 'doctor@demo.clinmesh.local')
    const adminCookie = await signInAs(runtime, 'admin@demo.clinmesh.local')
    const registrarCookie = await signInAs(runtime, 'registrar@demo.clinmesh.local')

    const callTts = (cookie: string, text: string) => runtime.app.request('/api/voice/tts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        Origin: 'http://localhost',
        [VOICE_RUNTIME_HEADERS.apiKey]: 'sk-byok-tts-limit-test',
      },
      body: JSON.stringify({ text }),
    })

    // 2 concurrent requests for the same doctor are allowed (fast interrupt() + speak())
    const req1 = callTts(doctorCookie, '第一句合成')
    await waitForCondition(() => pendingResolvers.length === 1)
    const req2 = callTts(doctorCookie, '第二句合成')
    await waitForCondition(() => pendingResolvers.length === 2)
    expect(runtime.voice!.limiter!.activeTtsGlobal).toBe(2)

    // 3rd concurrent request from same doctor gets 429 + Retry-After + standard error envelope
    const req3 = await callTts(doctorCookie, '第三句超限')
    expect(req3.status).toBe(429)
    expect(req3.headers.get('retry-after')).toBe('1')
    const req3Json = await req3.json() as { error: { code: string; correlationId: string; message: string } }
    expect(req3Json.error.code).toBe('VOICE_CONCURRENCY_LIMIT')
    expect(req3Json.error.correlationId.length).toBeGreaterThan(0)
    expect(req3Json.error.message.length).toBeGreaterThan(0)

    // Admin takes the 3rd global slot (global = 3 / 3)
    const adminReq = callTts(adminCookie, '管理员合成')
    await waitForCondition(() => pendingResolvers.length === 3)
    expect(runtime.voice!.limiter!.activeTtsGlobal).toBe(3)

    // Registrar hits global concurrency cap (3 / 3) -> 429 + Retry-After
    const registrarRes = await callTts(registrarCookie, '挂号员超限')
    expect(registrarRes.status).toBe(429)
    expect(registrarRes.headers.get('retry-after')).toBe('1')
    const registrarJson = await registrarRes.json() as { error: { code: string; correlationId: string } }
    expect(registrarJson.error.code).toBe('VOICE_CONCURRENCY_LIMIT')
    expect(registrarJson.error.correlationId.length).toBeGreaterThan(0)

    // Complete 1st with error, 2nd & 3rd with success -> ALL slots released cleanly
    pendingResolvers[0]!(true)
    pendingResolvers[1]!(false)
    pendingResolvers[2]!(false)

    const [res1, res2, resAdmin] = await Promise.all([req1, req2, adminReq])
    expect(res1.status).toBe(502)
    expect(res2.status).toBe(200)
    expect(resAdmin.status).toBe(200)
    expect(runtime.voice!.limiter!.activeTtsGlobal).toBe(0)
    expect(runtime.voice!.limiter!.activeTtsForUser('actor-outpatient-doctor')).toBe(0)

    // Subsequent TTS request succeeds immediately (no leaked concurrency slot from failed req1)
    const recoveredReq = callTts(doctorCookie, '恢复后合成')
    await waitForCondition(() => pendingResolvers.length === 4)
    pendingResolvers[3]!(false)
    const recoveredRes = await recoveredReq
    expect(recoveredRes.status).toBe(200)
    expect(runtime.voice!.limiter!.activeTtsGlobal).toBe(0)
  })

  it('enforces POST /api/voice/tts per-user & global rate limits with Retry-After and deterministic clock recovery', async () => {
    let nowMs = Date.now()
    const rawWav = makeSentinelWav(128)
    const connectUpstream: ConnectVoiceUpstream = async () => {
      const fakeTts = createFakeUpstream()
      fakeTts.onClientText((payload) => {
        if (payload.includes('"action":"run-task"')) {
          fakeTts.emitText({ header: { event: 'task-started' } })
          fakeTts.emitBinary(rawWav)
          fakeTts.emitText({ header: { event: 'task-finished' } })
        }
      })
      return fakeTts.socket
    }

    const runtime = await createRuntimeWithLimits({
      connectUpstream,
      now: () => new Date(nowMs),
      voiceLimits: {
        ttsMaxConcurrentPerUser: 2,
        ttsMaxConcurrentGlobal: 16,
        ttsMaxRequestsPerMinPerUser: 2,
        ttsMaxRequestsPerMinGlobal: 3,
      },
    })
    const doctorCookie = await signInAs(runtime, 'doctor@demo.clinmesh.local')
    const adminCookie = await signInAs(runtime, 'admin@demo.clinmesh.local')
    const registrarCookie = await signInAs(runtime, 'registrar@demo.clinmesh.local')

    const callTts = (cookie: string, text: string) => runtime.app.request('/api/voice/tts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        Origin: 'http://localhost',
        [VOICE_RUNTIME_HEADERS.apiKey]: 'sk-byok-tts-rate-test',
      },
      body: JSON.stringify({ text }),
    })

    // Doctor consumes 2 per-user tokens (and 2 of 3 global tokens)
    expect((await callTts(doctorCookie, '第一条')).status).toBe(200)
    expect((await callTts(doctorCookie, '第二条')).status).toBe(200)

    // Doctor's 3rd request hits per-user rate limit (2/min -> 30s per token)
    const doctorLimited = await callTts(doctorCookie, '第三条')
    expect(doctorLimited.status).toBe(429)
    expect(doctorLimited.headers.get('retry-after')).toBe('30')
    const doctorJson = await doctorLimited.json() as { error: { code: string; correlationId: string; message: string } }
    expect(doctorJson.error.code).toBe('VOICE_RATE_LIMITED')
    expect(doctorJson.error.correlationId.length).toBeGreaterThan(0)

    // Admin still has per-user quota and takes the 3rd global token
    expect((await callTts(adminCookie, '管理员一条')).status).toBe(200)

    // Registrar hits global rate limit (3/min -> 20s per token)
    const globalLimited = await callTts(registrarCookie, '挂号员一条')
    expect(globalLimited.status).toBe(429)
    expect(globalLimited.headers.get('retry-after')).toBe('20')
    const globalJson = await globalLimited.json() as { error: { code: string; correlationId: string } }
    expect(globalJson.error.code).toBe('VOICE_RATE_LIMITED')
    expect(globalJson.error.correlationId.length).toBeGreaterThan(0)

    // Advance deterministic clock by 30s -> both doctor (30s refill) and global (1.5 tokens refilled) recover
    nowMs += 30_000
    expect((await callTts(doctorCookie, '恢复后医生一条')).status).toBe(200)
    expect(runtime.voice!.limiter!.activeTtsGlobal).toBe(0)
  })
})
