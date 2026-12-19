import { randomUUID } from 'node:crypto'
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  syncActiveVoiceProviderResponseSchema,
  VOICE_PRE_CONNECT_BUFFER_MAX_BYTES,
  voiceCloseReasonSchema,
  voiceSttClientMessageSchema,
  voiceSynthesizeRequestSchema,
  type VoiceCloseReason,
  type VoiceSttServerMessage,
} from '@clinmesh/contracts/voice'
import { Hono, type Context } from 'hono'
import { parse as parseCookies } from 'hono/utils/cookie'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import {
  apiErrorBody,
  invalidInputResponse,
} from '../../../http/http-helpers.ts'
import { extractVoiceCredentialOverrides } from '../../../infrastructure/voice/bailian-voice-config.ts'
import { IdentityError, type IdentityPort, type PatientChannelPort } from '../../identity/index.ts'
import {
  VoiceRateLimiter,
  VoiceServiceError,
  type ParaformerSession,
  type ParaformerSessionTelemetry,
  type SttConnectionLease,
  type VoiceCredentialOverrides,
  type VoicePort,
} from '../ports.ts'

const MAX_STT_SESSION_MS = 10 * 60 * 1_000
const MAX_PENDING_BINARY_BYTES = Math.max(512 * 1024, VOICE_PRE_CONNECT_BUFFER_MAX_BYTES)
const MAX_WS_PAYLOAD_BYTES = 256 * 1024

function classifyVoiceUserAgent(userAgent: string | null): string {
  if (!userAgent) return 'unknown'
  const wechat = /MicroMessenger\/(\d+)/i.exec(userAgent)
  if (wechat !== null) {
    if (/iPhone|iPad|iPod/i.test(userAgent)) return `ios-wechat/${wechat[1]}`
    if (/Android/i.test(userAgent)) return `android-wechat/${wechat[1]}`
    return `wechat/${wechat[1]}`
  }
  if (/iPhone|iPad|iPod/i.test(userAgent)) {
    if (/CriOS\/(\d+)/i.test(userAgent)) return 'ios-chrome'
    const safari = /Version\/(\d+)/i.exec(userAgent)
    return safari ? `ios-safari/${safari[1]}` : 'ios-other'
  }
  if (/Android/i.test(userAgent)) {
    return /Chrome\/\d+/i.test(userAgent) ? 'android-chrome' : 'android-other'
  }
  const chrome = /Chrome\/(\d+)/i.exec(userAgent)
  if (chrome !== null) return `desktop-chrome/${chrome[1]}`
  return 'other'
}

function voiceErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage, error)
  }
  if (error instanceof VoiceServiceError && error.retryAfterSec !== undefined) {
    context.header('Retry-After', String(error.retryAfterSec))
  }
  if (error instanceof IdentityError || error instanceof VoiceServiceError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  throw error
}

const previsitTtsSchema = voiceSynthesizeRequestSchema.pick({ text: true })
const previsitVoicePath = '/api/patient-channel/previsit/voice'

function requirePrevisit(channel: PatientChannelPort, headers: Headers, page: string, write = false) {
  const usage = write ? 'write' : undefined
  const cookieHeader = headers.get('cookie') ?? ''
  const session = channel.authenticateCookieHeader !== undefined
    ? channel.authenticateCookieHeader(cookieHeader, page, usage)
    : channel.authenticate(parseCookies(cookieHeader, 'cm_patient').cm_patient ?? '', page, usage)
  if (session.scopeKind !== 'previsit') {
    throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
  }
  return session
}

export interface VoiceRouterDeps {
  readonly patientChannel?: PatientChannelPort | undefined
  readonly identity: IdentityPort
  readonly voice: VoicePort
}

