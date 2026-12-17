/// <reference types="vite/client" />
import { VOICE_SAMPLE_RATE, voiceSttServerMessageSchema } from '@clinmesh/contracts/voice'
import { z } from 'zod'
import workletUrl from './previsit-pcm.js?worker&url'

const endpoint = '/api/patient-channel/previsit/voice'
const configSchema = z.strictObject({ available: z.boolean() })

export type PrevisitVoiceErrorReason =
  | 'permission-denied'
  | 'no-device'
  | 'not-supported'
  | 'network'
  | 'service-error'

export interface PrevisitVoiceCallbacks {
  readonly onReady?: () => void
  readonly onInterim?: (text: string) => void
  readonly onResult: (text: string) => void
  readonly onEmpty?: () => void
  readonly onError: (reason: PrevisitVoiceErrorReason, message: string) => void
}

export interface Dictation {
  stop(): void
  cancel(): void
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

function resolveAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined
  return window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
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
  if (response.status === 404 || response.status === 503) return false
  if (!response.ok) throw new Error('语音状态查询失败')
  return configSchema.parse(await response.json()).available
}

function mapMediaStartError(error: unknown): { reason: PrevisitVoiceErrorReason; message: string } {
  const name = (typeof error === 'object' && error !== null && 'name' in error)
    ? String((error as { name: unknown }).name)
    : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return {
      reason: 'permission-denied',
      message: '麦克风权限未开启，请在浏览器设置中允许麦克风访问后重试，或直接打字输入。',
    }
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return {
      reason: 'no-device',
      message: '未检测到可用麦克风设备，请检查后重试，或直接打字输入。',
    }
  }
  return {
    reason: 'service-error',
    message: '语音识别启动失败，请检查麦克风后重试，或直接输入文字。',
  }
}

