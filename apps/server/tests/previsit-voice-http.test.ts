import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { voiceSttServerMessageSchema, type VoiceSttServerMessage } from '@clinmesh/contracts/voice'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { PATIENT_CHANNEL_PORT } from '../src/modules/identity/ports.ts'
import { VoiceServiceError, type SttProviderPort, type TtsProviderPort } from '../src/modules/voice/index.ts'
import { startServer } from '../src/server.ts'
import {
  commandHeaders,
  createRegisteredCase,
  signIn,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const PASSWORD = 'Synthetic-Previsit-Voice-1089!'

function createSyntheticWav(pcmBytes = 64): Uint8Array {
  const bytes = new Uint8Array(44 + pcmBytes)
  const view = new DataView(bytes.buffer)
  bytes.set(Buffer.from('RIFF', 'ascii'), 0)
  view.setUint32(4, 36 + pcmBytes, true)
  bytes.set(Buffer.from('WAVE', 'ascii'), 8)
  bytes.set(Buffer.from('fmt ', 'ascii'), 12)
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 16_000, true)
  view.setUint32(28, 32_000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  bytes.set(Buffer.from('data', 'ascii'), 36)
  view.setUint32(40, pcmBytes, true)
  return bytes
}

async function openPrevisitSession(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  registrarCookie: string,
  registrationId: string,
) {
  const issue = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST',
    headers: commandHeaders(registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registrationId } }),
  })
  expect(issue.status, await issue.clone().text()).toBe(200)
  const { entryToken, data: { sessionId } } = issueEntryResponseSchema.parse(await issue.json())
  const exchange = await runtime.app.request('/api/patient-channel/exchange', {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ entryToken }),
  })
  expect(exchange.status, await exchange.clone().text()).toBe(200)
  const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!
  return { cookie, sessionId }
}

async function openResultSession(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  issuerCookie: string,
  patientId: string,
) {
  const channel = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)
  channel.registerResolver('result', () => ({ patientId, canIssue: true }))
  const issue = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST',
    headers: commandHeaders(issuerCookie),
    body: JSON.stringify({ input: { scopeKind: 'result', scopeId: 'non-previsit-result-1' } }),
  })
  expect(issue.status, await issue.clone().text()).toBe(200)
  const { entryToken, data: { sessionId } } = issueEntryResponseSchema.parse(await issue.json())
  const exchange = await runtime.app.request('/api/patient-channel/exchange', {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ entryToken, birthDate: '1990-05-10' }),
  })
  expect(exchange.status, await exchange.clone().text()).toBe(200)
  const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!
  return { cookie, sessionId }
}

function createMessageQueue(ws: WebSocket) {
  const items: VoiceSttServerMessage[] = []
  let waiter: (() => void) | undefined
  ws.on('message', (data) => {
    items.push(voiceSttServerMessageSchema.parse(JSON.parse(String(data))))
    waiter?.()
    waiter = undefined
  })
  return {
    async next(): Promise<VoiceSttServerMessage> {
      if (items.length === 0) {
        await new Promise<void>((resolve) => {
          waiter = resolve
        })
      }
      return items.shift()!
    },
  }
}

type UpgradeResult =
  | { ok: true; ws: WebSocket }
  | { ok: false; status: number; retryAfter: string | undefined; body: unknown }

