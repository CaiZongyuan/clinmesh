import * as z from 'zod/mini'

export const VOICE_SAMPLE_RATE = 16_000 as const
export const VOICE_MAX_RECORDING_MS = 60_000 as const
export const VOICE_PRE_CONNECT_BUFFER_MAX_BYTES = 512 * 1024

const VOICE_CONFIG_ENDPOINT = '/api/patient-channel/previsit/voice'
const VOICE_STT_ENDPOINT = '/api/patient-channel/previsit/voice/stt'

const DEFAULT_SUPPORT_CACHE_TTL_MS = 30_000
const WS_CONNECT_SLOW_1S_MS = 1_000
const WS_CONNECT_SLOW_3S_MS = 3_000
const WS_CONNECT_TIMEOUT_MS = 12_000
const FINAL_RESULT_TIMEOUT_MS = 10_000
const BACKPRESSURE_HIGH_WATER_BYTES = 128_000
const INITIAL_IMMEDIATE_BURST_FRAMES = 5
const FAST_BACKLOG_LIMIT_FRAMES = 50
const FAST_BACKLOG_INTERVAL_MS = 10
const PACED_BACKLOG_INTERVAL_MS = 40
const AUTO_RETRY_DELAY_MS = 350

const voiceCapabilitySchema = z.object({
  available: z.boolean(),
  sttAvailable: z.optional(z.boolean()),
  ttsAvailable: z.optional(z.boolean()),
  browserFallbackAllowed: z.optional(z.boolean()),
})

const voiceSttServerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('interim'), text: z.string() }),
  z.object({ type: z.literal('final'), text: z.string() }),
  z.object({ type: z.literal('empty') }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
])

export interface PrevisitVoiceCapabilities {
  readonly available: boolean
  readonly sttAvailable: boolean
  readonly ttsAvailable: boolean
  readonly browserFallbackAllowed: boolean
}

export type VoiceCloseReason =
  | 'USER_RELEASED'
  | 'USER_CANCELLED'
  | 'POINTER_CANCELLED'
  | 'PAGE_HIDDEN'
  | 'NO_AUDIO_FRAME'
  | 'MIC_PERMISSION_DENIED'
  | 'MIC_PERMISSION_PROMPT_ONLY'
  | 'MIC_INTERRUPTED'
  | 'AUDIO_CONTEXT_SUSPENDED'
  | 'ASR_CONNECT_TIMEOUT'
  | 'ASR_TASK_TIMEOUT'
  | 'FINAL_RESULT_TIMEOUT'
  | 'NETWORK_DISCONNECTED'
  | 'UPSTREAM_ERROR'

export type PrevisitVoiceErrorReason =
  | 'permission-denied'
  | 'no-device'
  | 'not-supported'
  | 'network'
  | 'service-error'

export interface RecordedVoiceFrame {
  readonly seq: number
  readonly pcm: ArrayBuffer
  readonly bytes: number
  readonly rms: number
}

export interface RecordedVoiceClip {
  readonly recordingId: string
  readonly frames: readonly RecordedVoiceFrame[]
  readonly totalBytes: number
  readonly durationMs: number
  readonly createdAtMs: number
}

export interface PrevisitVoiceCallbacks {
  readonly onRecordingStarted?: () => void
  readonly onAudioLevel?: (rms: number) => void
  readonly onRemainingSeconds?: (secondsLeft: number) => void
  readonly onConnectionSlow?: (tier: 'slow-1s' | 'slow-3s') => void
  readonly onPermissionState?: (state: 'prompt' | 'granted') => void
  readonly onPermissionGrantedOnly?: () => void
  readonly onMicInterrupted?: (reason: 'ended' | 'muted') => void
  readonly onReady?: () => void
  readonly onInterim?: (text: string) => void
  readonly onResult: (text: string) => void
  readonly onEmpty?: () => void
  readonly onError: (reason: PrevisitVoiceErrorReason, message: string, retryClip?: RecordedVoiceClip) => void
}

export interface Dictation {
  stop(): void
  cancel(reason?: VoiceCloseReason): void
  isAwaitingPermission?: () => boolean
  markPermissionInterrupted?: () => void
  hasRecordedAudio?: () => boolean
}

