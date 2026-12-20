import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { voiceSynthesizeRequestSchema, type VoiceSynthesizeRequest } from '@clinmesh/contracts/voice'
import type { DeploymentPolicyGuard } from '../../kernel/deployment-policy.ts'
import { VoiceServiceError, type ServerVoiceConfig, type VoiceCredentialOverrides } from './bailian-voice-config.ts'
import { resolveSpeechEndpoint, speechLookup } from './on-prem-endpoint.ts'
import type { TtsProviderPort } from './provider-ports.ts'

const MAX_PCM_BYTES = 10 * 1024 * 1024
const SAMPLE_RATE = 22_050

export class CosyVoiceProvider implements TtsProviderPort {
  readonly voices = [
    { id: 'warm-female', nameZh: '中文女声', nameEn: 'Chinese female', gender: 'female', ageGroup: 'adult' },
    { id: 'standard-male', nameZh: '中文男声', nameEn: 'Chinese male', gender: 'male', ageGroup: 'adult' },
  ] as const
  readonly defaultVoice = 'warm-female'
  readonly options = []

  constructor(readonly config: ServerVoiceConfig, readonly policy?: DeploymentPolicyGuard) {}

  assertExecutionAllowed(): void { this.#endpoint() }
  #endpoint() { return resolveSpeechEndpoint(this.policy, this.config.ttsEndpointId, ['http:', 'https:']) }
  isAvailable(): boolean { try { this.#endpoint(); return true } catch { return false } }

  async synthesize(input: VoiceSynthesizeRequest, _overrides?: VoiceCredentialOverrides, signal?: AbortSignal) {
    const request = voiceSynthesizeRequestSchema.parse(input)
    const voice = request.voice ?? this.defaultVoice
    const speaker = voice === 'warm-female' ? '中文女' : voice === 'standard-male' ? '中文男' : undefined
    if (!speaker) throw new VoiceServiceError('VOICE_OPTION_UNSUPPORTED', 'The requested voice is not available')
    const url = this.#endpoint()
    const controller = new AbortController()
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const timer = setTimeout(() => controller.abort(), this.config.upstreamTimeoutMs ?? 30_000)
    try {
      const pcm = await new Promise<Buffer>((resolve, reject) => {
        const body = new URLSearchParams({ tts_text: request.text, spk_id: speaker }).toString()
        const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
          method: 'POST', lookup: speechLookup, signal: combined,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body),
            ...(this.config.ttsToken ? { Authorization: `Bearer ${this.config.ttsToken}` } : {}),
          },
        }, async res => {
          if (res.statusCode !== 200) {
            res.destroy()
            reject(new VoiceServiceError(res.statusCode === 401 || res.statusCode === 403 ? 'VOICE_UPSTREAM_AUTH_FAILED' : 'VOICE_UPSTREAM_FAILED', 'Speech synthesis upstream rejected the request'))
            return
          }
          const contentType = res.headers['content-type']?.split(';')[0]?.trim()
          if (contentType && contentType !== 'application/octet-stream' && contentType !== 'audio/pcm') {
            res.destroy()
            reject(new VoiceServiceError('VOICE_INVALID_AUDIO', 'Speech synthesis returned invalid audio'))
            return
          }
          const chunks: Buffer[] = []
          let size = 0
          try {
            for await (const chunk of res) {
              const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              size += bytes.length
              if (size > MAX_PCM_BYTES) throw new VoiceServiceError('VOICE_INVALID_AUDIO', 'Speech synthesis audio exceeds the size limit')
              chunks.push(bytes)
            }
            if (!size || size % 2) throw new VoiceServiceError('VOICE_INVALID_AUDIO', 'Speech synthesis returned invalid PCM16 audio')
            resolve(Buffer.concat(chunks))
          } catch (error) { res.destroy(); reject(error) }
        })
        req.on('error', reject)
        req.end(body)
      })
      const wav = Buffer.alloc(44 + pcm.length)
      wav.write('RIFF', 0); wav.writeUInt32LE(36 + pcm.length, 4); wav.write('WAVEfmt ', 8)
      wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
      wav.writeUInt32LE(SAMPLE_RATE, 24); wav.writeUInt32LE(SAMPLE_RATE * 2, 28)
      wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(pcm.length, 40)
      pcm.copy(wav, 44)
      return { wav, voice, rate: 1 }
    } catch (error) {
      if (signal?.aborted) throw new VoiceServiceError('VOICE_SESSION_ABORTED', 'Voice request was cancelled')
      if (controller.signal.aborted) throw new VoiceServiceError('VOICE_UPSTREAM_TIMEOUT', 'Speech synthesis timed out')
      if (error instanceof VoiceServiceError) throw error
      throw new VoiceServiceError('VOICE_UPSTREAM_FAILED', 'Speech synthesis connection failed')
    } finally { clearTimeout(timer) }
  }
}
