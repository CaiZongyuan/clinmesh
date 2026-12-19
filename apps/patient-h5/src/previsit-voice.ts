/// <reference types="vite/client" />
import {
  VOICE_MAX_RECORDING_MS,
  VOICE_PCM_FRAME_MS,
  VOICE_PRE_CONNECT_BUFFER_MAX_BYTES,
  VOICE_SAMPLE_RATE,
  voiceSttServerMessageSchema,
  type VoiceCloseReason,
} from '@clinmesh/contracts/voice'
import { z } from 'zod'
import workletUrl from './previsit-pcm.js?worker&url'

const endpoint = '/api/patient-channel/previsit/voice'
const configSchema = z.strictObject({ available: z.boolean() })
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
const WORKLET_FLUSH_GRACE_MS = 35
const AUTO_RETRY_DELAY_MS = 350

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
  readonly traceId: string
  readonly frames: readonly RecordedVoiceFrame[]
  readonly totalBytes: number
  readonly durationMs: number
  readonly createdAtMs: number
}

export interface PrevisitVoiceMetrics {
  readonly traceId: string
  readonly recordingId: string
  readonly connectionId: string
  readonly isReplay: boolean
  readonly retries: number
  readonly totalFrames: number
  readonly totalAudioBytes: number
  readonly droppedPreConnectBytes: number
  readonly closeReason: string
  readonly milestonesMs: {
    readonly permissionStartMs?: number
    readonly permissionGrantedMs?: number
    readonly audioContextReadyMs?: number
    readonly workletReadyMs?: number
    readonly firstPcmFrameMs?: number
    readonly wsConnectStartMs?: number
    readonly wsOpenMs?: number
    readonly clientReadyMs?: number
    readonly firstAudioSentMs?: number
    readonly firstPartialMs?: number
    readonly pressEndMs?: number
    readonly audioFlushDoneMs?: number
    readonly finalReceivedMs?: number
    readonly connectionClosedMs?: number
  }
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

interface SupportCacheEntry {
  readonly available: boolean
  readonly checkedAtMs: number
}

interface CachedAudioState {
  ctx: AudioContext
  ctor: typeof AudioContext
  workletLoaded: boolean
  workletPromise?: Promise<boolean> | undefined
}

const supportCache = new Map<string, SupportCacheEntry>()
let preloadedWorklet = false
let cachedAudio: CachedAudioState | undefined
let knownMicPermission: 'prompt' | 'granted' | 'denied' | 'unknown' = 'unknown'

function nowEpochMs(): number {
  return Date.now()
}

function nowMonoMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function createOpaqueId(prefix: string): string {
  const randomPart = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replaceAll('-', '').slice(0, 12)
    : `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`
  return `${prefix}_${randomPart}`
}

function computeBufferRms(pcmBuffer: ArrayBuffer): number {
  const view = new Int16Array(pcmBuffer)
  if (view.length === 0) return 0
  let sumSq = 0
  for (let i = 0; i < view.length; i += 1) {
    const norm = (view[i] ?? 0) / 0x8000
    sumSq += norm * norm
  }
  return Math.min(1, Math.sqrt(sumSq / view.length) * 3.5)
}

export function resolveAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined
  return window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
}