export interface SpeechRecognitionResultEventLike {
  readonly resultIndex?: number
  readonly results: ArrayLike<{
    readonly isFinal?: boolean
    readonly 0?: { readonly transcript?: string }
  }>
}

export interface SpeechRecognitionErrorEventLike {
  readonly error?: string
}

export interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((event: SpeechRecognitionResultEventLike) => void) | null
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

export type SpeechRecognitionConstructorLike = new () => SpeechRecognitionLike

interface SupportCacheEntry {
  readonly capabilities: PrevisitVoiceCapabilities
  readonly checkedAtMs: number
}

interface CachedAudioState {
  ctx: AudioContext
  ctor: typeof AudioContext
}

const supportCache = new Map<string, SupportCacheEntry>()
let cachedAudio: CachedAudioState | undefined
let knownMicPermission: 'prompt' | 'granted' | 'denied' | 'unknown' = 'unknown'

const UNAVAILABLE_CAPABILITIES: PrevisitVoiceCapabilities = {
  available: false,
  sttAvailable: false,
  ttsAvailable: false,
  browserFallbackAllowed: true,
}

function nowEpochMs(): number {
  return Date.now()
}

function createOpaqueId(prefix: string): string {
  const randomPart = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replaceAll('-', '').slice(0, 12)
    : `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`
  return `${prefix}_${randomPart}`
}

export function resolveAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined
  return window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
}

export function resolveSpeechRecognitionConstructor(): SpeechRecognitionConstructorLike | undefined {
  if (typeof window === 'undefined') return undefined
  const browser = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructorLike
    webkitSpeechRecognition?: SpeechRecognitionConstructorLike
  }
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition
}

/**
 * Downsamples mono Float32 PCM samples from `sourceSampleRate` to `targetSampleRate` (16 kHz),
 * returning signed 16-bit LE PCM samples and normalized RMS audio level (0..1).
 */
export function downsampleToPcm16(
  input: Float32Array,
  sourceSampleRate: number,
  targetSampleRate = VOICE_SAMPLE_RATE,
): { pcm: Int16Array; rms: number } {
  if (input.length === 0) {
    return { pcm: new Int16Array(0), rms: 0 }
  }

  let sumSq = 0
  for (let i = 0; i < input.length; i += 1) {
    const sample = input[i] ?? 0
    sumSq += sample * sample
  }
  const rms = Math.min(1, Math.sqrt(sumSq / input.length) * 3.5)

  if (!Number.isFinite(sourceSampleRate) || sourceSampleRate <= targetSampleRate) {
    const pcm = new Int16Array(input.length)
    for (let i = 0; i < input.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, input[i] ?? 0))
      pcm[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
    }
    return { pcm, rms }
  }

  const ratio = sourceSampleRate / targetSampleRate
  const outputLength = Math.max(1, Math.floor(input.length / ratio))
  const pcm = new Int16Array(outputLength)

  for (let outIndex = 0; outIndex < outputLength; outIndex += 1) {
    const start = Math.floor(outIndex * ratio)
    const end = Math.min(input.length, Math.floor((outIndex + 1) * ratio))
    let accum = 0
    let count = 0
    for (let j = start; j < end; j += 1) {
      accum += input[j] ?? 0
      count += 1
    }
    const averaged = count > 0 ? accum / count : 0
    const clamped = Math.max(-1, Math.min(1, averaged))
    pcm[outIndex] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
  }

  return { pcm, rms }
}

/** Passively checks microphone permission state without triggering network fetches or worker scripts. */
export function preloadPrevisitVoiceAssets(): void {
  try {
    const permissions = typeof navigator !== 'undefined' ? navigator.permissions : undefined
    if (permissions && typeof permissions.query === 'function') {
      void permissions.query({ name: 'microphone' as PermissionName }).then((status) => {
        if (status.state === 'prompt' || status.state === 'granted' || status.state === 'denied') {
          knownMicPermission = status.state
          status.onchange = () => {
            if (status.state === 'prompt' || status.state === 'granted' || status.state === 'denied') {
              knownMicPermission = status.state
            }
          }
        }
      }).catch(() => undefined)
    }
  } catch {
    // iOS WeChat / Safari may reject `permissions.query({ name: 'microphone' })`.
  }
}

