import type {
  VoiceCaptureMode,
  VoiceConfigResponse,
  VoiceSynthesizeRequest,
} from '@clinmesh/contracts/voice'
import {
  connectDashScopeWebSocket,
  defaultSambertVoiceOf,
  resolveBailianCredentials,
  VoiceServiceError,
  type ConnectVoiceUpstream,
  type ServerVoiceConfig,
  type VoiceCredentialOverrides,
} from '../../../infrastructure/voice/bailian-voice-config.ts'
import {
  createParaformerSession,
  type ParaformerSession,
  type ParaformerSessionCallbacks,
} from '../../../infrastructure/voice/paraformer-realtime-client.ts'
import { synthesizeSambertWav } from '../../../infrastructure/voice/sambert-tts-client.ts'
import {
  VoiceRateLimiter,
  type VoiceRateLimitConfig,
} from '../../../infrastructure/voice/voice-rate-limiter.ts'
import { buildVoiceConfigResponse, resolveVoiceSynthesisPlan } from '../domain/voice-policy.ts'
import type { SynthesizedSpeechResult, VoicePort } from '../ports.ts'

export { VoiceServiceError } from '../../../infrastructure/voice/bailian-voice-config.ts'

export interface VoiceServiceOptions {
  config?: ServerVoiceConfig | undefined
  limits?: Partial<VoiceRateLimitConfig> | undefined
  connectUpstream?: ConnectVoiceUpstream | undefined
  now?: (() => Date) | undefined
}

export class VoiceService implements VoicePort {
  readonly limiter: VoiceRateLimiter
  readonly #config: ServerVoiceConfig | undefined
  readonly #connectUpstream: ConnectVoiceUpstream
  readonly #now: () => Date

  constructor(options: VoiceServiceOptions = {}) {
    this.#config = options.config
    this.#connectUpstream = options.connectUpstream ?? connectDashScopeWebSocket
    this.#now = options.now ?? (() => new Date())
    this.limiter = new VoiceRateLimiter({
      config: options.limits,
      now: () => this.#now().getTime(),
    })
  }

  getConfig(overrides?: VoiceCredentialOverrides): VoiceConfigResponse {
    const serverTokenConfigured = (this.#config?.bailianToken?.trim().length ?? 0) > 0
    const resolved = resolveBailianCredentials(this.#config, overrides)
    return buildVoiceConfigResponse({
      bailianConfigured: resolved !== null,
      serverTokenConfigured,
      defaultVoice: defaultSambertVoiceOf(this.#config),
    })
  }

  async synthesize(
    request: VoiceSynthesizeRequest,
    overrides?: VoiceCredentialOverrides,
    signal?: AbortSignal,
  ): Promise<SynthesizedSpeechResult> {
    const credentials = resolveBailianCredentials(this.#config, overrides)
    if (credentials === null) {
      throw new VoiceServiceError(
        'VOICE_PROVIDER_UNCONFIGURED',
        'Bailian voice token is not configured. Set BAILIAN_TOKEN on the server or provide a browser-local key in Settings > Models.',
        503,
      )
    }

    const { voice, rate } = resolveVoiceSynthesisPlan(
      request,
      defaultSambertVoiceOf(this.#config),
      this.#now(),
    )

    const wav = await synthesizeSambertWav({
      credentials,
      connectUpstream: this.#connectUpstream,
      text: request.text,
      voice,
      rate,
      pitch: request.pitch,
      volume: request.volume,
      signal,
    })

    return { wav, voice, rate }
  }

  async openSttSession(input: {
    mode: VoiceCaptureMode
    languageHints?: readonly ('zh' | 'en')[] | undefined
    overrides?: VoiceCredentialOverrides | undefined
    callbacks: ParaformerSessionCallbacks
    signal?: AbortSignal | undefined
  }): Promise<ParaformerSession> {
    const credentials = resolveBailianCredentials(this.#config, input.overrides)
    if (credentials === null) {
      throw new VoiceServiceError(
        'VOICE_PROVIDER_UNCONFIGURED',
        'Bailian voice token is not configured. Switch to Web Speech fallback or configure BAILIAN_TOKEN.',
        503,
      )
    }
    return await createParaformerSession({
      credentials,
      connectUpstream: (creds, upstreamSignal) => this.#connectUpstream(creds, upstreamSignal ?? input.signal),
      mode: input.mode,
      languageHints: input.languageHints,
      callbacks: input.callbacks,
    })
  }
}
