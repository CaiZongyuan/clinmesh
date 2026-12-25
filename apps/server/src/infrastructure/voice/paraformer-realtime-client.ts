import { randomUUID } from 'node:crypto'
import { VOICE_SAMPLE_RATE, voiceSegmentTimingSchema, type VoiceCaptureMode, type VoiceSegment } from '@clinmesh/contracts/voice'
import { z } from 'zod'
import {
  VoiceServiceError,
  type ConnectVoiceUpstream,
  type ResolvedBailianCredentials,
} from './bailian-voice-config.ts'
import type { SttSession, SttSessionCallbacks } from './provider-ports.ts'

const MAX_PRE_START_BUFFER_BYTES = 512 * 1024
const FINISH_WAIT_TIMEOUT_MS = 5_000
const PARAFORMER_MODEL = 'paraformer-realtime-v2'

export interface ParaformerSessionOptions {
  credentials: ResolvedBailianCredentials
  connectUpstream: ConnectVoiceUpstream
  mode: VoiceCaptureMode
  languageHints?: readonly ('zh' | 'en')[] | undefined
  callbacks: SttSessionCallbacks
  finishTimeoutMs?: number | undefined
  signal?: AbortSignal | undefined
  model?: string | undefined
}

export const paraformerServerEventSchema = z.object({
  header: z.object({
    event: z.string().min(1),
    error_code: z.string().nullable().optional(),
    error_message: z.string().nullable().optional(),
  }),
  payload: z.object({
    output: z.object({
      sentence: z.object({
        text: z.string().nullable().optional(),
        sentence_end: z.boolean().nullable().optional(),
        heartbeat: z.boolean().nullable().optional(),
        sentence_id: z.union([z.string(), z.number().int().nonnegative()]).optional(),
        begin_time: z.unknown().optional(),
        end_time: z.unknown().optional(),
      }).nullable().optional(),
    }).nullable().optional(),
  }).nullable().optional(),
})