export function getCachedPrevisitVoiceCapabilities(
  page: string,
  maxAgeMs = DEFAULT_SUPPORT_CACHE_TTL_MS,
): PrevisitVoiceCapabilities | undefined {
  const entry = supportCache.get(page)
  if (!entry) return undefined
  if (nowEpochMs() - entry.checkedAtMs > maxAgeMs) {
    supportCache.delete(page)
    return undefined
  }
  return entry.capabilities
}

export function getCachedPrevisitVoiceSupport(
  page: string,
  maxAgeMs = DEFAULT_SUPPORT_CACHE_TTL_MS,
): boolean | undefined {
  return getCachedPrevisitVoiceCapabilities(page, maxAgeMs)?.sttAvailable
}

export function invalidatePrevisitVoiceSupportCache(page?: string): void {
  if (page === undefined) {
    supportCache.clear()
  } else {
    supportCache.delete(page)
  }
}

export function disposePrevisitVoiceResources(page?: string): void {
  invalidatePrevisitVoiceSupportCache(page)
  if (cachedAudio) {
    const { ctx } = cachedAudio
    cachedAudio = undefined
    if (ctx.state !== 'closed' && typeof ctx.close === 'function') {
      void Promise.resolve(ctx.close()).catch(() => undefined)
    }
  }
  knownMicPermission = 'unknown'
}

function acquireAudioContext(AudioContextCtor: typeof AudioContext): CachedAudioState {
  if (cachedAudio && cachedAudio.ctor === AudioContextCtor && cachedAudio.ctx.state !== 'closed') {
    if (typeof cachedAudio.ctx.resume === 'function' && cachedAudio.ctx.state !== 'running') {
      void Promise.resolve(cachedAudio.ctx.resume()).catch(() => undefined)
    }
    return cachedAudio
  }
  if (cachedAudio && cachedAudio.ctx.state !== 'closed' && typeof cachedAudio.ctx.close === 'function') {
    void Promise.resolve(cachedAudio.ctx.close()).catch(() => undefined)
  }
  let ctx: AudioContext
  try {
    ctx = new AudioContextCtor({ sampleRate: VOICE_SAMPLE_RATE })
  } catch {
    ctx = new AudioContextCtor()
  }
  if (typeof ctx.resume === 'function') {
    void Promise.resolve(ctx.resume()).catch(() => undefined)
  }
  cachedAudio = { ctx, ctor: AudioContextCtor }
  return cachedAudio
}

export async function fetchPrevisitVoiceCapabilities(
  page: string,
  signal: AbortSignal,
): Promise<PrevisitVoiceCapabilities> {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') {
    return UNAVAILABLE_CAPABILITIES
  }
  const response = await fetch(VOICE_CONFIG_ENDPOINT, {
    headers: { 'X-Patient-Page': page },
    cache: 'no-store',
    credentials: 'same-origin',
    signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  })
  if (response.status === 404 || response.status === 503) {
    supportCache.set(page, { capabilities: UNAVAILABLE_CAPABILITIES, checkedAtMs: nowEpochMs() })
    return UNAVAILABLE_CAPABILITIES
  }
  if (!response.ok) throw new Error('语音状态查询失败')
  const parsed = voiceCapabilitySchema.parse(await response.json())
  const capabilities: PrevisitVoiceCapabilities = {
    available: parsed.available,
    sttAvailable: parsed.sttAvailable ?? parsed.available,
    ttsAvailable: parsed.ttsAvailable ?? parsed.available,
    browserFallbackAllowed: parsed.browserFallbackAllowed ?? true,
  }
  supportCache.set(page, { capabilities, checkedAtMs: nowEpochMs() })
  return capabilities
}

export async function supportsPrevisitVoice(page: string, signal: AbortSignal): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return false
  if (!navigator.mediaDevices?.getUserMedia || !resolveAudioContextCtor() || !window.WebSocket) return false
  const caps = await fetchPrevisitVoiceCapabilities(page, signal)
  return caps.sttAvailable
}

