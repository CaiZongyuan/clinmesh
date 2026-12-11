import { randomUUID } from 'node:crypto'
import { VOICE_SAMPLE_RATE, voiceSegmentTimingSchema, type VoiceSegment } from '@clinmesh/contracts/voice'
import WebSocket from 'ws'
import { z } from 'zod'
import type { DeploymentPolicyGuard } from '../../kernel/deployment-policy.ts'
import { VoiceServiceError, type ServerVoiceConfig } from './bailian-voice-config.ts'
import { resolveSpeechEndpoint, speechLookup } from './on-prem-endpoint.ts'
import type { SttProviderPort, SttSession, SttSessionInput } from './provider-ports.ts'

const resultEventSchema = z.object({
  mode: z.enum(['2pass-online', '2pass-offline']), wav_name: z.string(),
  text: z.string().max(16_000), is_final: z.boolean(), index: z.number().int().nonnegative().optional(),
  timestamp: z.unknown().optional(), stamp_sents: z.unknown().optional(),
})
const eventSchema = z.union([
  resultEventSchema,
  z.object({ mode: z.undefined().optional(), wav_name: z.string(), text: z.literal(''), is_final: z.literal(true) }),
])
const timesSchema = z.array(z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])).min(1)

function timingOf(event: z.infer<typeof resultEventSchema>, audioDurationMs: number): VoiceSegment['timing'] {
  let raw = event.timestamp
  if (typeof raw === 'string') { try { raw = JSON.parse(raw) } catch { return { status: 'unknown' } } }
  if (raw === undefined && Array.isArray(event.stamp_sents)) {
    const sentences = z.array(z.object({ start: z.number(), end: z.number() })).safeParse(event.stamp_sents)
    if (sentences.success) raw = sentences.data.map(sentence => [sentence.start, sentence.end])
  }
  const pairs = timesSchema.safeParse(raw)
  if (!pairs.success || audioDurationMs === 0 || pairs.data.some(([start, end], i) => end < start || end > audioDurationMs || (i > 0 && start < pairs.data[i - 1]![1]))) return { status: 'unknown' }
  const timing = voiceSegmentTimingSchema.safeParse({ status: 'known', startMs: pairs.data[0]![0], endMs: pairs.data.at(-1)![1] })
  return timing.success ? timing.data : { status: 'unknown' }
}