export async function createParaformerSession(options: ParaformerSessionOptions): Promise<SttSession> {
  const socket = await options.connectUpstream(options.credentials, options.signal)
  if (options.signal?.aborted) {
    socket.close(1000, 'cancelled')
    throw new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled')
  }
  const taskId = randomUUID().replaceAll('-', '')
  const finishTimeoutMs = options.finishTimeoutMs ?? FINISH_WAIT_TIMEOUT_MS
  let started = false
  let closed = false
  let committing = false
  let finishTimer: ReturnType<typeof setTimeout> | undefined
  const pendingAudio: Uint8Array[] = []
  let pendingAudioBytes = 0
  const segments = new Map<string, VoiceSegment>()
  const finalizedKeys = new Set<string>()
  let lastAnonymousFinal: string | undefined
  let currentKey: string | undefined
  let sequence = 0

  const clearTimer = () => {
    if (finishTimer !== undefined) clearTimeout(finishTimer)
    finishTimer = undefined
  }
  const shutdown = (reason: string) => {
    if (closed) return
    closed = true
    clearTimer()
    pendingAudio.length = 0
    pendingAudioBytes = 0
    options.signal?.removeEventListener('abort', cancel)
    socket.close(1000, reason)
  }
  const cancel = () => shutdown('cancelled')
  options.signal?.addEventListener('abort', cancel, { once: true })

  const emit = (kind: 'onInterim' | 'onFinal', values: VoiceSegment[]) => {
    const text = values.map(segment => segment.text).join('')
    if (text) options.callbacks[kind](text, values)
  }
  const finish = () => {
    if (closed) return
    const remaining = [...segments.values()]
    shutdown('finished')
    if (options.mode === 'hold') {
      if (remaining.length) emit('onFinal', remaining)
      else options.callbacks.onEmpty()
    } else {
      for (const segment of remaining) emit('onFinal', [segment])
      options.callbacks.onEmpty()
    }
    segments.clear()
  }
  const fail = (code: string, message: string) => {
    if (closed) return
    finish()
    options.callbacks.onError(code, message)
  }

  const sendFinishTask = () => {
    clearTimer()
    finishTimer = setTimeout(finish, finishTimeoutMs)
    try {
      socket.sendText(JSON.stringify({
        header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
        payload: { input: {} },
      }))
    } catch {
      finish()
    }
  }

  socket.onText((payload) => {
    if (closed) return
    let raw: unknown
    try { raw = JSON.parse(payload) } catch { return }
    const parsed = paraformerServerEventSchema.safeParse(raw)
    if (!parsed.success) return
    const event = parsed.data
    if (event.header.event === 'task-started') {
      if (started) return
      started = true
      for (const chunk of pendingAudio) socket.sendBinary(chunk)
      pendingAudio.length = 0
      pendingAudioBytes = 0
      options.callbacks.onReady()
      if (committing && !closed) sendFinishTask()
      return
    }
    if (event.header.event === 'result-generated') {
      const sentence = event.payload?.output?.sentence
      if (!sentence || sentence.heartbeat) return
      const text = sentence.text?.trim() ?? ''
      if (!text) return
      const start = z.number().int().nonnegative().safeParse(sentence.begin_time)
      const upstreamKey = sentence.sentence_id !== undefined
        ? `id:${sentence.sentence_id}`
        : start.success ? `time:${start.data}` : undefined
      if (upstreamKey !== undefined && finalizedKeys.has(upstreamKey)) return
      if (upstreamKey === undefined && currentKey === undefined && sentence.sentence_end && lastAnonymousFinal === text) return
      const key = upstreamKey ?? currentKey ?? `anonymous:${sequence + 1}`
      const anonymousKey = currentKey?.startsWith('anonymous:') ? currentKey : undefined
      const prior = segments.get(key) ?? (anonymousKey ? segments.get(anonymousKey) : undefined)
      if (anonymousKey && anonymousKey !== key) segments.delete(anonymousKey)
      const timing = voiceSegmentTimingSchema.safeParse({
        status: 'known', startMs: sentence.begin_time, endMs: sentence.end_time,
      })
      const segment: VoiceSegment = {
        id: prior?.id ?? `segment-${++sequence}`,
        text,
        finalized: sentence.sentence_end === true,
        timing: timing.success ? timing.data : { status: 'unknown' },
      }
      segments.set(key, segment)
      currentKey = key
      if (segment.finalized) {
        finalizedKeys.add(key)
        lastAnonymousFinal = upstreamKey === undefined ? text : undefined
        currentKey = undefined
        if (options.mode === 'continuous') {
          segments.delete(key)
          emit('onFinal', [segment])
          return
        }
      }
      emit('onInterim', options.mode === 'hold' ? [...segments.values()] : [segment])
      return
    }
    if (event.header.event === 'task-finished') finish()
    if (event.header.event === 'task-failed') {
      fail('VOICE_UPSTREAM_FAILED', 'Speech recognition upstream failed')
    }
  })
  socket.onError(() => fail('VOICE_UPSTREAM_FAILED', 'Speech recognition connection failed'))
  socket.onClose(() => {
    if (!closed) fail('VOICE_UPSTREAM_FAILED', 'Speech recognition connection closed')
  })

  try {
    socket.sendText(JSON.stringify({
      header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
      payload: {
        task_group: 'audio', task: 'asr', function: 'recognition', model: options.model?.trim() || PARAFORMER_MODEL,
        input: {},
        parameters: {
          format: 'pcm', sample_rate: VOICE_SAMPLE_RATE,
          language_hints: options.languageHints ?? ['zh', 'en'],
          semantic_punctuation_enabled: true, disfluency_removal_enabled: false, heartbeat: true,
        },
      },
    }))
  } catch (error) {
    shutdown('start-failed')
    throw error
  }
  const stop = () => {
    if (closed || committing) return
    committing = true
    if (started) sendFinishTask()
    else {
      clearTimer()
      finishTimer = setTimeout(finish, finishTimeoutMs)
    }
  }
  return {
    feedAudio(chunk) {
      if (closed || committing || !chunk.byteLength) return
      if (started) socket.sendBinary(chunk)
      else if (pendingAudioBytes + chunk.byteLength <= MAX_PRE_START_BUFFER_BYTES) {
        pendingAudio.push(chunk)
        pendingAudioBytes += chunk.byteLength
      }
    },
    commit: stop,
    stop,
    cancel,
  }
}

export { VoiceServiceError }
