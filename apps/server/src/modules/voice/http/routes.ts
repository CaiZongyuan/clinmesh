import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  VOICE_SAMPLE_RATE, RECORDING_MAX_BYTES, ambientBindingSchema,
  ambientControls, ambientManualSegmentInputSchema, ambientQuerySchema, type AmbientAction,
  voiceSttClientMessageSchema,
  voiceSynthesizeRequestSchema,
  type VoiceSttServerMessage,
} from '@clinmesh/contracts/voice'
import { bodyLimit } from 'hono/body-limit'
import { Hono, type Context } from 'hono'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import {
  apiErrorBody,
  deploymentPolicyErrorResponse,
  invalidInputResponse,
  requestIdempotencyKey,
} from '../../../http/http-helpers.ts'
import { extractVoiceCredentialOverrides } from '../../../infrastructure/voice/bailian-voice-config.ts'
import {
  CredentialStoreError,
  CommandConflictError,
  DeploymentPolicyError,
  type DeploymentPolicyGuard,
  type ActorContext,
  type PrevisitRuntimeVoiceTarget,
} from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/index.ts'
import type { PatientChannelPort, PatientChannelSession } from '../../identity/ports.ts'
import { AmbientError, type AmbientScribeService } from '../application/ambient-scribe.ts'
import {
  VoiceRateLimiter,
  VoiceServiceError,
  type SttSession,
  type SttConnectionLease,
  type VoicePort,
  type VoiceCredentialOverrides,
} from '../ports.ts'

const MAX_STT_SESSION_MS = 10 * 60 * 1_000
const MAX_PENDING_BINARY_BYTES = 512 * 1024
const MAX_WS_PAYLOAD_BYTES = 256 * 1024
const PREVISIT_VOICE_PATH = '/api/patient-channel/previsit/voice'
const PREVISIT_VOICE_TTS_PATH = '/api/patient-channel/previsit/voice/tts'
const PREVISIT_VOICE_STT_PATH = '/api/patient-channel/previsit/voice/stt'
const previsitTtsSchema = voiceSynthesizeRequestSchema.pick({ text: true })

function requirePrevisitSession(
  channel: PatientChannelPort,
  headers: Headers,
  page: string,
  write = false,
): PatientChannelSession {
  const session = channel.authenticateCookieHeader(headers.get('cookie') ?? '', page, write ? 'write' : undefined)
  if (session.scopeKind !== 'previsit' || session.sessionId !== page) {
    throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
  }
  return session
}

function formatPrevisitVoiceError(code: string): string {
  switch (code) {
    case 'VOICE_UPSTREAM_AUTH_FAILED':
      return '院内语音服务鉴权失败，请稍后重试或直接输入文字。'
    case 'VOICE_UPSTREAM_TIMEOUT':
      return '连接院内语音服务超时，请稍后重试或直接输入文字。'
    case 'VOICE_PROVIDER_UNCONFIGURED':
      return '院内语音服务尚未配置，请直接输入文字。'
    default:
      return '语音识别服务暂不可用，请稍后重试或直接输入文字。'
  }
}

function voiceErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof VoiceServiceError && error.retryAfterSec !== undefined) {
    context.header('Retry-After', String(error.retryAfterSec))
  }
  if (error instanceof CommandConflictError) return context.json(apiErrorBody(context, error.code, error.message), 409)
  if (error instanceof AmbientError || error instanceof IdentityError || error instanceof VoiceServiceError || error instanceof CredentialStoreError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof DeploymentPolicyError) {
    return deploymentPolicyErrorResponse(context, error)
  }
  throw error
}

function isUnsupportedCustomVoiceTarget(target: PrevisitRuntimeVoiceTarget): boolean {
  return target.mode === 'custom' && target.provider !== undefined && target.provider !== 'bailian'
}

function buildPrevisitVoiceOverrides(
  target: PrevisitRuntimeVoiceTarget,
  capability: 'stt' | 'tts',
): VoiceCredentialOverrides | undefined {
  if (target.mode === 'inherit') {
    if (!target.apiKey && !target.workspace) return undefined
    return {
      ...(target.apiKey ? { apiKey: target.apiKey } : {}),
      ...(target.workspace ? { workspace: target.workspace } : {}),
    }
  }
  if (target.mode !== 'custom' || isUnsupportedCustomVoiceTarget(target)) return undefined
  const baseUrl = target.baseUrl
  const isWsUrl = typeof baseUrl === 'string' && /^wss?:\/\//i.test(baseUrl)
  const modelId = target.modelId?.trim()
  return {
    ...(target.apiKey ? { apiKey: target.apiKey } : {}),
    ...(baseUrl
      ? isWsUrl
        ? { wsUrl: baseUrl }
        : { workspace: baseUrl }
      : {}),
    ...(modelId
      ? capability === 'stt'
        ? { sttModel: modelId }
        : { ttsModel: modelId }
      : {}),
  }
}