export class FunAsrProvider implements SttProviderPort {
  constructor(readonly config: ServerVoiceConfig, readonly policy?: DeploymentPolicyGuard) {}
  #endpoint() { return resolveSpeechEndpoint(this.policy, this.config.sttEndpointId, ['ws:', 'wss:']) }
  assertExecutionAllowed(): void { this.#endpoint() }
  isAvailable(): boolean { try { this.#endpoint(); return true } catch { return false } }

  async openSession(input: SttSessionInput): Promise<SttSession> {
    if (input.signal?.aborted) throw new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled')
    const url = this.#endpoint()
    const ws = new WebSocket(url, {
      followRedirects: false, lookup: speechLookup, maxPayload: 128 * 1024,
      handshakeTimeout: this.config.upstreamTimeoutMs ?? 30_000,
      headers: this.config.sttToken ? { Authorization: `Bearer ${this.config.sttToken}` } : {},
    })
    await new Promise<void>((resolve, reject) => {
      const abort = () => { ws.terminate(); reject(new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled')) }
      input.signal?.addEventListener('abort', abort, { once: true })
      const cleanup = () => input.signal?.removeEventListener('abort', abort)
      ws.once('open', () => { cleanup(); resolve() })
      ws.once('error', error => { cleanup(); reject(new VoiceServiceError(/timed out|timeout/i.test(error.message) ? 'VOICE_UPSTREAM_TIMEOUT' : 'VOICE_UPSTREAM_FAILED', 'Speech recognition connection failed')) })
      ws.once('unexpected-response', (_req, response) => {
        cleanup(); response.destroy(); ws.terminate()
        reject(new VoiceServiceError(response.statusCode === 401 || response.statusCode === 403 ? 'VOICE_UPSTREAM_AUTH_FAILED' : 'VOICE_UPSTREAM_FAILED', 'Speech recognition handshake rejected'))
      })
    })
    if (input.signal?.aborted) { ws.terminate(); throw new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled') }
    const name = randomUUID()
    const completed: VoiceSegment[] = []
    const finalized = new Set<string>()
    const indexedIds = new Map<number, string>()
    let pending: VoiceSegment | undefined
    let sequence = 0
    let audioBytes = 0
    const segmentId = (index: number | undefined) => {
      if (index === undefined) return pending?.id ?? `segment-${++sequence}`
      let id = indexedIds.get(index)
      if (id === undefined) { id = `segment-${++sequence}`; indexedIds.set(index, id) }
      return id
    }
    let closed = false
    let stopping = false
    let finishTimer: ReturnType<typeof setTimeout> | undefined
    const emit = (kind: 'onInterim' | 'onFinal', segments: VoiceSegment[]) => {
      if (segments.length) input.callbacks[kind](segments.map(segment => segment.text).join(''), segments)
    }
    const cancel = () => {
      if (closed) return
      shutdown()
      pending = undefined
      completed.length = 0
      ws.terminate()
    }
    const shutdown = () => {
      closed = true
      clearTimeout(finishTimer)
      input.signal?.removeEventListener('abort', cancel)
      ws.close(1000, 'finished')
    }
    const finish = () => {
      if (closed) return
      shutdown()
      if (input.mode === 'hold') {
        const all = [...completed, ...(pending ? [pending] : [])]
        if (all.length) emit('onFinal', all)
        else input.callbacks.onEmpty()
      } else {
        if (pending) emit('onFinal', [pending])
        input.callbacks.onEmpty()
      }
      pending = undefined
      completed.length = 0
    }
    const fail = (code: string, message: string) => { if (!closed) { finish(); input.callbacks.onError(code, message) } }
    input.signal?.addEventListener('abort', cancel, { once: true })
    ws.on('error', () => fail('VOICE_UPSTREAM_FAILED', 'Speech recognition connection failed'))
    ws.on('close', () => fail('VOICE_UPSTREAM_FAILED', 'Speech recognition connection closed'))
    ws.on('message', (data, binary) => {
      if (closed) return
      if (binary) { fail('VOICE_UPSTREAM_FAILED', 'Speech recognition returned an invalid response'); return }
      let raw: unknown
      try { raw = JSON.parse(String(data)) } catch { fail('VOICE_UPSTREAM_FAILED', 'Speech recognition returned invalid JSON'); return }
      const parsed = eventSchema.safeParse(raw)
      if (!parsed.success || parsed.data.wav_name !== name) { fail('VOICE_UPSTREAM_FAILED', 'Speech recognition returned an invalid response'); return }
      const event = parsed.data
      if (event.mode === undefined) {
        if (stopping) finish()
        else fail('VOICE_UPSTREAM_FAILED', 'Speech recognition returned an unexpected stop response')
        return
      }
      const terminal = stopping && event.mode === '2pass-offline' && event.is_final
      const text = event.text.trim()
      if (text) {
        const timing = timingOf(event, audioBytes / (VOICE_SAMPLE_RATE * 2) * 1_000)
        const key = event.index !== undefined ? `index:${event.index}`
          : timing.status === 'known' ? `time:${timing.startMs}` : undefined
        if (key && finalized.has(key)) {
          if (terminal) finish()
          return
        }
        if (event.mode === '2pass-online') {
          const combinedTiming: VoiceSegment['timing'] = !pending ? timing
            : pending.timing.status === 'known' && timing.status === 'known' && timing.startMs >= pending.timing.endMs
              ? { status: 'known', startMs: pending.timing.startMs, endMs: timing.endMs }
              : { status: 'unknown' }
          pending = { id: segmentId(event.index), text: (pending?.text ?? '') + text, finalized: false, timing: combinedTiming }
          emit('onInterim', input.mode === 'hold' ? [...completed, pending] : [pending])
        } else {
          const segment: VoiceSegment = { id: segmentId(event.index), text, finalized: true, timing }
          if (key) finalized.add(key)
          pending = undefined
          if (input.mode === 'hold') { completed.push(segment); emit('onInterim', [...completed]) }
          else emit('onFinal', [segment])
        }
      }
      if (terminal) finish()
    })
    try {
      ws.send(JSON.stringify({ mode: '2pass', wav_name: name, wav_format: 'pcm', audio_fs: VOICE_SAMPLE_RATE, is_speaking: true, chunk_size: [5, 10, 5], chunk_interval: 10, itn: true }))
    } catch {
      cancel()
      throw new VoiceServiceError('VOICE_UPSTREAM_FAILED', 'Speech recognition could not start')
    }
    input.callbacks.onReady()
    const stop = () => {
      if (closed || stopping) return
      stopping = true
      finishTimer = setTimeout(finish, this.config.finishTimeoutMs ?? 5_000)
      try { ws.send(JSON.stringify({ is_speaking: false })) }
      catch { fail('VOICE_UPSTREAM_FAILED', 'Speech recognition could not stop') }
    }
    return {
      feedAudio: chunk => {
        if (closed || stopping || !chunk.length) return
        if (chunk.length % 2 || chunk.length > 256 * 1024) { fail('VOICE_INVALID_AUDIO', 'Speech recognition requires mono PCM16 frames'); return }
        try { ws.send(chunk, { binary: true }); audioBytes += chunk.byteLength }
        catch { fail('VOICE_UPSTREAM_FAILED', 'Speech recognition could not send audio') }
      }, commit: stop, stop, cancel,
    }
  }
}
