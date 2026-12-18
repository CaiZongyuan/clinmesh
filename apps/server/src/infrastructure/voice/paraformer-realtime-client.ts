import { randomUUID } from 'node:crypto'
import { VOICE_SAMPLE_RATE, type VoiceCaptureMode } from '@clinmesh/contracts/voice'
import { z } from 'zod'
import {
  VoiceServiceError,
  type ConnectVoiceUpstream,
  type ResolvedBailianCredentials,
  type VoiceUpstreamConnectTimings,
  type VoiceUpstreamSocket,
} from './bailian-voice-config.ts'

const MAX_PRE_START_BUFFER_BYTES = 512 * 1024 // ~16 seconds of 16 kHz mono PCM16
const START_WAIT_TIMEOUT_MS = 10_000
const FINISH_WAIT_TIMEOUT_MS = 5_000
const PARAFORMER_MODEL = 'paraformer-realtime-v2'

export interface ParaformerSessionTelemetry {
  readonly taskId: string
  readonly traceId?: string | undefined
  readonly recordingId?: string | undefined
  readonly asrConnectMs: number
  readonly connectTimings?: VoiceUpstreamConnectTimings | undefined
  readonly taskStartedMs?: number | undefined
  readonly firstAudioSentMs?: number | undefined
  readonly firstPartialMs?: number | undefined
  readonly finishResultMs?: number | undefined
  readonly totalSessionMs: number
  readonly audioFramesForwarded: number
  readonly audioBytesForwarded: number
  readonly droppedPreStartBytes: number
  readonly closeReason: string
}

export interface ParaformerSessionCallbacks {
  onReady: () => void
  onInterim: (text: string) => void
  onFinal: (text: string) => void
  onEmpty: () => void
  onError: (code: string, message: string) => void
}

export interface ParaformerSessionOptions {
  credentials: ResolvedBailianCredentials
  connectUpstream: ConnectVoiceUpstream
  mode: VoiceCaptureMode
  languageHints?: readonly ('zh' | 'en')[] | undefined
  traceId?: string | undefined
  recordingId?: string | undefined
  onTelemetry?: ((telemetry: ParaformerSessionTelemetry) => void) | undefined
  callbacks: ParaformerSessionCallbacks
  startTimeoutMs?: number | undefined
  finishTimeoutMs?: number | undefined
}

export interface ParaformerSession {
  readonly taskId?: string | undefined
  feedAudio: (pcm16Chunk: Uint8Array) => void
  commit: () => void
  cancel: () => void
  close: () => void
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
      }).nullable().optional(),
    }).nullable().optional(),
  }).nullable().optional(),
})

/**
 * Manages one duplex streaming recognition session with Alibaba Cloud Bailian Paraformer v2.
 * Supports:
 * - `continuous` (hands-free): emits `onInterim` live and `onFinal` on every `sentence_end: true`.
 * - `hold` (push-to-talk): accumulates finalized sentences while the button is held and emits ONE
 *   combined `onFinal` (or `onEmpty`) when `commit()` completes `finish-task` -> `task-finished`.
 */