function isRunningTestRuntime(): boolean {
  return typeof globalThis !== 'undefined' && '__vitest_worker__' in globalThis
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

/** Preloads AudioWorklet module URL via `<link rel="preload">` and checks mic permission state passively without network fetches. */
export function preloadPrevisitVoiceAssets(): void {
  if (!preloadedWorklet && typeof document !== 'undefined' && workletUrl) {
    preloadedWorklet = true
    try {
      const existing = document.head?.querySelector(`link[rel="preload"][href="${workletUrl}"]`)
      if (!existing) {
        const link = document.createElement('link')
        link.rel = 'preload'
        link.as = 'script'
        link.href = workletUrl
        document.head?.appendChild(link)
      }
    } catch {
      // Preload is purely an optimization; addModule handles on-demand load.
    }
  }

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

export function getCachedPrevisitVoiceSupport(
  page: string,
  maxAgeMs = DEFAULT_SUPPORT_CACHE_TTL_MS,
): boolean | undefined {
  const entry = supportCache.get(page)
  if (!entry) return undefined
  if (nowEpochMs() - entry.checkedAtMs > maxAgeMs) {
    supportCache.delete(page)
    return undefined
  }
  return entry.available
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
  cachedAudio = { ctx, ctor: AudioContextCtor, workletLoaded: false }
  return cachedAudio
}

async function ensureWorkletLoaded(audioState: CachedAudioState): Promise<boolean> {
  if (typeof AudioWorkletNode === 'undefined' || !audioState.ctx.audioWorklet) return false
  if (audioState.workletLoaded) return true
  if (audioState.workletPromise) return audioState.workletPromise
  const promise = Promise.resolve(audioState.ctx.audioWorklet.addModule(workletUrl))
    .then(() => {
      if (cachedAudio === audioState) {
        audioState.workletLoaded = true
      }
      return true
    })
    .catch(() => false)
    .finally(() => {
      if (audioState.workletPromise === promise) {
        audioState.workletPromise = undefined
      }
    })
  audioState.workletPromise = promise
  return promise
}

export async function supportsPrevisitVoice(page: string, signal: AbortSignal): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return false
  if (!navigator.mediaDevices?.getUserMedia || !resolveAudioContextCtor() || !window.WebSocket) return false
  const response = await fetch(endpoint, {
    headers: { 'X-Patient-Page': page },
    cache: 'no-store',
    credentials: 'same-origin',
    signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  })
  if (response.status === 404 || response.status === 503) {
    supportCache.set(page, { available: false, checkedAtMs: nowEpochMs() })
    return false
  }
  if (!response.ok) throw new Error('语音状态查询失败')
  const available = configSchema.parse(await response.json()).available
  supportCache.set(page, { available, checkedAtMs: nowEpochMs() })
  return available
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
  const traceId = initialClip?.traceId ?? createOpaqueId('tr')
  const pressStartMs = nowMonoMs()
  const roundRel = (atMs = nowMonoMs()) => Math.max(0, Math.round(atMs - pressStartMs))

  const recordedFrames: RecordedVoiceFrame[] = initialClip
    ? initialClip.frames.map(f => ({ ...f }))
    : []
  let totalAudioBytes = initialClip?.totalBytes ?? 0
  let droppedPreConnectBytes = 0
  let frameSeq = recordedFrames.length

  let stream: MediaStream | undefined
  let sourceNode: MediaStreamAudioSourceNode | undefined
  let silentGain: GainNode | undefined
  let workletNode: AudioWorkletNode | undefined
  let fallbackProcessor: ScriptProcessorNode | undefined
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
  let currentConnectionId = createOpaqueId('ws')
  let retryCount = 0

  let connectTimer: number | undefined
  let slow1sTimer: number | undefined
  let slow3sTimer: number | undefined
  let commitTimer: number | undefined
  let pumpTimer: number | undefined
  let retryTimer: number | undefined
  let flushGraceTimer: number | undefined
  let maxDurationTimer: number | undefined
  let countdownInterval: number | undefined

  // Telemetry milestones (all zero-PHI monotonic timings)
  let permissionStartMs: number | undefined
  let permissionGrantedMs: number | undefined
  let audioContextReadyMs: number | undefined
  let workletReadyMs: number | undefined
  let firstPcmFrameMs: number | undefined
  let wsConnectStartMs: number | undefined
  let wsOpenMs: number | undefined
  let clientReadyMs: number | undefined
  let firstAudioSentMs: number | undefined
  let firstPartialMs: number | undefined
  let pressEndMs: number | undefined = isReplay ? 0 : undefined
  let audioFlushDoneMs: number | undefined
  let finalReceivedMs: number | undefined
  let metricsLogged = false

  function emitMetrics(closeReason: string) {
    if (metricsLogged || isRunningTestRuntime()) return
    metricsLogged = true
    const payload: PrevisitVoiceMetrics = {
      traceId,
      recordingId,
      connectionId: currentConnectionId,
      isReplay,
      retries: retryCount,
      totalFrames: recordedFrames.length,
      totalAudioBytes,
      droppedPreConnectBytes,
      closeReason,
      milestonesMs: {
        ...(permissionStartMs === undefined ? {} : { permissionStartMs }),
        ...(permissionGrantedMs === undefined ? {} : { permissionGrantedMs }),
        ...(audioContextReadyMs === undefined ? {} : { audioContextReadyMs }),
        ...(workletReadyMs === undefined ? {} : { workletReadyMs }),
        ...(firstPcmFrameMs === undefined ? {} : { firstPcmFrameMs }),
        ...(wsConnectStartMs === undefined ? {} : { wsConnectStartMs }),
        ...(wsOpenMs === undefined ? {} : { wsOpenMs }),
        ...(clientReadyMs === undefined ? {} : { clientReadyMs }),
        ...(firstAudioSentMs === undefined ? {} : { firstAudioSentMs }),
        ...(firstPartialMs === undefined ? {} : { firstPartialMs }),
        ...(pressEndMs === undefined ? {} : { pressEndMs }),
        ...(audioFlushDoneMs === undefined ? {} : { audioFlushDoneMs }),
        ...(finalReceivedMs === undefined ? {} : { finalReceivedMs }),
        connectionClosedMs: roundRel(),
      },
    }
    console.info('[previsit-voice] metrics', payload)
  }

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
    if (flushGraceTimer !== undefined) {
      window.clearTimeout(flushGraceTimer)
      flushGraceTimer = undefined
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
    if (flushGraceTimer !== undefined) {
      window.clearTimeout(flushGraceTimer)
      flushGraceTimer = undefined
    }
    if (micPipelineReleased) return
    micPipelineReleased = true
    if (workletNode) {
      workletNode.port.onmessage = null
      try { workletNode.disconnect() } catch { /* ignore */ }
      workletNode = undefined
    }
    if (fallbackProcessor) {
      fallbackProcessor.onaudioprocess = null
      try { fallbackProcessor.disconnect() } catch { /* ignore */ }
      fallbackProcessor = undefined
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
      traceId,
      frames: [...recordedFrames],
      totalBytes: totalAudioBytes,
      durationMs: recordedFrames.length * VOICE_PCM_FRAME_MS,
      createdAtMs: initialClip?.createdAtMs ?? nowEpochMs(),
    }
  }

  function finishSuccess(text: string) {
    if (ended) return
    ended = true
    finalReceivedMs ??= roundRel()
    clearAllTimers()
    releaseAudioNodes()
    closeSocket(false, 1000, 'done')
    emitMetrics(text.length > 0 ? 'USER_RELEASED' : 'NO_AUDIO_FRAME')
    recordedFrames.length = 0
    if (text.length > 0) {
      callbacks.onResult(text)
    } else {
      callbacks.onEmpty?.()
    }
  }

  function finishEmpty(closeReason: VoiceCloseReason = 'NO_AUDIO_FRAME') {
    if (ended) return
    ended = true
    finalReceivedMs ??= roundRel()
    clearAllTimers()
    releaseAudioNodes()
    closeSocket(false, 1000, 'empty')
    emitMetrics(closeReason)
    recordedFrames.length = 0
    callbacks.onEmpty?.()
  }

  function finishPermissionOnly() {
    if (ended) return
    ended = true
    clearAllTimers()
    releaseAudioNodes()
    closeSocket(true, 1000, 'permission-only')
    emitMetrics('MIC_PERMISSION_PROMPT_ONLY')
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
    emitMetrics(closeReason)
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
    emitMetrics(reason)
    recordedFrames.length = 0
  }

  function tryCommitIfReady() {
    if (ended || commitSent || !userReleased) return
    if (!micPipelineReleased) return
    if (!socket || !serverReady || socket.readyState !== WebSocket.OPEN) return
    if (nextSendIdx < recordedFrames.length) return
    commitSent = true
    audioFlushDoneMs ??= roundRel()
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

    // Send a small immediate burst (<= 5 frames = 16 KB) cleanly in one turn,
    // then pace deeper backlog within server rate-limit burst & sustained quotas.
    let immediateCount = 0
    while (nextSendIdx < recordedFrames.length && immediateCount < INITIAL_IMMEDIATE_BURST_FRAMES) {
      if ((socket.bufferedAmount ?? 0) > BACKPRESSURE_HIGH_WATER_BYTES) {
        pumpTimer = window.setTimeout(pumpSendQueue, 50)
        return
      }
      const frame = recordedFrames[nextSendIdx]!
      if (firstAudioSentMs === undefined) {
        firstAudioSentMs = roundRel()
      }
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
    currentConnectionId = createOpaqueId('ws')
    serverReady = false
    commitSent = false
    nextSendIdx = 0
    wsConnectStartMs ??= roundRel()

    const url = new URL(endpoint, location.href)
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
          '语音连接超时，请检查网络或百炼语音配置后重试，或直接输入文字。',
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
      wsOpenMs ??= roundRel()
      ws.send(JSON.stringify({
        type: 'start',
        mode: 'hold',
        sampleRate: VOICE_SAMPLE_RATE,
        languageHints: ['zh'],
        traceId,
        recordingId,
      }))
    }

    ws.onmessage = (event: MessageEvent<unknown>) => {
      if (isStale() || typeof event.data !== 'string') return
      try {
        const message = voiceSttServerMessageSchema.parse(JSON.parse(event.data))
        if (message.type === 'ready' && !serverReady) {
          serverReady = true
          clientReadyMs ??= roundRel()
          clearNetworkTimers()
          callbacks.onReady?.()
          pumpSendQueue()
          return
        }
        if (message.type === 'interim') {
          firstPartialMs ??= roundRel()
          callbacks.onInterim?.(message.text)
          return
        }
        if (message.type === 'final') {
          finishSuccess(message.text.trim())
          return
        }
        if (message.type === 'empty') {
          finishEmpty(recordedFrames.length === 0 ? 'NO_AUDIO_FRAME' : 'USER_RELEASED')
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
      droppedPreConnectBytes += pcm.byteLength
      return
    }
    const maxBytes = (VOICE_MAX_RECORDING_MS / VOICE_PCM_FRAME_MS) * 3_200
    if (totalAudioBytes + pcm.byteLength > maxBytes) {
      return
    }
    const seq = ++frameSeq
    recordedFrames.push({ seq, pcm, bytes: pcm.byteLength, rms })
    totalAudioBytes += pcm.byteLength

    if (firstPcmFrameMs === undefined) {
      firstPcmFrameMs = roundRel()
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
    pressEndMs ??= roundRel()

    if (awaitingPermission) {
      if (knownMicPermission !== 'granted') {
        permissionInterrupted = true
      }
      return
    }

    // Always halt the microphone capture tracks immediately on release.
    stopMicTracks()
    if (countdownInterval !== undefined) {
      window.clearInterval(countdownInterval)
      countdownInterval = undefined
    }
    if (maxDurationTimer !== undefined) {
      window.clearTimeout(maxDurationTimer)
      maxDurationTimer = undefined
    }

    if (workletNode) {
      try { workletNode.port.postMessage('flush') } catch { /* ignore */ }
    }

    // Fast path: already connected & no local backlog/audio (also keeps existing sync unit-test contract exact).
    if (serverReady && nextSendIdx >= recordedFrames.length && (!workletNode || recordedFrames.length === 0)) {
      releaseAudioNodes()
      tryCommitIfReady()
      return
    }

    // Give AudioWorklet one short MessageChannel turn to deliver its final tail buffer (~<100ms),
    // then finalize nodes and drain/wait for WS ready to flush & commit automatically.
    const graceMs = workletNode ? WORKLET_FLUSH_GRACE_MS : 0
    if (graceMs === 0) {
      releaseAudioNodes()
      if (!socket) {
        if (recordedFrames.length > 0) {
          openWebSocket()
        } else {
          finishEmpty('NO_AUDIO_FRAME')
        }
        return
      }
      pumpSendQueue()
      tryCommitIfReady()
      return
    }

    flushGraceTimer = window.setTimeout(() => {
      flushGraceTimer = undefined
      if (ended) return
      releaseAudioNodes()
      if (!socket) {
        if (recordedFrames.length > 0) {
          openWebSocket()
        } else {
          finishEmpty('NO_AUDIO_FRAME')
        }
        return
      }
      pumpSendQueue()
      tryCommitIfReady()
    }, graceMs)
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

    // Synchronously acquire/resume AudioContext inside user gesture before any await!
    const audioState = acquireAudioContext(AudioContextCtor)
    const ctx = audioState.ctx
    audioContextReadyMs = roundRel()

    const promptOnlyMode = knownMicPermission === 'prompt'
    const startedWithoutGrant = knownMicPermission !== 'granted'
    awaitingPermission = true
    permissionStartMs = roundRel()
    if (promptOnlyMode) {
      callbacks.onPermissionState?.('prompt')
    } else {
      callbacks.onPermissionState?.('granted')
      // Start WebSocket connection in parallel immediately when mic permission isn't known to require an OS prompt.
      openWebSocket()
    }

    const workletPromise = ensureWorkletLoaded(audioState)
    const mic = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
    awaitingPermission = false
    permissionGrantedMs = roundRel()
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
      if (!ended && recordedFrames.length === 0) finishEmpty('NO_AUDIO_FRAME')
      return
    }

    sourceNode = ctx.createMediaStreamSource(mic)
    if (typeof ctx.createGain === 'function' && ctx.destination) {
      const gain = ctx.createGain()
      gain.gain.value = 0
      gain.connect(ctx.destination)
      silentGain = gain
    }

    const workletReady = await workletPromise
    if (ended) return

    if (workletReady && typeof AudioWorkletNode !== 'undefined') {
      try {
        workletNode = new AudioWorkletNode(ctx, 'previsit-pcm', { numberOfOutputs: 1 })
        workletReadyMs = roundRel()
      } catch {
        // Handle edge case where a reused/interrupted context invalidated the loaded module.
        audioState.workletLoaded = false
        workletNode = undefined
      }
    }

    if (!workletNode && typeof ctx.createScriptProcessor === 'function') {
      fallbackProcessor = ctx.createScriptProcessor(2048, 1, 1)
      workletReadyMs = roundRel()
    }
    if (!workletNode && !fallbackProcessor) {
      fail('not-supported', '当前浏览器不支持语音采集，请直接输入文字。', 'AUDIO_CONTEXT_SUSPENDED')
      return
    }

    if (workletNode && sourceNode) {
      workletNode.port.onmessage = (frame: MessageEvent<unknown>) => {
        if (ended || micPipelineReleased) return
        const raw = frame.data
        let payload: ArrayBuffer | undefined
        let rms: number | undefined
        if (raw instanceof ArrayBuffer) {
          payload = raw
          rms = computeBufferRms(raw)
        } else if (
          raw !== null
          && typeof raw === 'object'
          && 'pcm' in raw
          && (raw as { pcm?: unknown }).pcm instanceof ArrayBuffer
        ) {
          payload = (raw as { pcm: ArrayBuffer }).pcm
          const maybeRms = (raw as { rms?: unknown }).rms
          rms = typeof maybeRms === 'number' && Number.isFinite(maybeRms) ? maybeRms : computeBufferRms(payload)
        }
        if (payload) {
          pushRecordedFrame(payload, rms ?? 0)
        }
      }
      sourceNode.connect(workletNode)
      if (silentGain) workletNode.connect(silentGain)
    } else if (fallbackProcessor && sourceNode) {
      fallbackProcessor.onaudioprocess = (event: AudioProcessingEvent) => {
        if (ended || micPipelineReleased) return
        const inputData = event.inputBuffer.getChannelData(0)
        const { pcm, rms } = downsampleToPcm16(inputData, ctx.sampleRate || VOICE_SAMPLE_RATE, VOICE_SAMPLE_RATE)
        if (pcm.byteLength > 0) {
          const copy = new ArrayBuffer(pcm.byteLength)
          new Int16Array(copy).set(pcm)
          pushRecordedFrame(copy, rms)
        }
      }
      sourceNode.connect(fallbackProcessor)
      if (silentGain) fallbackProcessor.connect(silentGain)
    }

    // Track 60-second recording ceiling + final 10s countdown cue.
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