function buildPrevisitMockWav(): ArrayBuffer {
  const dataBytes = 3_200 // 100ms of 16kHz mono PCM16 silence
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  view.setUint32(0, 0x52494646, false) // RIFF
  view.setUint32(4, 36 + dataBytes, true)
  view.setUint32(8, 0x57415645, false) // WAVE
  view.setUint32(12, 0x666d7420, false) // fmt 
  view.setUint32(16, 16, true) // PCM chunk size
  view.setUint16(20, 1, true) // PCM format
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, VOICE_SAMPLE_RATE, true)
  view.setUint32(28, VOICE_SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  view.setUint32(36, 0x64617461, false) // data
  view.setUint32(40, dataBytes, true)
  return buffer
}

export interface VoiceRouterDeps {
  readonly ambient?: AmbientScribeService | undefined
  readonly patientChannel?: PatientChannelPort | undefined
  readonly identity: IdentityPort
  readonly voice: VoicePort
  readonly resolvePrevisitVoice?: ((workspaceId: string, capability: 'stt' | 'tts') => PrevisitRuntimeVoiceTarget) | undefined
}

export function createVoiceRouter(deps: VoiceRouterDeps): Hono {
  const router = new Hono()
  const { identity, voice, patientChannel, resolvePrevisitVoice } = deps
  const ambient = deps.ambient
  if (ambient) {
    router.get('/api/his/v1/voice/ambient-scribe', async context => {
      context.header('Cache-Control', 'no-store')
      try {
        const actor = await identity.resolveActorContext(context.req.raw.headers, 'voice.ambient-scribe.read', { requirePractitionerRoleHeader: true })
        return context.json(ambient.read(actor, ambientQuerySchema.parse(context.req.query()).caseId))
      } catch (error) { return voiceErrorResponse(context, error) }
    })
    const control = (action: AmbientAction) => async (context: Context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await identity.resolveActorContext(context.req.raw.headers, `voice.ambient-scribe.${action}`, { requirePractitionerRoleHeader: true })
        const { input } = z.strictObject({ input: ambientControls[action] }).parse(await context.req.json())
        return context.json(ambient.control(actor, action, input, requestIdempotencyKey(context)))
      } catch (error) { return voiceErrorResponse(context, error) }
    }
    router.post('/api/his/v1/voice/ambient-scribe/start', control('start'))
    router.post('/api/his/v1/voice/ambient-scribe/pause', control('pause'))
    router.post('/api/his/v1/voice/ambient-scribe/resume', control('resume'))
    router.post('/api/his/v1/voice/ambient-scribe/decline', control('decline'))
    router.post('/api/his/v1/voice/ambient-scribe/withdraw-decline', control('withdraw-decline'))
    router.post('/api/his/v1/voice/ambient-scribe/end', control('end'))
    router.post('/api/his/v1/voice/ambient-scribe/exam-lane.toggle', control('exam-lane.toggle'))
    router.post('/api/his/v1/voice/ambient-scribe/speaker', control('speaker'))
    router.post('/api/his/v1/voice/ambient-scribe/manual-segment', async (context: Context) => {
      context.header('Cache-Control', 'no-store')
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await identity.resolveActorContext(context.req.raw.headers, 'voice.ambient-scribe.manual-segment', { requirePractitionerRoleHeader: true })
        const { input } = z.strictObject({ input: ambientManualSegmentInputSchema }).parse(await context.req.json())
        return context.json(ambient.recordManualSegment(actor, input, requestIdempotencyKey(context)))
      } catch (error) { return voiceErrorResponse(context, error) }
    })
  }
  const limiter = voice.limiter ?? new VoiceRateLimiter()

  if (patientChannel) {
    router.get(PREVISIT_VOICE_PATH, (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const origin = context.req.header('origin')
        if (origin) identity.assertTrustedMutation(new Headers({ origin }))
        const patient = requirePrevisitSession(
          patientChannel,
          context.req.raw.headers,
          context.req.header('x-patient-page') ?? '',
          false,
        )
        const sttTarget = resolvePrevisitVoice?.(patient.workspaceId, 'stt') ?? { mode: 'inherit' }
        const ttsTarget = resolvePrevisitVoice?.(patient.workspaceId, 'tts') ?? { mode: 'inherit' }
        const baseConfig = voice.getConfig()
        const sttOverrides = buildPrevisitVoiceOverrides(sttTarget, 'stt')
        const ttsOverrides = buildPrevisitVoiceOverrides(ttsTarget, 'tts')
        const sttAvailable = sttTarget.mode === 'mock'
          ? true
          : isUnsupportedCustomVoiceTarget(sttTarget)
            ? false
            : sttOverrides
              ? voice.getConfig(sttOverrides).sttAvailable
              : baseConfig.sttAvailable
        const ttsAvailable = ttsTarget.mode === 'mock'
          ? true
          : isUnsupportedCustomVoiceTarget(ttsTarget)
            ? false
            : ttsOverrides
              ? voice.getConfig(ttsOverrides).ttsAvailable
              : baseConfig.ttsAvailable
        return context.json({
          available: sttAvailable || ttsAvailable,
          sttAvailable,
          ttsAvailable,
          browserFallbackAllowed: baseConfig.browserFallbackAllowed,
        })
      } catch (error) {
        return voiceErrorResponse(context, error)
      }
    })

    router.post(PREVISIT_VOICE_TTS_PATH, async (context) => {
      context.header('Cache-Control', 'no-store')
      try {
        const headers = context.req.raw.headers
        identity.assertTrustedMutation(new Headers({ origin: headers.get('origin') ?? '' }))
        const patient = requirePrevisitSession(
          patientChannel,
          headers,
          headers.get('x-patient-page') ?? '',
          true,
        )
        const body = previsitTtsSchema.parse(await context.req.json())
        const acquired = limiter.acquireTtsRequest(`previsit:${patient.sessionId}`)
        if (!acquired.allowed) {
          throw new VoiceServiceError(
            acquired.reason === 'concurrency-limit' ? 'VOICE_CONCURRENCY_LIMIT' : 'VOICE_RATE_LIMITED',
            acquired.message,
            429,
            acquired.retryAfterSec,
          )
        }
        try {
          const ttsTarget = resolvePrevisitVoice?.(patient.workspaceId, 'tts') ?? { mode: 'inherit' }
          if (isUnsupportedCustomVoiceTarget(ttsTarget)) {
            throw new VoiceServiceError('VOICE_PROVIDER_UNCONFIGURED', '当前语音网关仅支持阿里云百炼与受控模拟')
          }
          if (ttsTarget.mode === 'mock') {
            return new Response(buildPrevisitMockWav(), {
              status: 200,
              headers: {
                'Cache-Control': 'no-store',
                'Content-Type': 'audio/wav',
                'X-ClinMesh-Voice': 'mock',
                'X-ClinMesh-Voice-Rate': '1',
              },
            })
          }
          const result = await voice.synthesize(body, buildPrevisitVoiceOverrides(ttsTarget, 'tts'), context.req.raw.signal)
          const wavBuffer = new ArrayBuffer(result.wav.byteLength)
          new Uint8Array(wavBuffer).set(result.wav)
          return new Response(wavBuffer, {
            status: 200,
            headers: {
              'Cache-Control': 'no-store',
              'Content-Type': 'audio/wav',
              'X-ClinMesh-Voice': result.voice,
              'X-ClinMesh-Voice-Rate': String(result.rate),
            },
          })
        } finally {
          acquired.lease.release()
        }
      } catch (error) {
        return voiceErrorResponse(context, error, 'The voice synthesis request is invalid')
      }
    })
  }

  router.get('/api/voice/config', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const overrides = extractVoiceCredentialOverrides(context.req.raw.headers)
      return context.json(voice.getConfig({ ...overrides, actorId: session.actor.actorId }))
    } catch (error) {
      return voiceErrorResponse(context, error)
    }
  })

  router.post('/api/voice/recording', bodyLimit({
    maxSize: RECORDING_MAX_BYTES,
    onError: context => context.json(apiErrorBody(context, 'VOICE_INVALID_AUDIO', '录音文件过大'), 413),
  }), async context => {
    context.header('Cache-Control', 'no-store')
    try {
      const headers = context.req.raw.headers
      identity.assertTrustedMutation(headers)
      const actor = await identity.resolveActorContext(headers, 'voice.ambient-scribe.start', { requirePractitionerRoleHeader: true })
      const binding = ambientBindingSchema.omit({ browser: true }).extend({ revision: z.coerce.number().int().positive() }).parse(context.req.query())
      const overrides = { ...extractVoiceCredentialOverrides(headers), actorId: actor.actorId }
      if (!ambient || !voice.transcribeFile || !voice.getConfig(overrides).fileTrial) {
        throw new VoiceServiceError('VOICE_PROVIDER_UNCONFIGURED', '录音文件转写未开放')
      }
      const acquired = limiter.acquireSttConnection(actor.actorId)
      if (!acquired.allowed) throw new VoiceServiceError('VOICE_RATE_LIMITED', acquired.message, 429, acquired.retryAfterSec)
      try {
        const wav = await context.req.arrayBuffer()
        // Canonical PCM16 mono only. Reject metadata, extra chunks and inconsistent lengths.
        const bytes = Buffer.from(wav)
        if (headers.get('Content-Type') !== 'audio/wav' || bytes.length < 46 || bytes.length > RECORDING_MAX_BYTES
          || bytes.length % 2 || bytes.toString('hex', 0, 4) !== '52494646' || bytes.readUInt32LE(4) !== bytes.length - 8
          || bytes.toString('hex', 8, 40) !== '57415645666d74201000000001000100803e0000007d00000200100064617461'
          || bytes.readUInt32LE(40) !== bytes.length - 44) {
          throw new VoiceServiceError('VOICE_INVALID_AUDIO', '仅支持 30 秒内单声道 16 kHz PCM16 WAV', 400)
        }
        const controller = new AbortController()
        const stream = ambient.bind(actor, binding, () => controller.abort(), true)
        try {
          const signal = AbortSignal.any([controller.signal, context.req.raw.signal])
          const text = await voice.transcribeFile(wav, overrides, signal, stream.valid)
          if (signal.aborted || !stream.valid()) throw new AmbientError('AMBIENT_SCRIBE_CONFLICT')
          stream.save([{ id: 'recording', text, finalized: true, timing: { status: 'unknown' } }])
          return context.body(null, 204)
        } finally { stream.release() }
      } finally { acquired.lease.release() }
    } catch (error) { return voiceErrorResponse(context, error) }
  })

  router.post('/api/voice/tts', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const body = voiceSynthesizeRequestSchema.parse(await context.req.json())
      const overrides = extractVoiceCredentialOverrides(context.req.raw.headers)
      const acquired = limiter.acquireTtsRequest(session.actor.actorId)
      if (!acquired.allowed) {
        throw new VoiceServiceError(
          acquired.reason === 'concurrency-limit' ? 'VOICE_CONCURRENCY_LIMIT' : 'VOICE_RATE_LIMITED',
          acquired.message,
          429,
          acquired.retryAfterSec,
        )
      }
      try {
        const result = await voice.synthesize(
          body,
          { ...overrides, actorId: session.actor.actorId },
          context.req.raw.signal,
        )
        const wavBuffer = new ArrayBuffer(result.wav.byteLength)
        new Uint8Array(wavBuffer).set(result.wav)
        return new Response(wavBuffer, {
          status: 200,
          headers: {
            'Cache-Control': 'no-store',
            'Content-Type': 'audio/wav',
            'X-ClinMesh-Voice': result.voice,
            'X-ClinMesh-Voice-Rate': String(result.rate),
          },
        })
      } finally {
        acquired.lease.release()
      }
    } catch (error) {
      return voiceErrorResponse(context, error, 'The voice synthesis request is invalid')
    }
  })

  return router
}