export async function createParaformerSession(
  options: ParaformerSessionOptions,
): Promise<ParaformerSession> {
  const sessionStartMs = performance.now()
  const roundMs = (value: number) => Math.max(0, Math.round(value))
  const socket: VoiceUpstreamSocket = await options.connectUpstream(options.credentials)
  const asrConnectMs = roundMs(performance.now() - sessionStartMs)
  const taskId = randomUUID().replaceAll('-', '')
  const startTimeoutMs = options.startTimeoutMs ?? START_WAIT_TIMEOUT_MS
  const finishTimeoutMs = options.finishTimeoutMs ?? FINISH_WAIT_TIMEOUT_MS

  let started = false
  let closed = false
  let committing = false
  let cancelled = false
  let continuousPendingPartial = ''
  let startTimer: ReturnType<typeof setTimeout> | undefined
  let finishTimer: ReturnType<typeof setTimeout> | undefined

  const pendingAudio: Uint8Array[] = []
  let pendingAudioBytes = 0
  let droppedPreStartBytes = 0
  let audioFramesForwarded = 0
  let audioBytesForwarded = 0
  let taskStartedMs: number | undefined
  let firstAudioSentMs: number | undefined
  let firstPartialMs: number | undefined
  let finishResultMs: number | undefined
  let telemetryEmitted = false

  // Used in `hold` mode to stitch multi-sentence push-to-talk utterances into one turn.
  const holdFinalizedParts: string[] = []
  let holdCurrentPartial = ''

  const emitTelemetry = (closeReason: string) => {
    if (telemetryEmitted) return
    telemetryEmitted = true
    if (options.onTelemetry === undefined) return
    options.onTelemetry({
      taskId,
      ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
      ...(options.recordingId === undefined ? {} : { recordingId: options.recordingId }),
      asrConnectMs,
      ...(socket.connectTimings === undefined ? {} : { connectTimings: socket.connectTimings }),
      ...(taskStartedMs === undefined ? {} : { taskStartedMs }),
      ...(firstAudioSentMs === undefined ? {} : { firstAudioSentMs }),
      ...(firstPartialMs === undefined ? {} : { firstPartialMs }),
      ...(finishResultMs === undefined ? {} : { finishResultMs }),
      totalSessionMs: roundMs(performance.now() - sessionStartMs),
      audioFramesForwarded,
      audioBytesForwarded,
      droppedPreStartBytes,
      closeReason,
    })
  }

  const sendBinaryAudio = (chunk: Uint8Array) => {
    if (firstAudioSentMs === undefined) {
      firstAudioSentMs = roundMs(performance.now() - sessionStartMs)
    }
    audioFramesForwarded += 1
    audioBytesForwarded += chunk.byteLength
    socket.sendBinary(chunk)
  }

  const clearTimers = () => {
    if (startTimer !== undefined) {
      clearTimeout(startTimer)
      startTimer = undefined
    }
    if (finishTimer !== undefined) {
      clearTimeout(finishTimer)
      finishTimer = undefined
    }
  }

  const combinedHoldText = (): string => {
    const parts = holdCurrentPartial.trim().length > 0
      ? [...holdFinalizedParts, holdCurrentPartial.trim()]
      : holdFinalizedParts
    return parts.join('').trim()
  }

  const finalizeHoldTurn = (reason = 'committed') => {
    clearTimers()
    if (cancelled || closed) return
    finishResultMs = roundMs(performance.now() - sessionStartMs)
    const finalText = combinedHoldText()
    closed = true
    socket.close(1000, reason)
    emitTelemetry(reason)
    if (finalText.length > 0) {
      options.callbacks.onFinal(finalText)
    } else {
      options.callbacks.onEmpty()
    }
  }

  const shutdown = (reason: string) => {
    if (closed) return
    closed = true
    clearTimers()
    pendingAudio.length = 0
    pendingAudioBytes = 0
    socket.close(1000, reason)
    emitTelemetry(reason)
  }

  const finalizeContinuousStop = (reason = 'task-finished') => {
    clearTimers()
    if (cancelled || closed) return
    finishResultMs = roundMs(performance.now() - sessionStartMs)
    const trailing = continuousPendingPartial.trim()
    continuousPendingPartial = ''
    shutdown(reason)
    if (trailing.length > 0) {
      options.callbacks.onFinal(trailing)
    }
    options.callbacks.onEmpty()
  }

  socket.onText((payload) => {
    if (closed) return
    let rawJson: unknown
    try {
      rawJson = JSON.parse(payload)
    } catch {
      return
    }
    const parsedEvent = paraformerServerEventSchema.safeParse(rawJson)
    if (!parsedEvent.success) {
      return
    }
    const event = parsedEvent.data
    const eventName = event.header.event

    if (eventName === 'task-started') {
      started = true
      taskStartedMs = roundMs(performance.now() - sessionStartMs)
      if (startTimer !== undefined) {
        clearTimeout(startTimer)
        startTimer = undefined
      }
      for (const chunk of pendingAudio) {
        sendBinaryAudio(chunk)
      }
      pendingAudio.length = 0
      pendingAudioBytes = 0
      options.callbacks.onReady()
      if (committing) {
        sendFinishTask()
      }
      return
    }

    if (eventName === 'result-generated') {
      const sentence = event.payload?.output?.sentence
      if (sentence === undefined || sentence === null || sentence.heartbeat === true) return
      const text = typeof sentence.text === 'string' ? sentence.text.trim() : ''
      if (text.length > 0 && firstPartialMs === undefined) {
        firstPartialMs = roundMs(performance.now() - sessionStartMs)
      }
      const sentenceEnd = sentence.sentence_end === true

      if (options.mode === 'continuous') {
        if (sentenceEnd) {
          continuousPendingPartial = ''
          if (text.length > 0) {
            options.callbacks.onFinal(text)
          }
        } else if (text.length > 0) {
          continuousPendingPartial = text
          options.callbacks.onInterim(text)
        }
        return
      }

      // Hold (push-to-talk) mode
      if (sentenceEnd) {
        if (text.length > 0) {
          holdFinalizedParts.push(text)
        }
        holdCurrentPartial = ''
      } else {
        holdCurrentPartial = text
      }
      const liveText = combinedHoldText()
      if (liveText.length > 0) {
        options.callbacks.onInterim(liveText)
      }
      return
    }

    if (eventName === 'task-finished') {
      if (options.mode === 'hold' && committing && !cancelled) {
        finalizeHoldTurn('USER_RELEASED')
      } else if (options.mode === 'continuous' && committing && !cancelled) {
        finalizeContinuousStop('task-finished')
      } else {
        shutdown('task-finished')
      }
      return
    }

    if (eventName === 'task-failed') {
      const code = event.header.error_code ?? 'VOICE_UPSTREAM_FAILED'
      const message = event.header.error_message ?? 'Paraformer recognition failed'
      shutdown(`task-failed:${code}`)
      options.callbacks.onError(code, message)
    }
  })

  socket.onError((error) => {
    if (closed) return
    shutdown('UPSTREAM_ERROR')
    options.callbacks.onError('VOICE_UPSTREAM_FAILED', error.message || 'Paraformer socket error')
  })

  socket.onClose((code, reason) => {
    if (closed) return
    if (options.mode === 'hold' && committing && !cancelled) {
      finalizeHoldTurn('USER_RELEASED')
      return
    }
    if (options.mode === 'continuous' && committing && !cancelled) {
      finalizeContinuousStop('task-finished')
      return
    }
    closed = true
    clearTimers()
    emitTelemetry(`upstream-close:${code}`)
    if (!cancelled && (!started || code !== 1000)) {
      options.callbacks.onError(
        'VOICE_UPSTREAM_FAILED',
        `Paraformer upstream closed unexpectedly (code ${code}${reason ? `: ${reason}` : ''})`,
      )
    }
  })

  const sendFinishTask = () => {
    socket.sendText(JSON.stringify({
      header: {
        action: 'finish-task',
        task_id: taskId,
        streaming: 'duplex',
      },
      payload: {
        input: {},
      },
    }))
    clearTimers()
    finishTimer = setTimeout(() => {
      if (options.mode === 'hold' && !cancelled) {
        finalizeHoldTurn('FINAL_RESULT_TIMEOUT')
      } else if (options.mode === 'continuous' && !cancelled) {
        finalizeContinuousStop('FINAL_RESULT_TIMEOUT')
      } else {
        shutdown('FINAL_RESULT_TIMEOUT')
      }
    }, finishTimeoutMs)
  }

  // Kick off the duplex Paraformer recognition session immediately upon socket open.
  socket.sendText(JSON.stringify({
    header: {
      action: 'run-task',
      task_id: taskId,
      streaming: 'duplex',
    },
    payload: {
      task_group: 'audio',
      task: 'asr',
      function: 'recognition',
      model: PARAFORMER_MODEL,
      input: {},
      parameters: {
        format: 'pcm',
        sample_rate: VOICE_SAMPLE_RATE,
        language_hints: options.languageHints ?? ['zh', 'en'],
        semantic_punctuation_enabled: true,
        disfluency_removal_enabled: false,
        heartbeat: true,
      },
    },
  }))

  startTimer = setTimeout(() => {
    if (started || closed || cancelled) return
    shutdown('ASR_TASK_TIMEOUT')
    options.callbacks.onError('VOICE_UPSTREAM_TIMEOUT', 'Timed out waiting for Paraformer task-started')
  }, startTimeoutMs)

  return {
    taskId,
    feedAudio: (pcm16Chunk) => {
      if (closed || committing || cancelled || pcm16Chunk.byteLength === 0) return
      if (!started) {
        if (pendingAudioBytes + pcm16Chunk.byteLength <= MAX_PRE_START_BUFFER_BYTES) {
          pendingAudio.push(pcm16Chunk)
          pendingAudioBytes += pcm16Chunk.byteLength
        } else {
          droppedPreStartBytes += pcm16Chunk.byteLength
        }
        return
      }
      sendBinaryAudio(pcm16Chunk)
    },
    commit: () => {
      if (closed || committing || cancelled) return
      committing = true
      if (started) {
        sendFinishTask()
      }
      // If `task-started` has not arrived yet, keep waiting on `startTimer`;
      // once `task-started` lands, it flushes buffered audio and then calls `sendFinishTask()`.
    },
    cancel: () => {
      cancelled = true
      shutdown('cancelled')
    },
    close: () => {
      if (closed || cancelled || committing) return
      if (options.mode === 'continuous') {
        committing = true
        if (started) {
          try {
            sendFinishTask()
            return
          } catch {
            finalizeContinuousStop()
            return
          }
        }
        clearTimers()
        finishTimer = setTimeout(() => {
          if (!cancelled) {
            finalizeContinuousStop()
          }
        }, finishTimeoutMs)
        return
      }
      if (started) {
        committing = true
        try {
          sendFinishTask()
          return
        } catch {
          // Fall through to hard close
        }
      }
      shutdown('closed')
    },
  }
}

export { VoiceServiceError }