function connectWs(
  url: string,
  options: {
    headers: Record<string, string>
    protocols?: string[]
  },
): Promise<UpgradeResult> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options.protocols, { headers: options.headers })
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
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.once('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body: unknown = raw
        try { body = JSON.parse(raw) } catch { /* plain text */ }
        const retryHeader = res.headers['retry-after']
        resolve({
          ok: false,
          status: res.statusCode ?? 0,
          retryAfter: Array.isArray(retryHeader) ? retryHeader[0] : retryHeader,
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

describe('预问诊患者通道语音端点', () => {
  const wav = createSyntheticWav(96)
  let root = ''
  let runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>
  let server: ReturnType<typeof startServer>
  let port = 0
  let sessionA: { cookie: string; sessionId: string }
  let sessionB: { cookie: string; sessionId: string }
  let nonPrevisit: { cookie: string; sessionId: string }
  let doctorCookie = ''

  let sttEnabled = true
  let ttsEnabled = true
  let holdSttOpen = false
  let blockTts = false
  let releaseOpen: (() => void) | undefined
  const pendingTts: Array<() => void> = []
  const receivedAudioBytes: number[] = []

  const sttProvider: SttProviderPort = {
    isAvailable: () => sttEnabled,
    openSession: async (input) => {
      if (input.overrides?.apiKey !== undefined) {
        throw new VoiceServiceError('VOICE_UPSTREAM_AUTH_FAILED', '患者不得覆盖密钥', 401)
      }
      if (holdSttOpen && input.mode === 'hold') {
        await new Promise<void>((resolve) => {
          releaseOpen = resolve
        })
      }
      queueMicrotask(() => input.callbacks.onReady())
      return {
        feedAudio(chunk) {
          receivedAudioBytes.push(chunk.byteLength)
        },
        commit() {
          const text = '昨天晚上开始发热'
          input.callbacks.onInterim(text, [{ id: 's1', text, finalized: false, timing: { status: 'unknown' } }])
          input.callbacks.onFinal(text, [{ id: 's1', text, finalized: true, timing: { status: 'unknown' } }])
        },
        stop() {},
        cancel() {},
      }
    },
  }

  const ttsProvider: TtsProviderPort = {
    isAvailable: () => ttsEnabled,
    voices: [{ id: 'warm-female', nameZh: '温和女声', nameEn: 'Warm Female', gender: 'female', ageGroup: 'adult' }],
    defaultVoice: 'warm-female',
    options: ['rate'],
    synthesize: async () => {
      if (blockTts) {
        await new Promise<void>(resolve => pendingTts.push(resolve))
      }
      return { wav, voice: 'warm-female', rate: 1 }
    },
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'previsit-voice-http-'))
    runtime = await createTestClinMeshRuntime({
      databasePath: join(root, 'voice.sqlite'),
      migrationMode: 'apply' as const,
      demoPassword: PASSWORD,
      authBaseUrl: ORIGIN,
      trustedOrigins: [ORIGIN],
      authSecret: 'synthetic-previsit-voice-auth-secret-1089',
      cursorSecret: 'synthetic-previsit-voice-cursor-secret-1089',
      dataGovernance: { runtimeDataDir: root, syncOnBoot: false },
      skipStartupExamVerification: true,
      voiceSttProvider: sttProvider,
      voiceTtsProvider: ttsProvider,
      voiceLimits: {
        sttMaxConcurrentPerUser: 1,
        ttsMaxConcurrentPerUser: 1,
        ttsMaxRequestsPerMinPerUser: 10,
      },
    })
    const visitA = await createRegisteredCase(runtime, PASSWORD)
    const visitB = await createRegisteredCase(runtime, PASSWORD)
    sessionA = await openPrevisitSession(runtime, visitA.registrarCookie, visitA.registration.registrationId)
    sessionB = await openPrevisitSession(runtime, visitB.registrarCookie, visitB.registration.registrationId)
    nonPrevisit = await openResultSession(runtime, visitA.registrarCookie, visitA.patient.id)
    doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', PASSWORD)

    server = startServer({
      app: runtime.app,
      hostname: '127.0.0.1',
      port: 0,
      identity: runtime.identity,
      voice: runtime.voice,
    })
    await new Promise<void>(resolve => server.once('listening', () => resolve()))
    port = (server.address() as AddressInfo).port
  }, 60_000)

  afterEach(() => {
    sttEnabled = true
    ttsEnabled = true
    holdSttOpen = false
    blockTts = false
    releaseOpen?.()
    releaseOpen = undefined
    while (pendingTts.length > 0) pendingTts.pop()?.()
    receivedAudioBytes.length = 0
  })

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await runtime.close()
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('校验鉴权、跨会话隔离、非 previsit 拒绝与 CSRF Origin', async () => {
    const wsUrl = `ws://127.0.0.1:${port}/api/patient-channel/previsit/voice/stt`

    // 1. Missing/invalid cookie -> 401
    const noCookie = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { 'x-patient-page': sessionA.sessionId },
    })
    expect(noCookie.status).toBe(401)
    const noCookieTts = await runtime.app.request('/api/patient-channel/previsit/voice/tts', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-patient-page': sessionA.sessionId },
      body: JSON.stringify({ text: '您好' }),
    })
    expect(noCookieTts.status).toBe(401)
    const noCookieWs = await connectWs(wsUrl, {
      protocols: ['cm-previsit-v1', sessionA.sessionId],
      headers: { origin: ORIGIN },
    })
    expect(noCookieWs.ok).toBe(false)
    if (!noCookieWs.ok) expect(noCookieWs.status).toBe(401)

    // 2. Cross-session mismatched x-patient-page -> 403 PATIENT_CHANNEL_SCOPE_DENIED
    const crossGet = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { cookie: sessionA.cookie, 'x-patient-page': sessionB.sessionId },
    })
    expect(crossGet.status).toBe(403)
    expect(await crossGet.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED' } })

    const crossTts = await runtime.app.request('/api/patient-channel/previsit/voice/tts', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: sessionA.cookie,
        'x-patient-page': sessionB.sessionId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: '跨会话' }),
    })
    expect(crossTts.status).toBe(403)
    expect(await crossTts.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED' } })

    const crossWs = await connectWs(wsUrl, {
      protocols: ['cm-previsit-v1', sessionB.sessionId],
      headers: { origin: ORIGIN, cookie: sessionA.cookie },
    })
    expect(crossWs.ok).toBe(false)
    if (!crossWs.ok) {
      expect(crossWs.status).toBe(403)
      expect(crossWs.body).toMatchObject({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED' } })
    }

    // 3. Non-previsit scope (result) -> 403 PATIENT_CHANNEL_SCOPE_DENIED
    const rpGet = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { cookie: nonPrevisit.cookie, 'x-patient-page': nonPrevisit.sessionId },
    })
    expect(rpGet.status).toBe(403)
    expect(await rpGet.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED' } })

    const rpTts = await runtime.app.request('/api/patient-channel/previsit/voice/tts', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: nonPrevisit.cookie,
        'x-patient-page': nonPrevisit.sessionId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: '非预问诊' }),
    })
    expect(rpTts.status).toBe(403)
    expect(await rpTts.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED' } })

    const rpWs = await connectWs(wsUrl, {
      protocols: ['cm-previsit-v1', nonPrevisit.sessionId],
      headers: { origin: ORIGIN, cookie: nonPrevisit.cookie },
    })
    expect(rpWs.ok).toBe(false)
    if (!rpWs.ok) {
      expect(rpWs.status).toBe(403)
      expect(rpWs.body).toMatchObject({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED' } })
    }

    // 4. Untrusted or missing Origin (even with Bearer token) -> 403 CSRF_REJECTED
    const bearerTts = await runtime.app.request('/api/patient-channel/previsit/voice/tts', {
      method: 'POST',
      headers: {
        authorization: 'Bearer synthetic-token',
        cookie: sessionA.cookie,
        'x-patient-page': sessionA.sessionId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: '无 Origin' }),
    })
    expect(bearerTts.status).toBe(403)
    expect(await bearerTts.json()).toMatchObject({ error: { code: 'CSRF_REJECTED' } })

    const badOriginWs = await connectWs(wsUrl, {
      protocols: ['cm-previsit-v1', sessionA.sessionId],
      headers: { origin: 'https://evil.example', cookie: sessionA.cookie },
    })
    expect(badOriginWs.ok).toBe(false)
    if (!badOriginWs.ok) {
      expect(badOriginWs.status).toBe(403)
      expect(badOriginWs.body).toMatchObject({ error: { code: 'CSRF_REJECTED' } })
    }
  })

  it('返回可用性状态、处理 TTS WAV / 503 / 窄 schema 与按会话限流', async () => {
    // Both available
    const capBoth = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { cookie: sessionA.cookie, 'x-patient-page': sessionA.sessionId },
    })
    expect(capBoth.status).toBe(200)
    expect(capBoth.headers.get('cache-control')).toBe('no-store')
    expect(await capBoth.json()).toEqual({
      available: true,
      sttAvailable: true,
      ttsAvailable: true,
      browserFallbackAllowed: true,
    })

    // STT only
    ttsEnabled = false
    const capSttOnly = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { cookie: sessionA.cookie, 'x-patient-page': sessionA.sessionId },
    })
    expect(await capSttOnly.json()).toEqual({
      available: true,
      sttAvailable: true,
      ttsAvailable: false,
      browserFallbackAllowed: true,
    })

    // TTS 503 when unconfigured
    const tts503 = await runtime.app.request('/api/patient-channel/previsit/voice/tts', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: sessionA.cookie,
        'x-patient-page': sessionA.sessionId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: '服务未开启' }),
    })
    expect(tts503.status).toBe(503)
    expect(await tts503.json()).toMatchObject({ error: { code: 'VOICE_PROVIDER_UNCONFIGURED' } })

    // Neither available
    sttEnabled = false
    const capNone = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { cookie: sessionA.cookie, 'x-patient-page': sessionA.sessionId },
    })
    expect(await capNone.json()).toEqual({
      available: false,
      sttAvailable: false,
      ttsAvailable: false,
      browserFallbackAllowed: true,
    })

    // Re-enable TTS: reject unexpected fields with 400
    ttsEnabled = true
    const extraField = await runtime.app.request('/api/patient-channel/previsit/voice/tts', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: sessionA.cookie,
        'x-patient-page': sessionA.sessionId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: '您好', voice: 'warm-female', patientGender: 'female' }),
    })
    expect(extraField.status).toBe(400)

    // Per-session concurrency limit does not block another previsit session
    blockTts = true
    const callTts = (session: { cookie: string; sessionId: string }, text: string) =>
      runtime.app.request('/api/patient-channel/previsit/voice/tts', {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          cookie: session.cookie,
          'x-patient-page': session.sessionId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text }),
      })

    const reqA1 = callTts(sessionA, '第一句')
    await vi.waitFor(() => expect(pendingTts).toHaveLength(1))

    const reqA2 = await callTts(sessionA, '第二句并发超限')
    expect(reqA2.status).toBe(429)
    expect(reqA2.headers.get('retry-after')).toBe('1')
    expect(await reqA2.json()).toMatchObject({ error: { code: 'VOICE_CONCURRENCY_LIMIT' } })

    const reqB1 = callTts(sessionB, '另一个患者会话')
    await vi.waitFor(() => expect(pendingTts).toHaveLength(2))

    pendingTts.splice(0).forEach(done => done())
    const [resA1, resB1] = await Promise.all([reqA1, reqB1])
    expect(resA1.status).toBe(200)
    expect(resA1.headers.get('content-type')).toBe('audio/wav')
    expect(resA1.headers.get('cache-control')).toBe('no-store')
    const bytes = new Uint8Array(await resA1.arrayBuffer())
    expect(bytes).toEqual(wav)
    expect(resB1.status).toBe(200)
  })

  it('支持患者通道 WS STT 并行缓冲、拒绝越界指令与 503/429，且不破坏医生端 /api/voice/*', async () => {
    const patientWsUrl = `ws://127.0.0.1:${port}/api/patient-channel/previsit/voice/stt`
    const staffWsUrl = `ws://127.0.0.1:${port}/api/voice/stt`
    holdSttOpen = true

    // 1. Previsit happy path with early buffered audio frames before openSession finishes
    const conn = await connectWs(patientWsUrl, {
      protocols: ['cm-previsit-v1', sessionA.sessionId],
      headers: { origin: ORIGIN, cookie: sessionA.cookie },
    })
    expect(conn.ok).toBe(true)
    if (!conn.ok) return
    expect(conn.ws.protocol).toBe('cm-previsit-v1')
    const queue = createMessageQueue(conn.ws)

    conn.ws.send(JSON.stringify({
      type: 'start',
      mode: 'hold',
      sampleRate: 16_000,
      languageHints: ['zh'],
    }))
    // Send two PCM chunks BEFORE upstream session resolves (parallel preparation buffer)
    conn.ws.send(new Uint8Array(3_200), { binary: true })
    conn.ws.send(new Uint8Array(3_200), { binary: true })

    // Second concurrent previsit connection hits 429 + Retry-After
    const dupConn = await connectWs(patientWsUrl, {
      protocols: ['cm-previsit-v1', sessionA.sessionId],
      headers: { origin: ORIGIN, cookie: sessionA.cookie },
    })
    expect(dupConn.ok).toBe(false)
    if (!dupConn.ok) {
      expect(dupConn.status).toBe(429)
      expect(dupConn.retryAfter).toBe('1')
      expect(dupConn.body).toMatchObject({ error: { code: 'VOICE_CONCURRENCY_LIMIT' } })
    }

    await vi.waitFor(() => expect(releaseOpen).toBeDefined())
    releaseOpen?.()
    releaseOpen = undefined
    expect(await queue.next()).toEqual({ type: 'ready', provider: 'server', mode: 'hold', sampleRate: 16_000 })
    conn.ws.send(JSON.stringify({ type: 'commit' }))
    expect(await queue.next()).toMatchObject({ type: 'interim', text: '昨天晚上开始发热' })
    expect(await queue.next()).toMatchObject({ type: 'final', text: '昨天晚上开始发热' })
    expect(receivedAudioBytes).toEqual([3_200, 3_200])

    // Second start on same previsit socket rejected with 1008
    const closePromise = new Promise<number>(resolve => conn.ws.once('close', code => resolve(code)))
    conn.ws.send(JSON.stringify({ type: 'start', mode: 'hold', sampleRate: 16_000 }))
    expect(await queue.next()).toMatchObject({ type: 'error', code: 'INVALID_MESSAGE' })
    expect(await closePromise).toBe(1008)
    await vi.waitFor(() => expect(runtime.voice!.limiter!.activeSttGlobal).toBe(0))

    // 2. Reject continuous mode and apiKey override
    holdSttOpen = false
    for (const badPayload of [
      { type: 'start', mode: 'continuous', sampleRate: 16_000 },
      { type: 'start', mode: 'hold', sampleRate: 16_000, apiKey: 'sk-injected' },
    ]) {
      const badConn = await connectWs(patientWsUrl, {
        protocols: ['cm-previsit-v1', sessionA.sessionId],
        headers: { origin: ORIGIN, cookie: sessionA.cookie },
      })
      expect(badConn.ok).toBe(true)
      if (!badConn.ok) return
      const q = createMessageQueue(badConn.ws)
      const closed = new Promise<number>(resolve => badConn.ws.once('close', code => resolve(code)))
      badConn.ws.send(JSON.stringify(badPayload))
      expect(await q.next()).toMatchObject({ type: 'error', code: 'INVALID_MESSAGE' })
      expect(await closed).toBe(1008)
      await vi.waitFor(() => expect(runtime.voice!.limiter!.activeSttGlobal).toBe(0))
    }

    // 3. Reject upgrade with 503 when STT is unavailable
    sttEnabled = false
    const unavailableConn = await connectWs(patientWsUrl, {
      protocols: ['cm-previsit-v1', sessionA.sessionId],
      headers: { origin: ORIGIN, cookie: sessionA.cookie },
    })
    expect(unavailableConn.ok).toBe(false)
    if (!unavailableConn.ok) {
      expect(unavailableConn.status).toBe(503)
      expect(unavailableConn.body).toMatchObject({ error: { code: 'VOICE_PROVIDER_UNCONFIGURED' } })
    }

    // 4. Staff /api/voice/stt & /api/voice/tts still work normally
    sttEnabled = true
    const staffConn = await connectWs(staffWsUrl, {
      headers: { origin: ORIGIN, cookie: doctorCookie },
    })
    expect(staffConn.ok).toBe(true)
    if (!staffConn.ok) return
    const staffQ = createMessageQueue(staffConn.ws)
    staffConn.ws.send(JSON.stringify({ type: 'start', mode: 'continuous', sampleRate: 16_000 }))
    expect(await staffQ.next()).toEqual({ type: 'ready', provider: 'server', mode: 'continuous', sampleRate: 16_000 })
    staffConn.ws.close()
    await vi.waitFor(() => expect(runtime.voice!.limiter!.activeSttGlobal).toBe(0))

    const staffTts = await fetch(`http://127.0.0.1:${port}/api/voice/tts`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: doctorCookie,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-clinmesh-practitioner-role': 'practitioner-role-outpatient-doctor',
      },
      body: JSON.stringify({ text: '医生端合成正常' }),
    })
    expect(staffTts.status).toBe(200)
    expect(staffTts.headers.get('content-type')).toBe('audio/wav')
  })
})
