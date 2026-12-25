import type { VoiceConfigResponse, VoiceSynthesizeRequest } from '@clinmesh/contracts/voice'
import { BailianVoiceProvider, type BailianProviderOptions } from '../../../infrastructure/voice/bailian-provider.ts'
import { FunAsrProvider } from '../../../infrastructure/voice/funasr-provider.ts'
import { CosyVoiceProvider } from '../../../infrastructure/voice/cosyvoice-provider.ts'
import { VoiceServiceError, type VoiceCredentialOverrides } from '../../../infrastructure/voice/bailian-voice-config.ts'
import type { SttProviderPort, SttSessionInput, TtsProviderPort } from '../../../infrastructure/voice/provider-ports.ts'
import { VoiceRateLimiter, type VoiceRateLimitConfig } from '../../../infrastructure/voice/voice-rate-limiter.ts'
import { buildVoiceConfigResponse } from '../domain/voice-policy.ts'
import type { VoicePort } from '../ports.ts'

export { VoiceServiceError } from '../../../infrastructure/voice/bailian-voice-config.ts'

export interface VoiceServiceOptions extends BailianProviderOptions {
  limits?: Partial<VoiceRateLimitConfig> | undefined
  sttProvider?: SttProviderPort | undefined
  ttsProvider?: TtsProviderPort | undefined
}

const DISABLED_VOICE_PROVIDER: SttProviderPort & TtsProviderPort = {
  isAvailable: () => false,
  voices: [], defaultVoice: '', options: [],
  openSession: async () => { throw new VoiceServiceError('VOICE_PROVIDER_UNCONFIGURED', 'Speech recognition is disabled') },
  synthesize: async () => { throw new VoiceServiceError('VOICE_PROVIDER_UNCONFIGURED', 'Speech synthesis is disabled') },
}

export class VoiceService implements VoicePort {
  readonly limiter: VoiceRateLimiter
  readonly #options: VoiceServiceOptions
  readonly #stt: SttProviderPort
  readonly #tts: TtsProviderPort
  readonly #cloud: BailianVoiceProvider

  constructor(options: VoiceServiceOptions = {}) {
    this.#options = options
    this.#cloud = new BailianVoiceProvider(options)
    this.#stt = options.sttProvider ?? (options.config?.sttProvider === 'funasr'
      ? new FunAsrProvider(options.config, options.deploymentPolicy)
      : options.config?.sttProvider === 'disabled' ? DISABLED_VOICE_PROVIDER : this.#cloud)
    this.#tts = options.ttsProvider ?? (options.config?.ttsProvider === 'cosyvoice'
      ? new CosyVoiceProvider(options.config, options.deploymentPolicy)
      : options.config?.ttsProvider === 'disabled' ? DISABLED_VOICE_PROVIDER : this.#cloud)
    this.limiter = new VoiceRateLimiter({ config: options.limits, now: () => (options.now?.() ?? new Date()).getTime() })
  }

  #assertClientSettings(overrides?: VoiceCredentialOverrides): void {
    const policy = this.#options.deploymentPolicy
    policy?.assertClientEndpointAllowed(overrides?.workspace)
    policy?.assertClientEndpointAllowed(overrides?.wsUrl)
    if (policy?.worldMode === 'live' && overrides?.actorId && this.#options.credentials?.exists()) {
      policy.assertClientEndpointAllowed(this.#options.credentials.getVoiceCredential(overrides.actorId)?.workspace)
    }
  }

  getConfig(overrides?: VoiceCredentialOverrides): VoiceConfigResponse {
    this.#assertClientSettings(overrides)
    const browserFallbackAllowed = this.#options.deploymentPolicy?.isAllowed('cloud-and-browser-voice') ?? true
    const { serverTokenConfigured, storedCredentialConfigured } = this.#stt !== this.#cloud && this.#tts !== this.#cloud
      ? { serverTokenConfigured: false, storedCredentialConfigured: false }
      : this.#cloud.credentialStatus(overrides)
    const config = buildVoiceConfigResponse({
      sttAvailable: this.#stt.isAvailable(overrides), ttsAvailable: this.#tts.isAvailable(overrides),
      browserFallbackAllowed, serverTokenConfigured, storedCredentialConfigured, voices: [...this.#tts.voices],
      defaultVoice: this.#tts.defaultVoice, ttsOptions: this.#tts.options,
    })
    if (this.#fileEnabled() && config.sttAvailable) config.fileTrial = true
    return config
  }

  #fileEnabled() {
    return this.#options.config?.fileTrial === true && this.#stt === this.#cloud
      && this.#options.deploymentPolicy?.worldMode === 'sandbox'
  }

  async transcribeFile(wav: ArrayBuffer, overrides: VoiceCredentialOverrides, signal: AbortSignal, valid: () => boolean) {
    this.#assertClientSettings(overrides)
    if (!this.#fileEnabled()) throw new VoiceServiceError('VOICE_PROVIDER_UNCONFIGURED', '录音文件转写未开放')
    return this.#cloud.transcribeFile(wav, overrides, signal, valid)
  }

  async synthesize(request: VoiceSynthesizeRequest, overrides?: VoiceCredentialOverrides, signal?: AbortSignal) {
    this.#assertClientSettings(overrides)
    this.#tts.assertExecutionAllowed?.(overrides)
    if (!this.#tts.isAvailable(overrides)) throw new VoiceServiceError('VOICE_PROVIDER_UNCONFIGURED', 'Speech synthesis is not configured', 503)
    const unsupported = (request.rate !== undefined && !this.#tts.options.includes('rate'))
      || (request.pitch !== undefined && !this.#tts.options.includes('pitch'))
      || (request.volume !== undefined && !this.#tts.options.includes('volume'))
      || ((request.patientGender !== undefined || request.patientBirthDate !== undefined) && !this.#tts.options.includes('patient-demographics'))
      || (request.voice !== undefined && !this.#tts.voices.some(voice => voice.id === request.voice))
    if (unsupported) throw new VoiceServiceError('VOICE_OPTION_UNSUPPORTED', 'The speech provider does not support the requested option', 400)
    return this.#tts.synthesize(request, overrides, signal)
  }

  async openSttSession(input: SttSessionInput) {
    this.#assertClientSettings(input.overrides)
    this.#stt.assertExecutionAllowed?.(input.overrides)
    if (!this.#stt.isAvailable(input.overrides)) throw new VoiceServiceError('VOICE_PROVIDER_UNCONFIGURED', 'Speech recognition is not configured', 503)
    return this.#stt.openSession(input)
  }
}