function mapMediaStartError(error: unknown): {
  reason: PrevisitVoiceErrorReason
  closeReason: VoiceCloseReason
  message: string
} {
  const name = (typeof error === 'object' && error !== null && 'name' in error)
    ? String((error as { name: unknown }).name)
    : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    knownMicPermission = 'denied'
    return {
      reason: 'permission-denied',
      closeReason: 'MIC_PERMISSION_DENIED',
      message: '麦克风权限未开启，请在浏览器设置中允许麦克风访问后重试，或直接打字输入。',
    }
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return {
      reason: 'no-device',
      closeReason: 'MIC_INTERRUPTED',
      message: '未检测到可用麦克风设备，请检查后重试，或直接打字输入。',
    }
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return {
      reason: 'no-device',
      closeReason: 'MIC_INTERRUPTED',
      message: '麦克风被其他应用占用或暂时不可用，请稍后重试或直接打字输入。',
    }
  }
  return {
    reason: 'service-error',
    closeReason: 'MIC_INTERRUPTED',
    message: '语音识别启动失败，请检查麦克风后重试，或直接输入文字。',
  }
}

function runPrevisitVoiceEngine(params: {
  readonly page: string
  readonly callbacks: PrevisitVoiceCallbacks
  readonly initialClip?: RecordedVoiceClip | undefined
}): Dictation {
  const { page, callbacks, initialClip } = params
  const isReplay = initialClip !== undefined
  const recordingId = initialClip?.recordingId ?? createOpaqueId('rec')

  const recordedFrames: RecordedVoiceFrame[] = initialClip
    ? initialClip.frames.map(frame => ({ ...frame }))
    : []
  let totalAudioBytes = initialClip?.totalBytes ?? 0
  let frameSeq = recordedFrames.length

  let stream: MediaStream | undefined
  let sourceNode: MediaStreamAudioSourceNode | undefined
  let silentGain: GainNode | undefined
  let processorNode: ScriptProcessorNode | undefined
  let socket: WebSocket | undefined
  let micStopped = isReplay
  let micPipelineReleased = isReplay

  let ended = false
  let awaitingPermission = false
  let permissionInterrupted = false
  let userReleased = isReplay
  let serverReady = false
  let commitSent = false
  let nextSendIdx = 0
  let connectionCounter = 0
  let activeConnSeq = 0
  let retryCount = 0
  let startedRecordingNotified = false

  let connectTimer: number | undefined
  let slow1sTimer: number | undefined
  let slow3sTimer: number | undefined
  let commitTimer: number | undefined
  let pumpTimer: number | undefined
  let retryTimer: number | undefined
  let maxDurationTimer: number | undefined
  let countdownInterval: number | undefined

  function clearNetworkTimers() {
    if (connectTimer !== undefined) {
      window.clearTimeout(connectTimer)
      connectTimer = undefined
    }
    if (slow1sTimer !== undefined) {
      window.clearTimeout(slow1sTimer)
      slow1sTimer = undefined
    }
    if (slow3sTimer !== undefined) {
      window.clearTimeout(slow3sTimer)
      slow3sTimer = undefined
    }
    if (commitTimer !== undefined) {
      window.clearTimeout(commitTimer)
      commitTimer = undefined
    }
    if (pumpTimer !== undefined) {
      window.clearTimeout(pumpTimer)
      pumpTimer = undefined
    }
  }

  function clearAllTimers() {
    clearNetworkTimers()
    if (retryTimer !== undefined) {
      window.clearTimeout(retryTimer)
      retryTimer = undefined
    }
    if (maxDurationTimer !== undefined) {
      window.clearTimeout(maxDurationTimer)
      maxDurationTimer = undefined
    }
    if (countdownInterval !== undefined) {
      window.clearInterval(countdownInterval)
      countdownInterval = undefined
    }
  }

  function stopMicTracks() {
    if (micStopped) return
    micStopped = true
    stream?.getTracks().forEach((track) => {
      track.onended = null
      track.onmute = null
      track.onunmute = null
      try { track.stop() } catch { /* ignore */ }
    })
    stream = undefined
  }

  function releaseAudioNodes() {
    if (micPipelineReleased) return
    micPipelineReleased = true
    if (processorNode) {
      processorNode.onaudioprocess = null
      try { processorNode.disconnect() } catch { /* ignore */ }
      processorNode = undefined
    }
    if (sourceNode) {
      try { sourceNode.disconnect() } catch { /* ignore */ }
      sourceNode = undefined
    }
    if (silentGain) {
      try { silentGain.disconnect() } catch { /* ignore */ }
      silentGain = undefined
    }
    stopMicTracks()
  }

  function closeSocket(sendCancel: boolean, code = 1000, reason = 'done') {
    activeConnSeq += 1
    if (!socket) return
    const ws = socket
    socket = undefined
    ws.onopen = null
    ws.onmessage = null
    ws.onerror = null
    ws.onclose = null
    try {
      if (sendCancel && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'cancel' }))
      }
      ws.close(code, reason)
    } catch {
      /* ignore */
    }
  }

  function buildRetryClip(): RecordedVoiceClip | undefined {
    if (recordedFrames.length < 2 || totalAudioBytes === 0) return undefined
    return {
      recordingId,
      frames: [...recordedFrames],
      totalBytes: totalAudioBytes,
      durationMs: Math.round((totalAudioBytes / (VOICE_SAMPLE_RATE * 2)) * 1_000),
      createdAtMs: initialClip?.createdAtMs ?? nowEpochMs(),
    }
  }

  function finishSuccess(text: string) {
    if (ended) return
    ended = true
    clearAllTimers()
    releaseAudioNodes()
    closeSocket(false, 1000, 'done')
    recordedFrames.length = 0
    if (text.length > 0) {
      callbacks.onResult(text)
    } else {
      callbacks.onEmpty?.()
    }
  }

  function finishEmpty() {
    if (ended) return
    ended = true
    clearAllTimers()
    releaseAudioNodes()
    closeSocket(false, 1000, 'empty')
    recordedFrames.length = 0
    callbacks.onEmpty?.()
  }

  function finishPermissionOnly() {
    if (ended) return
    ended = true
    clearAllTimers()
    releaseAudioNodes()
    closeSocket(true, 1000, 'permission-only')
    recordedFrames.length = 0
    callbacks.onPermissionGrantedOnly?.()
  }

  function fail(
    reason: PrevisitVoiceErrorReason,
    message: string,
    closeReason: VoiceCloseReason = 'UPSTREAM_ERROR',
    allowRetryClip = false,
  ) {
    if (ended) return
    ended = true
    clearAllTimers()
    releaseAudioNodes()
    closeSocket(false, 1000, closeReason)
    const clip = allowRetryClip ? buildRetryClip() : undefined
    recordedFrames.length = 0
    callbacks.onError(reason, message, clip)
  }

  function cancel(reason: VoiceCloseReason = 'USER_CANCELLED') {
    if (ended) return
    ended = true
    clearAllTimers()
    releaseAudioNodes()
    closeSocket(true, 1000, reason === 'USER_CANCELLED' ? 'cancel' : reason.toLowerCase())
    recordedFrames.length = 0
  }

  function tryCommitIfReady() {
    if (ended || commitSent || !userReleased) return
    if (!micPipelineReleased) return
    if (!socket || !serverReady || socket.readyState !== WebSocket.OPEN) return
    if (nextSendIdx < recordedFrames.length) return
    commitSent = true
    clearNetworkTimers()
    commitTimer = window.setTimeout(
      () => fail('service-error', '语音识别超时，请重试或直接输入文字。', 'FINAL_RESULT_TIMEOUT', true),
      FINAL_RESULT_TIMEOUT_MS,
    )
    socket.send(JSON.stringify({ type: 'commit' }))
  }

  function pumpSendQueue() {
    if (ended || !socket || !serverReady || commitSent) return
    if (pumpTimer !== undefined) {
      window.clearTimeout(pumpTimer)
      pumpTimer = undefined
    }
    if (socket.readyState !== WebSocket.OPEN) return

    let immediateCount = 0
    while (nextSendIdx < recordedFrames.length && immediateCount < INITIAL_IMMEDIATE_BURST_FRAMES) {
      if ((socket.bufferedAmount ?? 0) > BACKPRESSURE_HIGH_WATER_BYTES) {
        pumpTimer = window.setTimeout(pumpSendQueue, 50)
        return
      }
      const frame = recordedFrames[nextSendIdx]!
      socket.send(frame.pcm)
      nextSendIdx += 1
      immediateCount += 1
    }

    if (nextSendIdx < recordedFrames.length) {
      const remaining = recordedFrames.length - nextSendIdx
      const delayMs = remaining <= FAST_BACKLOG_LIMIT_FRAMES
        ? FAST_BACKLOG_INTERVAL_MS
        : PACED_BACKLOG_INTERVAL_MS
      pumpTimer = window.setTimeout(pumpSendQueue, delayMs)
      return
    }

    tryCommitIfReady()
  }

  function scheduleTransientRetryOrFail(
    reason: PrevisitVoiceErrorReason,
    message: string,
    closeReason: VoiceCloseReason,
    retryable: boolean,
  ) {
    if (ended) return
    if (
      retryable
      && !isReplay
      && retryCount === 0
      && (!userReleased || recordedFrames.length > 0)
    ) {
      retryCount += 1
      clearNetworkTimers()
      closeSocket(false, 1000, 'retry')
      nextSendIdx = 0
      serverReady = false
      commitSent = false
      retryTimer = window.setTimeout(() => {
        retryTimer = undefined
        if (!ended) openWebSocket()
      }, AUTO_RETRY_DELAY_MS)
      return
    }
    fail(reason, message, closeReason, reason === 'network' || reason === 'service-error')
  }

  function openWebSocket() {
    if (ended || socket) return
    const connSeq = ++connectionCounter
    activeConnSeq = connSeq
    serverReady = false
    commitSent = false
    nextSendIdx = 0

    const url = new URL(VOICE_STT_ENDPOINT, location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(url, ['cm-previsit-v1', page])
    ws.binaryType = 'arraybuffer'
    socket = ws

    clearNetworkTimers()
    slow1sTimer = window.setTimeout(() => {
      if (!ended && connSeq === activeConnSeq && !serverReady) {
        callbacks.onConnectionSlow?.('slow-1s')
      }
    }, WS_CONNECT_SLOW_1S_MS)
    slow3sTimer = window.setTimeout(() => {
      if (!ended && connSeq === activeConnSeq && !serverReady) {
        callbacks.onConnectionSlow?.('slow-3s')
      }
    }, WS_CONNECT_SLOW_3S_MS)
    connectTimer = window.setTimeout(() => {
      if (!ended && connSeq === activeConnSeq && !serverReady) {
        scheduleTransientRetryOrFail(
          'service-error',
          '语音连接超时，请检查网络后重试，或直接输入文字。',
          'ASR_CONNECT_TIMEOUT',
          true,
        )
      }
    }, WS_CONNECT_TIMEOUT_MS)

    const isStale = () => ended || connSeq !== activeConnSeq

    ws.onerror = () => {
      if (isStale()) return
      scheduleTransientRetryOrFail(
        'network',
        '语音连接中断，请检查网络后重试，或直接输入文字。',
        'NETWORK_DISCONNECTED',
        true,
      )
    }

    ws.onclose = () => {
      if (isStale()) return
      scheduleTransientRetryOrFail(
        'network',
        '语音连接中断，请检查网络后重试，或直接输入文字。',
        'NETWORK_DISCONNECTED',
        true,
      )
    }

    ws.onopen = () => {
      if (isStale()) return
      ws.send(JSON.stringify({
        type: 'start',
        mode: 'hold',
        sampleRate: VOICE_SAMPLE_RATE,
        languageHints: ['zh'],
      }))
    }

    ws.onmessage = (event: MessageEvent<unknown>) => {
      if (isStale() || typeof event.data !== 'string') return
      try {
        const message = voiceSttServerMessageSchema.parse(JSON.parse(event.data))
        if (message.type === 'ready' && !serverReady) {
          serverReady = true
          clearNetworkTimers()
          callbacks.onReady?.()
          pumpSendQueue()
          return
        }
        if (message.type === 'interim') {
          callbacks.onInterim?.(message.text)
          return
        }
        if (message.type === 'final') {
          finishSuccess(message.text.trim())
          return
        }
        if (message.type === 'empty') {
          finishEmpty()
          return
        }
        if (message.type === 'error') {
          const nonRetryable = message.code === 'VOICE_UPSTREAM_AUTH_FAILED'
            || message.code === 'VOICE_PROVIDER_UNCONFIGURED'
            || message.code === 'INVALID_MESSAGE'
          scheduleTransientRetryOrFail(
            'service-error',
            message.message || '语音识别服务暂不可用，请稍后重试或直接输入文字。',
            message.code === 'VOICE_UPSTREAM_TIMEOUT' ? 'ASR_TASK_TIMEOUT' : 'UPSTREAM_ERROR',
            !nonRetryable,
          )
        }
      } catch {
        scheduleTransientRetryOrFail(
          'service-error',
          '语音识别服务暂不可用，请稍后重试或直接输入文字。',
          'UPSTREAM_ERROR',
          false,
        )
      }
    }
  }

  function pushRecordedFrame(pcm: ArrayBuffer, rms: number) {
    if (ended || micPipelineReleased || pcm.byteLength === 0) return
    if (!serverReady && totalAudioBytes + pcm.byteLength > VOICE_PRE_CONNECT_BUFFER_MAX_BYTES) {
      return
    }
    const maxBytes = (VOICE_MAX_RECORDING_MS / 1_000) * VOICE_SAMPLE_RATE * 2
    if (totalAudioBytes + pcm.byteLength > maxBytes) {
      return
    }
    const seq = ++frameSeq
    recordedFrames.push({ seq, pcm, bytes: pcm.byteLength, rms })
    totalAudioBytes += pcm.byteLength

    if (!startedRecordingNotified) {
      startedRecordingNotified = true
      callbacks.onRecordingStarted?.()
    }
    callbacks.onAudioLevel?.(rms)

    if (serverReady && nextSendIdx < recordedFrames.length && pumpTimer === undefined) {
      pumpSendQueue()
    }
  }

  function stop() {
    if (ended || userReleased) return
    userReleased = true

    if (awaitingPermission) {
      if (knownMicPermission !== 'granted') {
        permissionInterrupted = true
      }
      return
    }

    stopMicTracks()
    if (countdownInterval !== undefined) {
      window.clearInterval(countdownInterval)
      countdownInterval = undefined
    }
    if (maxDurationTimer !== undefined) {
      window.clearTimeout(maxDurationTimer)
      maxDurationTimer = undefined
    }

    releaseAudioNodes()
    if (!socket) {
      if (recordedFrames.length > 0) {
        openWebSocket()
      } else {
        finishEmpty()
      }
      return
    }
    pumpSendQueue()
    tryCommitIfReady()
  }

  async function openCapture() {
    if (isReplay) {
      openWebSocket()
      pumpSendQueue()
      return
    }

    const AudioContextCtor = resolveAudioContextCtor()
    if (!AudioContextCtor || !navigator.mediaDevices?.getUserMedia || typeof window.WebSocket === 'undefined') {
      fail('not-supported', '当前浏览器不支持语音采集，请直接输入文字。', 'AUDIO_CONTEXT_SUSPENDED')
      return
    }

    // 在点击手势内同步获取/恢复 AudioContext，确保移动浏览器允许后续采集。
    const audioState = acquireAudioContext(AudioContextCtor)
    const ctx = audioState.ctx

    const promptOnlyMode = knownMicPermission === 'prompt'
    const startedWithoutGrant = knownMicPermission !== 'granted'
    awaitingPermission = true
    if (promptOnlyMode) {
      callbacks.onPermissionState?.('prompt')
    } else {
      callbacks.onPermissionState?.('granted')
      // 与麦克风申请并行建立 WebSocket 连接，缩短首帧延迟。
      openWebSocket()
    }

    const mic = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
    awaitingPermission = false
    knownMicPermission = 'granted'

    if (ended) {
      mic.getTracks().forEach((track) => {
        try { track.stop() } catch { /* ignore */ }
      })
      return
    }

    if (promptOnlyMode || permissionInterrupted || (startedWithoutGrant && userReleased && recordedFrames.length === 0)) {
      mic.getTracks().forEach((track) => {
        try { track.stop() } catch { /* ignore */ }
      })
      finishPermissionOnly()
      return
    }

    stream = mic
    const micTracks = typeof mic.getAudioTracks === 'function'
      ? mic.getAudioTracks()
      : (typeof mic.getTracks === 'function' ? mic.getTracks() : [])
    micTracks.forEach((track) => {
      track.onended = () => {
        if (ended || userReleased) return
        callbacks.onMicInterrupted?.('ended')
        stop()
      }
      track.onmute = () => {
        if (ended || userReleased) return
        callbacks.onMicInterrupted?.('muted')
      }
    })

    if (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted') {
      await Promise.race([
        Promise.resolve(ctx.resume?.()).catch(() => undefined),
        new Promise<void>(resolve => window.setTimeout(resolve, 600)),
      ])
    }
    if (ended || userReleased) {
      mic.getTracks().forEach((track) => {
        try { track.stop() } catch { /* ignore */ }
      })
      if (!ended && recordedFrames.length === 0) finishEmpty()
      return
    }

    sourceNode = ctx.createMediaStreamSource(mic)
    if (typeof ctx.createGain === 'function' && ctx.destination) {
      const gain = ctx.createGain()
      gain.gain.value = 0
      gain.connect(ctx.destination)
      silentGain = gain
    }

    // 使用主线程 ScriptProcessorNode 降采样，避免新增 worker/blob 脚本破坏患者包白名单与严格 CSP。
    if (typeof ctx.createScriptProcessor !== 'function') {
      fail('not-supported', '当前浏览器不支持语音采集，请直接输入文字。', 'AUDIO_CONTEXT_SUSPENDED')
      return
    }
    processorNode = ctx.createScriptProcessor(2048, 1, 1)
    processorNode.onaudioprocess = (event: AudioProcessingEvent) => {
      if (ended || micPipelineReleased) return
      const inputData = event.inputBuffer.getChannelData(0)
      const { pcm, rms } = downsampleToPcm16(inputData, ctx.sampleRate || VOICE_SAMPLE_RATE, VOICE_SAMPLE_RATE)
      if (pcm.byteLength > 0) {
        const copy = new ArrayBuffer(pcm.byteLength)
        new Int16Array(copy).set(pcm)
        pushRecordedFrame(copy, rms)
      }
    }
    sourceNode.connect(processorNode)
    if (silentGain) processorNode.connect(silentGain)

    const startedAtEpoch = nowEpochMs()
    countdownInterval = window.setInterval(() => {
      if (ended || userReleased) return
      const elapsed = nowEpochMs() - startedAtEpoch
      const remainingSec = Math.max(0, Math.ceil((VOICE_MAX_RECORDING_MS - elapsed) / 1_000))
      if (remainingSec <= 10) {
        callbacks.onRemainingSeconds?.(remainingSec)
      }
    }, 500)
    maxDurationTimer = window.setTimeout(() => {
      if (!ended && !userReleased) stop()
    }, VOICE_MAX_RECORDING_MS)
  }

  void openCapture().catch((error: unknown) => {
    awaitingPermission = false
    const mapped = mapMediaStartError(error)
    fail(mapped.reason, mapped.message, mapped.closeReason, false)
  })

  return {
    stop,
    cancel,
    isAwaitingPermission: () => awaitingPermission,
    markPermissionInterrupted: () => {
      if (awaitingPermission) permissionInterrupted = true
    },
    hasRecordedAudio: () => recordedFrames.length >= 2,
  }
}

export function startPrevisitVoice(page: string, callbacks: PrevisitVoiceCallbacks): Dictation {
  return runPrevisitVoiceEngine({ page, callbacks })
}

export function replayPrevisitVoiceClip(
  page: string,
  clip: RecordedVoiceClip,
  callbacks: PrevisitVoiceCallbacks,
): Dictation {
  return runPrevisitVoiceEngine({ page, callbacks, initialClip: clip })
}