function incomingMessageToHeaders(request: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else {
      headers.set(key, value)
    }
  }
  return headers
}

function rejectUpgrade(
  socket: Duplex,
  status: 401 | 403 | 429 | 500 | 503,
  message: string,
  options?: {
    code?: string | undefined
    retryAfterSec?: number | undefined
  },
): void {
  const reason = status === 401
    ? 'Unauthorized'
    : status === 403
      ? 'Forbidden'
      : status === 429
        ? 'Too Many Requests'
        : status === 503
          ? 'Service Unavailable'
          : 'Internal Server Error'
  const code = options?.code ?? (
    status === 401
      ? 'UNAUTHORIZED'
      : status === 403
        ? 'FORBIDDEN'
        : status === 429
          ? 'VOICE_RATE_LIMITED'
          : status === 503
            ? 'SERVICE_UNAVAILABLE'
            : 'INTERNAL_ERROR'
  )
  const body = JSON.stringify({ error: { code, message } })
  const retryAfterHeader = options?.retryAfterSec !== undefined
    ? `Retry-After: ${Math.max(1, Math.ceil(options.retryAfterSec))}\r\n`
    : ''
  const rawResponse = (
    `HTTP/1.1 ${status} ${reason}\r\n`
    + 'Connection: close\r\n'
    + 'Cache-Control: no-store\r\n'
    + 'Content-Type: application/json; charset=utf-8\r\n'
    + retryAfterHeader
    + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`
    + body
  )
  try {
    if (socket.destroyed) return
    const destroyTimer = setTimeout(() => {
      if (!socket.destroyed) socket.destroy()
    }, 1_000)
    destroyTimer.unref()
    socket.once('close', () => clearTimeout(destroyTimer))
    socket.end(rawResponse)
  } catch {
    try { socket.destroy() } catch { /* ignore */ }
  }
}

function rawDataToUint8Array(data: WebSocket.RawData): Uint8Array {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (Array.isArray(data)) {
    const total = data.reduce((sum, item) => sum + item.byteLength, 0)
    const merged = new Uint8Array(total)
    let offset = 0
    for (const item of data) {
      merged.set(item, offset)
      offset += item.byteLength
    }
    return merged
  }
  return new Uint8Array(0)
}

function sendJson(ws: WebSocket, message: VoiceSttServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message))
  }
}

function assertSttAdmission(voice: VoicePort, overrides: VoiceCredentialOverrides, deploymentPolicy?: DeploymentPolicyGuard): void {
  const config = voice.getConfig(overrides)
  if (config.policyDisabled || (!config.sttAvailable && !config.browserFallbackAllowed)) {
    deploymentPolicy?.assertAllowed('cloud-and-browser-voice')
  }
}

function handleVoiceSttConnection(
  ws: WebSocket,
  voice: VoicePort,
  lease: SttConnectionLease,
  idleTimeoutMs: number,
  actor: ActorContext | undefined,
  ambient: AmbientScribeService | undefined,
  deploymentPolicy?: DeploymentPolicyGuard | undefined,
  verifyPrevisit?: (() => void) | undefined,
  previsitSttOverrides?: VoiceCredentialOverrides | undefined,
  previsitMockStt = false,
): void {
  const isPrevisit = verifyPrevisit !== undefined
  const actorId = actor?.actorId
  let stream: ReturnType<AmbientScribeService['bind']> | undefined
  let activeSession: SttSession | null = null
  let openingPromise: Promise<void> | null = null
  let openingAbort: AbortController | null = null
  let generation = 0
  let closed = false
  let patientStarted = false
  let mockActive = false
  let nextSessionCheck = 0
  let pendingBinaryBytes = 0
  const pendingBinary: Uint8Array[] = []
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const clearPendingBinary = () => {
    pendingBinary.length = 0
    pendingBinaryBytes = 0
  }

  const teardownSession = (mode: 'close' | 'cancel') => {
    stream?.release()
    stream = undefined
    generation += 1
    clearPendingBinary()
    if (openingAbort !== null) {
      openingAbort.abort()
      openingAbort = null
    }
    const current = activeSession
    activeSession = null
    if (current !== null) {
      if (mode === 'cancel') current.cancel()
      else current.stop()
    }
  }

  const clearTimers = () => {
    if (lifetimeTimer !== undefined) {
      clearTimeout(lifetimeTimer)
      lifetimeTimer = undefined
    }
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  const closeWithError = (
    code: string,
    message: string,
    wsCode: number,
    wsReason: string,
    teardownMode: 'close' | 'cancel' = 'cancel',
  ) => {
    if (closed) {
      lease.release()
      return
    }
    closed = true
    clearTimers()
    sendJson(ws, { type: 'error', code, message })
    teardownSession(teardownMode)
    lease.release()
    try { ws.close(wsCode, wsReason) } catch { /* ignore */ }
  }

  const assertVoicePolicyActive = (): boolean => {
    try {
      if (previsitMockStt) return true
      if (stream && (!stream.valid() || (stream.browser && !voice.getConfig({ actorId }).browserFallbackAllowed))) {
        closeWithError('AMBIENT_SCRIBE_FORBIDDEN', '听写授权失效', 1008, 'scribe-closed')
        return false
      }
      assertSttAdmission(voice, isPrevisit ? (previsitSttOverrides ?? {}) : { actorId }, deploymentPolicy)
      return true
    } catch (error) {
      const code = error instanceof DeploymentPolicyError ? error.code : 'DEPLOYMENT_POLICY_DISABLED'
      const message = error instanceof Error
        ? error.message
        : 'Cloud voice and browser speech recognition are closed by deployment policy.'
      closeWithError(code, message, 1008, 'deployment-policy-disabled')
      return false
    }
  }

  const hasAccess = (): boolean => {
    if (!verifyPrevisit) return true
    try {
      verifyPrevisit()
      return true
    } catch {
      closeWithError('PATIENT_CHANNEL_ENTRY_INVALID', '预问诊已结束', 1008, 'previsit-ended')
      return false
    }
  }

  const cleanup = () => {
    if (closed) {
      lease.release()
      return
    }
    closed = true
    clearTimers()
    teardownSession('cancel')
    lease.release()
  }

  lifetimeTimer = setTimeout(() => {
    closeWithError(
      'VOICE_SESSION_TIMEOUT',
      'Voice recognition session reached the 10-minute safety limit.',
      1000,
      'session-timeout',
      'close',
    )
  }, MAX_STT_SESSION_MS)

  const resetIdleTimer = () => {
    if (closed) return
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
    }
    idleTimer = setTimeout(() => {
      closeWithError(
        'VOICE_IDLE_TIMEOUT',
        'Voice recognition connection closed due to inactivity.',
        4008,
        'idle-timeout',
      )
    }, idleTimeoutMs)
  }
  resetIdleTimer()

  ws.on('close', cleanup)
  ws.on('error', cleanup)

  ws.on('message', (data, isBinary) => {
    if (closed) return

    if (verifyPrevisit && (!isBinary || Date.now() >= nextSessionCheck)) {
      if (!hasAccess()) return
      nextSessionCheck = Date.now() + 1_000
    }

    if (isBinary) {
      if (!assertVoicePolicyActive()) return
      const chunk = rawDataToUint8Array(data)
      const audioDecision = lease.consumeAudio(chunk.byteLength)
      if (!audioDecision.allowed) {
        closeWithError('VOICE_RATE_LIMITED', audioDecision.message, 1008, 'audio-rate-limited')
        return
      }
      if (chunk.byteLength === 0 || stream?.browser || mockActive) return
      resetIdleTimer()
      if (activeSession !== null) {
        activeSession.feedAudio(chunk)
        stream?.audio(chunk.byteLength)
      } else if (openingPromise !== null && pendingBinaryBytes + chunk.byteLength <= MAX_PENDING_BINARY_BYTES) {
        pendingBinary.push(chunk)
        pendingBinaryBytes += chunk.byteLength
      } else if (stream) {
        closeWithError('AMBIENT_SCRIBE_CONFLICT', '听写音频不连续', 1008, 'audio-gap')
      }
      return
    }

    const rawText = typeof data === 'string'
      ? data
      : Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Buffer.from(rawDataToUint8Array(data)).toString('utf8')

    let parsedJson: unknown
    try { parsedJson = JSON.parse(rawText) } catch { parsedJson = undefined }
    const parsed = voiceSttClientMessageSchema.safeParse(parsedJson)
    const transcript = stream?.browser && parsed.data?.type === 'browser'
    const decision = transcript ? lease.consumeAudio(Buffer.byteLength(rawText)) : lease.consumeControl()
    if (!decision.allowed) {
      closeWithError('VOICE_RATE_LIMITED', decision.message, 1008, transcript ? 'transcript-rate-limited' : 'control-rate-limited')
      return
    }
    if (!parsed.success) {
      sendJson(ws, { type: 'error', code: 'INVALID_MESSAGE', message: parsedJson === undefined ? 'Voice control frame must be valid JSON.' : 'Invalid voice control payload.' })
      return
    }

    resetIdleTimer()
    const message = parsed.data
    if (message.type === 'exam-boundary') {
      if (isPrevisit) {
        closeWithError('INVALID_MESSAGE', '预问诊不支持该语音指令', 1008, 'invalid-previsit-control')
        return
      }
      if (stream && !stream.browser && activeSession && assertVoicePolicyActive()) stream.boundary(message.revision)
      return
    }
    if (message.type === 'browser') {
      if (isPrevisit) {
        closeWithError('INVALID_MESSAGE', '预问诊不支持该语音指令', 1008, 'invalid-previsit-control')
        return
      }
      if (stream?.browser && assertVoicePolicyActive()) {
        stream.save([{ id: message.id, text: message.text, finalized: message.finalized, timing: { status: 'unknown' } }])
      }
      return
    }
    if (message.type === 'start') {
      if (isPrevisit) {
        if (
          patientStarted
          || message.mode !== 'hold'
          || message.apiKey !== undefined
          || message.workspace !== undefined
          || message.ambient !== undefined
        ) {
          closeWithError('INVALID_MESSAGE', '预问诊仅支持单次听写', 1008, 'invalid-previsit-mode')
          return
        }
        patientStarted = true
      }
      if (!assertVoicePolicyActive()) return
      teardownSession('cancel')
      if (previsitMockStt) {
        mockActive = true
        sendJson(ws, { type: 'ready', provider: 'server', mode: 'hold', sampleRate: VOICE_SAMPLE_RATE })
        return
      }
      if (!isPrevisit && message.ambient) {
        try {
          if (!ambient || !actor || message.mode !== 'continuous') throw new AmbientError('AMBIENT_SCRIBE_FORBIDDEN', 403)
          stream = ambient.bind(actor, message.ambient, () => closeWithError('AMBIENT_SCRIBE_CLOSED', '听写已停止', 1000, 'scribe-closed'))
          if (stream.browser) {
            if (assertVoicePolicyActive()) sendJson(ws, { type: 'ready', provider: 'server', mode: 'continuous', sampleRate: VOICE_SAMPLE_RATE })
            return
          }
        } catch (error) {
          closeWithError(error instanceof AmbientError ? error.code : 'AMBIENT_SCRIBE_FORBIDDEN', '听写未授权', 1008, 'scribe-denied')
          return
        }
      }
      const mode = isPrevisit ? 'hold' : message.mode
      const currentGen = generation
      const controller = new AbortController()
      openingAbort = controller
      openingPromise = voice.openSttSession({
        mode,
        languageHints: message.languageHints,
        overrides: isPrevisit
          ? previsitSttOverrides
          : {
              actorId,
              ...(message.apiKey === undefined ? {} : { apiKey: message.apiKey }),
              ...(message.workspace === undefined ? {} : { workspace: message.workspace }),
            },
        signal: controller.signal,
        callbacks: {
          onReady: () => {
            if (closed || currentGen !== generation) return
            sendJson(ws, { type: 'ready', provider: 'server', mode, sampleRate: VOICE_SAMPLE_RATE })
          },
          onInterim: (text, segments) => {
            if (closed || currentGen !== generation || (stream && !assertVoicePolicyActive())) return
            stream?.save(segments)
            sendJson(ws, { type: 'interim', text, segments })
          },
          onFinal: (text, segments) => {
            if (closed || currentGen !== generation || (stream && !assertVoicePolicyActive()) || !hasAccess()) return
            stream?.save(segments)
            sendJson(ws, { type: 'final', text, segments })
          },
          onEmpty: () => {
            if (closed || currentGen !== generation) return
            sendJson(ws, { type: 'empty' })
          },
          onError: (code, errorMessage) => {
            if (closed || currentGen !== generation) return
            sendJson(ws, {
              type: 'error',
              code,
              message: isPrevisit ? formatPrevisitVoiceError(code) : errorMessage,
            })
          },
        },
      }).then((session) => {
        if (closed || currentGen !== generation) {
          session.cancel()
          return
        }
        if (!assertVoicePolicyActive()) {
          session.cancel()
          return
        }
        activeSession = session
        for (const chunk of pendingBinary) {
          if (!assertVoicePolicyActive()) return
          session.feedAudio(chunk)
          stream?.audio(chunk.byteLength)
        }
        clearPendingBinary()
      }).catch((error: unknown) => {
        if (closed || currentGen !== generation) return
        clearPendingBinary()
        const code = error instanceof VoiceServiceError || error instanceof DeploymentPolicyError || error instanceof CredentialStoreError
          ? error.code
          : 'VOICE_UPSTREAM_FAILED'
        const errorMessage = error instanceof Error ? error.message : 'Failed to start voice recognition'
        sendJson(ws, {
          type: 'error',
          code,
          message: isPrevisit ? formatPrevisitVoiceError(code) : errorMessage,
        })
      }).finally(() => {
        if (openingAbort === controller) {
          openingAbort = null
        }
        if (currentGen === generation) {
          openingPromise = null
        }
      })
      return
    }

    if (message.type === 'commit') {
      if (!assertVoicePolicyActive()) return
      if (mockActive) {
        mockActive = false
        if (hasAccess()) {
          const text = '模拟语音听写内容'
          sendJson(ws, {
            type: 'final',
            text,
            segments: [{ id: 'mock-1', text, finalized: true, timing: { status: 'unknown' } }],
          })
        }
        return
      }
      if (activeSession !== null) {
        activeSession.commit()
      } else if (openingPromise !== null) {
        const expectedGen = generation
        void openingPromise.then(() => {
          if (!closed && expectedGen === generation && activeSession !== null && assertVoicePolicyActive()) {
            activeSession.commit()
          }
        })
      }
      return
    }

    if (message.type === 'cancel') {
      mockActive = false
      teardownSession('cancel')
      return
    }

    if (message.type === 'stop') {
      if (!assertVoicePolicyActive()) return
      if (mockActive) {
        mockActive = false
        if (hasAccess()) {
          const text = '模拟语音听写内容'
          sendJson(ws, {
            type: 'final',
            text,
            segments: [{ id: 'mock-1', text, finalized: true, timing: { status: 'unknown' } }],
          })
        }
        return
      }
      if (activeSession !== null) {
        activeSession.stop()
      } else if (openingPromise !== null) {
        const expectedGen = generation
        void openingPromise.then(() => {
          if (!closed && expectedGen === generation && activeSession !== null && assertVoicePolicyActive()) {
            activeSession.stop()
          }
        })
      } else {
        teardownSession('close')
      }
    }
  })
}

export function attachVoiceSttWebSocket(
  server: HttpServer,
  options: {
    identity: IdentityPort
    voice: VoicePort
    patientChannel?: PatientChannelPort | undefined
    deploymentPolicy?: DeploymentPolicyGuard | undefined
    limiter?: VoiceRateLimiter | undefined
    ambient?: AmbientScribeService | undefined
    resolvePrevisitVoice?: ((workspaceId: string, capability: 'stt' | 'tts') => PrevisitRuntimeVoiceTarget) | undefined
  },
): WebSocketServer {
  const limiter = options.limiter ?? options.voice.limiter ?? new VoiceRateLimiter()
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    handleProtocols: (protocols, req) => {
      try {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        if (pathname === PREVISIT_VOICE_STT_PATH) {
          return protocols.has('cm-previsit-v1') ? 'cm-previsit-v1' : false
        }
      } catch {
        return false
      }
      return protocols.values().next().value ?? false
    },
  })

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname: string
    try {
      pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      return
    }
    const isPrevisit = pathname === PREVISIT_VOICE_STT_PATH
    if (!isPrevisit && pathname !== '/api/voice/stt') return

    // Guard the raw upgrade socket against unhandled ECONNRESET while async auth resolves.
    const onPreUpgradeError = () => {
      try {
        socket.destroy()
      } catch {
        // Ignore teardown errors on already-closed sockets.
      }
    }
    socket.once('error', onPreUpgradeError)

    const headers = incomingMessageToHeaders(request)
    void (async () => {
      let actorId: string
      let actor: ActorContext | undefined
      let verifyPrevisit: (() => void) | undefined
      let previsitSttOverrides: VoiceCredentialOverrides | undefined
      let previsitMockStt = false
      try {
        if (isPrevisit) {
          options.identity.assertTrustedMutation(new Headers({ origin: headers.get('origin') ?? '' }))
          const channel = options.patientChannel
          if (!channel || request.url !== PREVISIT_VOICE_STT_PATH) {
            rejectUpgrade(socket, 403, 'Previsit voice unavailable')
            return
          }
          const rawProtocols = headers.get('sec-websocket-protocol')
          const rawPageHeader = headers.get('x-patient-page')
          let page: string
          if (rawProtocols !== null) {
            const protocols = rawProtocols.split(',').map(item => item.trim())
            const binding = z.tuple([z.literal('cm-previsit-v1'), z.uuid()]).safeParse(protocols)
            if (!binding.success) {
              rejectUpgrade(socket, 403, 'Previsit voice unavailable')
              return
            }
            page = binding.data[1]
            if (rawPageHeader !== null && rawPageHeader !== page) {
              rejectUpgrade(socket, 403, '无权处理该事项', { code: 'PATIENT_CHANNEL_SCOPE_DENIED' })
              return
            }
          } else if (rawPageHeader !== null) {
            const parsedPage = z.uuid().safeParse(rawPageHeader)
            if (!parsedPage.success) {
              rejectUpgrade(socket, 403, 'Previsit voice unavailable')
              return
            }
            page = parsedPage.data
          } else {
            rejectUpgrade(socket, 403, 'Previsit voice unavailable')
            return
          }
          const session = requirePrevisitSession(channel, headers, page, true)
          const sttTarget = options.resolvePrevisitVoice?.(session.workspaceId, 'stt') ?? { mode: 'inherit' }
          if (isUnsupportedCustomVoiceTarget(sttTarget)) {
            rejectUpgrade(socket, 503, 'Speech recognition provider is not supported by the current voice gateway', {
              code: 'VOICE_PROVIDER_UNCONFIGURED',
            })
            return
          }
          if (sttTarget.mode === 'mock') {
            previsitMockStt = true
          } else {
            previsitSttOverrides = buildPrevisitVoiceOverrides(sttTarget, 'stt')
            const config = options.voice.getConfig(previsitSttOverrides)
            if (!config.sttAvailable) {
              if (config.policyDisabled || !config.browserFallbackAllowed) {
                options.deploymentPolicy?.assertAllowed('cloud-and-browser-voice')
              }
              rejectUpgrade(socket, 503, 'Speech recognition is not configured', {
                code: 'VOICE_PROVIDER_UNCONFIGURED',
              })
              return
            }
          }
          actorId = `previsit:${session.sessionId}`
          verifyPrevisit = () => {
            requirePrevisitSession(channel, headers, page, false)
          }
        } else {
          options.identity.assertTrustedMutation(headers)
          const role = new URL(request.url ?? '/', 'http://localhost').searchParams.get('practitionerRoleId')
          if (role) headers.set('X-ClinMesh-Practitioner-Role', role)
          const session = await options.identity.resolveSessionContext(headers)
          actor = session.actor
          actorId = actor.actorId
          assertSttAdmission(options.voice, { ...extractVoiceCredentialOverrides(headers), actorId }, options.deploymentPolicy)
        }
      } catch (error) {
        if (error instanceof DeploymentPolicyError) {
          rejectUpgrade(socket, 403, error.message, { code: error.code })
        } else if (error instanceof IdentityError) {
          const status = error.status === 401 ? 401 : error.status === 429 ? 429 : 403
          rejectUpgrade(socket, status, error.message, { code: error.code })
        } else {
          rejectUpgrade(socket, 401, 'Authentication required for voice stream', { code: 'UNAUTHORIZED' })
        }
        return
      }

      if (socket.destroyed || !socket.writable) {
        return
      }

      const acquired = limiter.acquireSttConnection(actorId)
      if (!acquired.allowed) {
        rejectUpgrade(socket, 429, acquired.message, {
          code: acquired.reason === 'concurrency-limit' ? 'VOICE_CONCURRENCY_LIMIT' : 'VOICE_RATE_LIMITED',
          retryAfterSec: acquired.retryAfterSec,
        })
        return
      }

      const lease = acquired.lease
      const releaseSlot = () => {
        lease.release()
      }
      socket.once('close', releaseSlot)
      socket.once('error', releaseSlot)
      socket.off('error', onPreUpgradeError)

      try {
        wss.handleUpgrade(request, socket, head, (ws) => {
          handleVoiceSttConnection(
            ws,
            options.voice,
            lease,
            limiter.config.sttIdleTimeoutMs,
            actor,
            isPrevisit ? undefined : options.ambient,
            options.deploymentPolicy,
            verifyPrevisit,
            previsitSttOverrides,
            previsitMockStt,
          )
        })
      } catch {
        releaseSlot()
        rejectUpgrade(socket, 500, 'Failed to establish voice WebSocket connection', {
          code: 'VOICE_UPGRADE_FAILED',
        })
      }
    })()
  }

  server.on('upgrade', onUpgrade)
  server.once('close', () => {
    server.off('upgrade', onUpgrade)
    for (const client of wss.clients) {
      try { client.close(1001, 'server-closing') } catch { /* ignore */ }
    }
    wss.close()
  })

  return wss
}