export function startPrevisitVoice(page: string, callbacks: PrevisitVoiceCallbacks): Dictation {
  let stream: MediaStream | undefined
  let audio: AudioContext | undefined
  let sourceNode: MediaStreamAudioSourceNode | undefined
  let silentGain: GainNode | undefined
  let workletNode: AudioWorkletNode | undefined
  let fallbackProcessor: ScriptProcessorNode | undefined
  let socket: WebSocket | undefined
  let ended = false
  let ready = false
  let committing = false
  let audioAttached = false
  let timer = window.setTimeout(
    () => fail('service-error', '语音连接超时，请检查网络或百炼语音配置后重试，或直接输入文字。'),
    15_000,
  )

  function releaseMic() {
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
    stream?.getTracks().forEach(track => {
      try { track.stop() } catch { /* ignore */ }
    })
    stream = undefined
    if (audio) {
      const ctx = audio
      audio = undefined
      if (typeof ctx.close === 'function') {
        void Promise.resolve(ctx.close()).catch(() => undefined)
      }
    }
  }

  function closeSocket(sendCancel: boolean) {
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
      ws.close(1000, sendCancel ? 'cancel' : 'done')
    } catch {
      /* ignore */
    }
  }

  function cancel() {
    if (ended) return
    ended = true
    window.clearTimeout(timer)
    releaseMic()
    closeSocket(true)
  }

  function fail(reason: PrevisitVoiceErrorReason, message: string) {
    if (ended) return
    ended = true
    window.clearTimeout(timer)
    releaseMic()
    closeSocket(false)
    callbacks.onError(reason, message)
  }

  function finishSuccess(text: string) {
    if (ended) return
    ended = true
    window.clearTimeout(timer)
    releaseMic()
    closeSocket(false)
    if (text.length > 0) {
      callbacks.onResult(text)
    } else {
      callbacks.onEmpty?.()
    }
  }

  function finishEmpty() {
    if (ended) return
    ended = true
    window.clearTimeout(timer)
    releaseMic()
    closeSocket(false)
    callbacks.onEmpty?.()
  }

  function stop() {
    if (ended || committing) return
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      cancel()
      callbacks.onEmpty?.()
      return
    }
    committing = true
    if (workletNode) {
      try { workletNode.port.postMessage('flush') } catch { /* ignore */ }
    }
    releaseMic()
    window.clearTimeout(timer)
    timer = window.setTimeout(
      () => fail('service-error', '语音识别超时，请重试或直接输入文字。'),
      10_000,
    )
    socket.send(JSON.stringify({ type: 'commit' }))
  }

  function attachAudioPipeline(ctx: AudioContext, ws: WebSocket) {
    if (audioAttached || ended) return
    audioAttached = true

    const sendFrame = (payload: ArrayBuffer) => {
      if (ended || committing) return
      if (ws.readyState !== WebSocket.OPEN || (ws.bufferedAmount ?? 0) > 128_000) {
        fail('network', '语音连接中断，请检查网络后重试，或直接输入文字。')
        return
      }
      ws.send(payload)
    }

    if (workletNode && sourceNode) {
      workletNode.port.onmessage = (frame: MessageEvent<unknown>) => {
        if (ended || committing) return
        const raw = frame.data
        const payload = raw instanceof ArrayBuffer
          ? raw
          : (raw !== null && typeof raw === 'object' && 'pcm' in raw && (raw as { pcm?: unknown }).pcm instanceof ArrayBuffer)
            ? (raw as { pcm: ArrayBuffer }).pcm
            : undefined
        if (payload) sendFrame(payload)
      }
      sourceNode.connect(workletNode)
      if (silentGain) workletNode.connect(silentGain)
      return
    }

    if (fallbackProcessor && sourceNode) {
      fallbackProcessor.onaudioprocess = (event: AudioProcessingEvent) => {
        if (ended || committing) return
        const inputData = event.inputBuffer.getChannelData(0)
        const { pcm } = downsampleToPcm16(inputData, ctx.sampleRate || VOICE_SAMPLE_RATE, VOICE_SAMPLE_RATE)
        if (pcm.byteLength > 0) {
          const copy = new ArrayBuffer(pcm.byteLength)
          new Int16Array(copy).set(pcm)
          sendFrame(copy)
        }
      }
      sourceNode.connect(fallbackProcessor)
      if (silentGain) fallbackProcessor.connect(silentGain)
    }
  }

  async function open() {
    const AudioContextCtor = resolveAudioContextCtor()
    if (!AudioContextCtor || !navigator.mediaDevices?.getUserMedia || typeof window.WebSocket === 'undefined') {
      fail('not-supported', '当前浏览器不支持语音采集，请直接输入文字。')
      return
    }

    let ctx: AudioContext
    try {
      ctx = new AudioContextCtor({ sampleRate: VOICE_SAMPLE_RATE })
    } catch {
      ctx = new AudioContextCtor()
    }
    audio = ctx
    const resumePromise = typeof ctx.resume === 'function'
      ? Promise.resolve(ctx.resume()).catch(() => undefined)
      : Promise.resolve()

    const mic = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
    if (ended) {
      mic.getTracks().forEach(track => {
        try { track.stop() } catch { /* ignore */ }
      })
      return
    }
    stream = mic
    await Promise.race([
      resumePromise,
      new Promise<void>(resolve => window.setTimeout(resolve, 1_000)),
    ])
    if (ended) return

    sourceNode = ctx.createMediaStreamSource(mic)
    if (typeof ctx.createGain === 'function' && ctx.destination) {
      const gain = ctx.createGain()
      gain.gain.value = 0
      gain.connect(ctx.destination)
      silentGain = gain
    }

    if (typeof AudioWorkletNode !== 'undefined' && ctx.audioWorklet) {
      try {
        await ctx.audioWorklet.addModule(workletUrl)
        if (ended) return
        workletNode = new AudioWorkletNode(ctx, 'previsit-pcm', { numberOfOutputs: 1 })
      } catch {
        workletNode = undefined
      }
    }
    if (ended) return
    if (!workletNode && typeof ctx.createScriptProcessor === 'function') {
      fallbackProcessor = ctx.createScriptProcessor(2048, 1, 1)
    }
    if (!workletNode && !fallbackProcessor) {
      fail('not-supported', '当前浏览器不支持语音采集，请直接输入文字。')
      return
    }

    const url = new URL(endpoint, location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(url, ['cm-previsit-v1', page])
    ws.binaryType = 'arraybuffer'
    socket = ws

    ws.onerror = () => {
      fail('network', '语音连接中断，请检查网络后重试，或直接输入文字。')
    }
    ws.onclose = () => {
      fail('network', '语音连接中断，请检查网络后重试，或直接输入文字。')
    }
    ws.onopen = () => {
      if (ended) return
      ws.send(JSON.stringify({
        type: 'start',
        mode: 'hold',
        sampleRate: VOICE_SAMPLE_RATE,
        languageHints: ['zh'],
      }))
      attachAudioPipeline(ctx, ws)
    }
    ws.onmessage = (event: MessageEvent<unknown>) => {
      if (ended || typeof event.data !== 'string') return
      try {
        const message = voiceSttServerMessageSchema.parse(JSON.parse(event.data))
        if (message.type === 'ready' && !ready) {
          ready = true
          if (!committing) {
            window.clearTimeout(timer)
            timer = window.setTimeout(stop, 60_000)
          }
          callbacks.onReady?.()
        } else if (message.type === 'interim') {
          callbacks.onInterim?.(message.text)
        } else if (message.type === 'final') {
          finishSuccess(message.text.trim())
        } else if (message.type === 'empty') {
          finishEmpty()
        } else if (message.type === 'error') {
          fail('service-error', message.message || '语音识别服务暂不可用，请稍后重试或直接输入文字。')
        }
      } catch {
        fail('service-error', '语音识别服务暂不可用，请稍后重试或直接输入文字。')
      }
    }
  }

  void open().catch((error: unknown) => {
    const mapped = mapMediaStartError(error)
    fail(mapped.reason, mapped.message)
  })

  return { stop, cancel }
}