export function createVoiceRouter(deps: VoiceRouterDeps): Hono {
  const router = new Hono()
  const { identity, voice } = deps
  const limiter = voice.limiter ?? new VoiceRateLimiter()

  const patientChannel = deps.patientChannel
  if (patientChannel) {
    router.get(previsitVoicePath, context => {
      context.header('Cache-Control', 'no-store')
      try {
        const session = requirePrevisit(patientChannel, context.req.raw.headers, context.req.header('x-patient-page') ?? '')
        const available = voice.isPrevisitVoiceAvailable
          ? voice.isPrevisitVoiceAvailable(session.workspaceId, session.sessionId)
          : voice.getConfig().serverTokenConfigured
        return context.json({ available })
      } catch (error) {
        return voiceErrorResponse(context, error)
      }
    })
  }

  router.get('/api/voice/config', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      await identity.resolveSessionContext(context.req.raw.headers)
      const overrides = extractVoiceCredentialOverrides(context.req.raw.headers)
      return context.json(voice.getConfig(overrides))
    } catch (error) {
      return voiceErrorResponse(context, error)
    }
  })

  router.post('/api/voice/active', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const session = await identity.resolveSessionContext(context.req.raw.headers)
      const overrides = extractVoiceCredentialOverrides(context.req.raw.headers)
      const restore = context.req.header('x-clinmesh-voice-restore') === '1'
      if (restore && (
        context.req.header('x-clinmesh-restore-workspace') !== session.actor.workspaceId
        || context.req.header('x-clinmesh-restore-user') !== session.user.id
      )) {
        throw new VoiceServiceError('VOICE_FORBIDDEN', '登录身份或工作区已变更，无法恢复语音配置', 403)
      }
      const serverConfigured = voice.getConfig().serverTokenConfigured
      const result = voice.syncWorkspaceVoiceOverrides?.(session.actor.workspaceId, overrides, { restore }) ?? {
        synced: false,
        bailianConfigured: serverConfigured,
        source: serverConfigured ? 'server-env' : 'unconfigured',
      }
      return context.json(syncActiveVoiceProviderResponseSchema.parse(result))
    } catch (error) {
      return voiceErrorResponse(context, error)
    }
  })

  async function synthesize(context: Context, channel?: PatientChannelPort) {
    context.header('Cache-Control', 'no-store')
    try {
      const headers = context.req.raw.headers
      identity.assertTrustedMutation(headers)
      const patient = channel && requirePrevisit(channel, headers, headers.get('x-patient-page') ?? '', true)
      const staff = patient ? undefined : await identity.resolveSessionContext(headers)
      const body = (patient ? previsitTtsSchema : voiceSynthesizeRequestSchema).parse(await context.req.json())
      const overrides = patient
        ? voice.resolvePrevisitVoiceOverrides?.(patient.workspaceId, patient.sessionId)
        : extractVoiceCredentialOverrides(headers)
      const acquired = limiter.acquireTtsRequest(patient ? 'previsit:' + patient.sessionId : staff!.actor.actorId)
      if (!acquired.allowed) {
        throw new VoiceServiceError(
          acquired.reason === 'concurrency-limit' ? 'VOICE_CONCURRENCY_LIMIT' : 'VOICE_RATE_LIMITED',
          acquired.message,
          429,
          acquired.retryAfterSec,
        )
      }
      try {
        const result = await voice.synthesize(body, overrides, context.req.raw.signal)
        if (staff && overrides?.apiKey?.trim()) {
          const rawWorkspace = overrides.workspace?.trim()
          const boundedOverrides: VoiceCredentialOverrides = {
            apiKey: overrides.apiKey.trim(),
            ...(rawWorkspace && rawWorkspace.length <= 128 ? { workspace: rawWorkspace } : {}),
          }
          try {
            voice.syncWorkspaceVoiceOverrides?.(staff.actor.workspaceId, boundedOverrides)
          } catch {
            // Best-effort workspace warmup after successful synthesis.
          }
        }
        const wavBuffer = new ArrayBuffer(result.wav.byteLength)
        new Uint8Array(wavBuffer).set(result.wav)
        return new Response(wavBuffer, {
          status: 200,
          headers: {
            'Cache-Control': 'no-store',
            'Content-Type': 'audio/wav',
            'X-ClinMesh-Voice-Model': result.voice,
          },
        })
      } finally {
        acquired.lease.release()
      }
    } catch (error) {
      return voiceErrorResponse(context, error, 'The voice synthesis request is invalid')
    }
  }

  router.post('/api/voice/tts', context => synthesize(context))
  if (patientChannel) {
    router.post(previsitVoicePath + '/tts', context => synthesize(context, patientChannel))
  }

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
  status: 401 | 403 | 429 | 500,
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
        : 'Internal Server Error'
  const code = options?.code ?? (
    status === 401
      ? 'UNAUTHORIZED'
      : status === 403
        ? 'FORBIDDEN'
        : status === 429
          ? 'VOICE_RATE_LIMITED'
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

function formatPrevisitVoiceError(code: string): string {
  switch (code) {
    case 'VOICE_UPSTREAM_AUTH_FAILED':
      return '院内语音服务鉴权失败，请检查工作台百炼 API Key 后重试，或直接输入文字。'
    case 'VOICE_UPSTREAM_TIMEOUT':
      return '连接院内语音服务超时，请稍后重试或直接输入文字。'
    case 'VOICE_PROVIDER_UNCONFIGURED':
      return '院内语音服务尚未配置，请在工作台保存百炼 API Key 后重试，或直接输入文字。'
    default:
      return '语音识别服务暂不可用，请稍后重试或直接输入文字。'
  }
}

function handleVoiceSttConnection(
  ws: WebSocket,
  voice: VoicePort,
  lease: SttConnectionLease,
  idleTimeoutMs: number,
  verifyPrevisit?: () => void,
  resolvePrevisitOverrides?: () => VoiceCredentialOverrides | undefined,
  telemetryMeta?: {
    readonly isPrevisit?: boolean | undefined
    readonly browserClass?: string | undefined
    readonly authMs?: number | undefined
  },
): void {
  const connectionId = randomUUID().slice(0, 12)
  const wsOpenAtMs = performance.now()
  const roundMs = (value: number) => Math.max(0, Math.round(value))

  let activeSession: ParaformerSession | null = null
  let openingPromise: Promise<void> | null = null
  let openingAbort: AbortController | null = null
  let generation = 0
  let closed = false
  let patientStarted = false
  let nextSessionCheck = 0
  let pendingBinaryBytes = 0
  const pendingBinary: Uint8Array[] = []
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  let startReceivedMs: number | undefined
  let asrTaskStartedMs: number | undefined
  let firstAudioReceivedMs: number | undefined
  let firstPartialSentMs: number | undefined
  let finalSentMs: number | undefined
  let framesReceived = 0
  let audioBytesReceived = 0
  let droppedPendingBytes = 0
  let downstreamCount = 0
  let latestTraceId: string | undefined
  let latestRecordingId: string | undefined
  let latestTaskId: string | undefined
  let lastSessionTelemetry: ParaformerSessionTelemetry | undefined
  let explicitCloseCategory: VoiceCloseReason | string | undefined
  let wsCloseCode: number | undefined
  let wsCloseReason = ''
  let telemetryLogged = false

  const emitConnectionTelemetry = () => {
    if (telemetryLogged || !telemetryMeta?.isPrevisit || process.env.VITEST !== undefined) return
    telemetryLogged = true
    let closeCategory = explicitCloseCategory ?? lastSessionTelemetry?.closeReason
    if (closeCategory === undefined) {
      if (startReceivedMs === undefined) closeCategory = 'CLIENT_CLOSED_BEFORE_START'
      else if (asrTaskStartedMs === undefined) closeCategory = 'CLIENT_CLOSED_BEFORE_READY'
      else if (framesReceived === 0) closeCategory = 'CLIENT_CLOSED_BEFORE_AUDIO'
      else if (finalSentMs !== undefined) closeCategory = 'USER_RELEASED'
      else closeCategory = 'NETWORK_DISCONNECTED'
    }
    console.info('[previsit-voice] session', {
      connectionId,
      ...(latestTraceId === undefined ? {} : { traceId: latestTraceId }),
      ...(latestRecordingId === undefined ? {} : { recordingId: latestRecordingId }),
      ...(latestTaskId === undefined ? {} : { taskId: latestTaskId }),
      browserClass: telemetryMeta.browserClass ?? 'unknown',
      authMs: telemetryMeta.authMs,
      totalConnMs: roundMs(performance.now() - wsOpenAtMs),
      states: {
        wsOpen: true,
        authenticated: true,
        startReceived: startReceivedMs !== undefined,
        asrTaskStarted: asrTaskStartedMs !== undefined,
        firstAudioReceived: firstAudioReceivedMs !== undefined,
        finalSent: finalSentMs !== undefined,
      },
      milestonesMs: {
        ...(startReceivedMs === undefined ? {} : { startReceivedMs }),
        ...(asrTaskStartedMs === undefined ? {} : { asrTaskStartedMs }),
        ...(firstAudioReceivedMs === undefined ? {} : { firstAudioReceivedMs }),
        ...(firstPartialSentMs === undefined ? {} : { firstPartialSentMs }),
        ...(finalSentMs === undefined ? {} : { finalSentMs }),
      },
      ...(lastSessionTelemetry === undefined ? {} : { upstream: lastSessionTelemetry }),
      framesReceived,
      audioBytesReceived,
      droppedPendingBytes,
      downstreamCount,
      ...(wsCloseCode === undefined ? {} : { wsCloseCode }),
      ...(wsCloseReason.length === 0 ? {} : { wsCloseReason }),
      closeCategory,
    })
  }

  const clearPendingBinary = () => {
    pendingBinary.length = 0
    pendingBinaryBytes = 0
  }

  const teardownSession = (mode: 'close' | 'cancel') => {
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
      else current.close()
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
    explicitCloseCategory ??= wsReason === 'session-timeout'
      ? 'SESSION_TIMEOUT'
      : wsReason === 'idle-timeout'
        ? 'IDLE_TIMEOUT'
        : wsReason === 'previsit-ended'
          ? 'PREVISIT_ENDED'
          : code
    clearTimers()
    sendJson(ws, { type: 'error', code, message })
    teardownSession(teardownMode)
    lease.release()
    emitConnectionTelemetry()
    try { ws.close(wsCode, wsReason) } catch { /* ignore */ }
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
    emitConnectionTelemetry()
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

  ws.on('close', (code, reasonBuf) => {
    wsCloseCode = code
    // A peer can send arbitrary text. Keep only known client labels in telemetry.
    const reason = reasonBuf.toString('utf8')
    const knownReason = voiceCloseReasonSchema.safeParse(reason.toUpperCase())
    wsCloseReason = knownReason.success
      ? knownReason.data
      : ['done', 'empty', 'permission-only', 'cancel', 'retry'].includes(reason) ? reason : ''
    cleanup()
  })
  ws.on('error', () => {
    explicitCloseCategory ??= 'NETWORK_DISCONNECTED'
    cleanup()
  })

  const hasAccess = () => {
    if (!verifyPrevisit) return true
    try {
      verifyPrevisit()
      return true
    } catch {
      closeWithError('PATIENT_CHANNEL_ENTRY_INVALID', '预问诊已结束', 1008, 'previsit-ended')
      return false
    }
  }

  ws.on('message', (data, isBinary) => {
    if (closed) return

    if (verifyPrevisit && (!isBinary || Date.now() >= nextSessionCheck)) {
      if (!hasAccess()) return
      nextSessionCheck = Date.now() + 1000
    }

    if (isBinary) {
      const chunk = rawDataToUint8Array(data)
      const audioDecision = lease.consumeAudio(chunk.byteLength)
      if (!audioDecision.allowed) {
        closeWithError('VOICE_RATE_LIMITED', audioDecision.message, 1008, 'audio-rate-limited')
        return
      }
      if (chunk.byteLength === 0) return
      framesReceived += 1
      audioBytesReceived += chunk.byteLength
      if (firstAudioReceivedMs === undefined) {
        firstAudioReceivedMs = roundMs(performance.now() - wsOpenAtMs)
      }
      resetIdleTimer()
      if (activeSession !== null) {
        activeSession.feedAudio(chunk)
      } else if (openingPromise !== null && pendingBinaryBytes + chunk.byteLength <= MAX_PENDING_BINARY_BYTES) {
        pendingBinary.push(chunk)
        pendingBinaryBytes += chunk.byteLength
      } else if (openingPromise !== null) {
        droppedPendingBytes += chunk.byteLength
      }
      return
    }

    const controlDecision = lease.consumeControl()
    if (!controlDecision.allowed) {
      closeWithError('VOICE_RATE_LIMITED', controlDecision.message, 1008, 'control-rate-limited')
      return
    }

    const rawText = typeof data === 'string'
      ? data
      : Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Buffer.from(rawDataToUint8Array(data)).toString('utf8')

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawText)
    } catch {
      sendJson(ws, { type: 'error', code: 'INVALID_MESSAGE', message: 'Voice control frame must be valid JSON.' })
      return
    }

    const parsed = voiceSttClientMessageSchema.safeParse(parsedJson)
    if (!parsed.success) {
      sendJson(ws, { type: 'error', code: 'INVALID_MESSAGE', message: 'Invalid voice control payload.' })
      return
    }

    resetIdleTimer()
    const message = parsed.data
    if (message.type === 'start') {
      if (verifyPrevisit) {
        if (patientStarted || message.mode !== 'hold' || message.apiKey || message.workspace) {
          closeWithError('INVALID_MESSAGE', '预问诊仅支持单次听写', 1008, 'invalid-previsit-mode')
          return
        }
        patientStarted = true
      }
      startReceivedMs ??= roundMs(performance.now() - wsOpenAtMs)
      latestTraceId = message.traceId
      latestRecordingId = message.recordingId
      teardownSession('cancel')
      const currentGen = generation
      const controller = new AbortController()
      openingAbort = controller
      openingPromise = voice.openSttSession({
        mode: message.mode,
        languageHints: message.languageHints,
        traceId: message.traceId,
        recordingId: message.recordingId,
        onTelemetry: (telemetry) => {
          lastSessionTelemetry = telemetry
          latestTaskId = telemetry.taskId
        },
        overrides: verifyPrevisit
          ? resolvePrevisitOverrides?.()
          : {
              ...(message.apiKey === undefined ? {} : { apiKey: message.apiKey }),
              ...(message.workspace === undefined ? {} : { workspace: message.workspace }),
            },
        signal: controller.signal,
        callbacks: {
          onReady: () => {
            if (closed || currentGen !== generation) return
            asrTaskStartedMs ??= roundMs(performance.now() - wsOpenAtMs)
            downstreamCount += 1
            sendJson(ws, { type: 'ready', provider: 'paraformer-realtime-v2', mode: message.mode })
          },
          onInterim: (text) => {
            if (closed || currentGen !== generation) return
            firstPartialSentMs ??= roundMs(performance.now() - wsOpenAtMs)
            downstreamCount += 1
            sendJson(ws, { type: 'interim', text })
          },
          onFinal: (text) => {
            if (closed || currentGen !== generation || !hasAccess()) return
            finalSentMs ??= roundMs(performance.now() - wsOpenAtMs)
            downstreamCount += 1
            explicitCloseCategory ??= 'USER_RELEASED'
            sendJson(ws, { type: 'final', text })
          },
          onEmpty: () => {
            if (closed || currentGen !== generation) return
            finalSentMs ??= roundMs(performance.now() - wsOpenAtMs)
            downstreamCount += 1
            explicitCloseCategory ??= framesReceived === 0 ? 'NO_AUDIO_FRAME' : 'USER_RELEASED'
            sendJson(ws, { type: 'empty' })
          },
          onError: (code, errorMessage) => {
            if (closed || currentGen !== generation) return
            downstreamCount += 1
            explicitCloseCategory ??= code === 'VOICE_UPSTREAM_TIMEOUT' ? 'ASR_TASK_TIMEOUT' : 'UPSTREAM_ERROR'
            sendJson(ws, { type: 'error', code, message: verifyPrevisit ? formatPrevisitVoiceError(code) : errorMessage })
          },
        },
      }).then((session) => {
        if (closed || currentGen !== generation) {
          session.cancel()
          return
        }
        activeSession = session
        if (session.taskId !== undefined) latestTaskId = session.taskId
        for (const chunk of pendingBinary) {
          session.feedAudio(chunk)
        }
        clearPendingBinary()
      }).catch((error: unknown) => {
        if (closed || currentGen !== generation) return
        clearPendingBinary()
        const code = error instanceof VoiceServiceError ? error.code : 'VOICE_UPSTREAM_FAILED'
        const errorMessage = error instanceof Error ? error.message : 'Failed to start voice recognition'
        explicitCloseCategory ??= code === 'VOICE_UPSTREAM_AUTH_FAILED'
          ? 'WS_AUTH_FAILED'
          : code === 'VOICE_UPSTREAM_TIMEOUT'
            ? 'ASR_CONNECT_TIMEOUT'
            : 'UPSTREAM_ERROR'
        downstreamCount += 1
        sendJson(ws, { type: 'error', code, message: verifyPrevisit ? formatPrevisitVoiceError(code) : errorMessage })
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
      if (activeSession !== null) {
        activeSession.commit()
      } else if (openingPromise !== null) {
        const expectedGen = generation
        void openingPromise.then(() => {
          if (!closed && expectedGen === generation && activeSession !== null) {
            activeSession.commit()
          }
        })
      }
      return
    }

    if (message.type === 'cancel') {
      explicitCloseCategory = 'USER_CANCELLED'
      teardownSession('cancel')
      return
    }

    if (message.type === 'stop') {
      if (activeSession !== null) {
        activeSession.close()
      } else if (openingPromise !== null) {
        const expectedGen = generation
        void openingPromise.then(() => {
          if (!closed && expectedGen === generation && activeSession !== null) {
            activeSession.close()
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
    limiter?: VoiceRateLimiter | undefined
  },
): WebSocketServer {
  const limiter = options.limiter ?? options.voice.limiter ?? new VoiceRateLimiter()
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    handleProtocols: (protocols, req) => {
      try {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        if (pathname === previsitVoicePath) {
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
    const previsit = pathname === previsitVoicePath
    if (!previsit && pathname !== '/api/voice/stt') return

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
    const upgradeStartMs = performance.now()
    const browserClass = classifyVoiceUserAgent(headers.get('user-agent'))
    const logUpgradeReject = (status: 401 | 403 | 429 | 500, code: string) => {
      if (previsit && process.env.VITEST === undefined) {
        console.warn('[previsit-voice] upgrade-rejected', { status, code, browserClass })
      }
    }
    void (async () => {
      let actorId: string
      let verifyPrevisit: (() => void) | undefined
      let resolvePrevisitOverrides: (() => VoiceCredentialOverrides | undefined) | undefined
      try {
        if (previsit) {
          options.identity.assertTrustedMutation(new Headers({ origin: headers.get('origin') ?? '' }))
          const channel = options.patientChannel
          // Browsers cannot supply X-Patient-Page on an upgrade. Echo only the fixed first protocol.
          const protocols = (headers.get('sec-websocket-protocol') ?? '').split(',').map(s => s.trim())
          const binding = z.tuple([z.literal('cm-previsit-v1'), z.uuid()]).safeParse(protocols)
          if (!channel || !binding.success || request.url !== previsitVoicePath) {
            logUpgradeReject(403, 'FORBIDDEN')
            rejectUpgrade(socket, 403, 'Previsit voice unavailable')
            return
          }
          const page = binding.data[1]
          const session = requirePrevisit(channel, headers, page, true)
          const available = options.voice.isPrevisitVoiceAvailable
            ? options.voice.isPrevisitVoiceAvailable(session.workspaceId, session.sessionId)
            : options.voice.getConfig().serverTokenConfigured
          if (!available) {
            logUpgradeReject(403, 'VOICE_PROVIDER_UNCONFIGURED')
            rejectUpgrade(socket, 403, 'Previsit voice unavailable')
            return
          }
          actorId = 'previsit:' + session.sessionId
          verifyPrevisit = () => { requirePrevisit(channel, headers, page) }
          resolvePrevisitOverrides = () => options.voice.resolvePrevisitVoiceOverrides?.(
            session.workspaceId,
            session.sessionId,
          )
        } else {
          options.identity.assertTrustedMutation(headers)
          const session = await options.identity.resolveSessionContext(headers)
          actorId = session.actor.actorId
        }
      } catch (error) {
        if (error instanceof IdentityError) {
          logUpgradeReject(error.status === 401 ? 401 : 403, error.code)
          rejectUpgrade(socket, error.status === 401 ? 401 : 403, error.message, { code: error.code })
        } else {
          logUpgradeReject(401, 'UNAUTHORIZED')
          rejectUpgrade(socket, 401, 'Authentication required for voice stream', { code: 'UNAUTHORIZED' })
        }
        return
      }

      if (socket.destroyed || !socket.writable) {
        return
      }

      const acquired = limiter.acquireSttConnection(actorId)
      if (!acquired.allowed) {
        const limitCode = acquired.reason === 'concurrency-limit' ? 'VOICE_CONCURRENCY_LIMIT' : 'VOICE_RATE_LIMITED'
        logUpgradeReject(429, limitCode)
        rejectUpgrade(socket, 429, acquired.message, {
          code: limitCode,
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
      const authMs = Math.max(0, Math.round(performance.now() - upgradeStartMs))

      try {
        wss.handleUpgrade(request, socket, head, (ws) => {
          handleVoiceSttConnection(
            ws,
            options.voice,
            lease,
            limiter.config.sttIdleTimeoutMs,
            verifyPrevisit,
            resolvePrevisitOverrides,
            { isPrevisit: previsit, browserClass, authMs },
          )
        })
      } catch {
        releaseSlot()
        logUpgradeReject(500, 'VOICE_UPGRADE_FAILED')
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
