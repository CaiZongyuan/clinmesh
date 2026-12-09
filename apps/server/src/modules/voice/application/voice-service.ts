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
  type ResolvedBailianCredentials,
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
import type {
  DeploymentPolicyGuard,
  ServerCredentialStorePort,
} from '../../../kernel/index.ts'
import { buildVoiceConfigResponse, resolveVoiceSynthesisPlan } from '../domain/voice-policy.ts'
import type { SynthesizedSpeechResult, VoicePort } from '../ports.ts'

export { VoiceServiceError } from '../../../infrastructure/voice/bailian-voice-config.ts'

export interface VoiceServiceOptions {
  config?: ServerVoiceConfig | undefined
  limits?: Partial<VoiceRateLimitConfig> | undefined
  connectUpstream?: ConnectVoiceUpstream | undefined
  deploymentPolicy?: DeploymentPolicyGuard | undefined
  credentials?: ServerCredentialStorePort | undefined
  now?: (() => Date) | undefined
}

export class VoiceService implements VoicePort {
  readonly limiter: VoiceRateLimiter
  readonly #config: ServerVoiceConfig | undefined
  readonly #connectUpstream: ConnectVoiceUpstream
  readonly #deploymentPolicy: DeploymentPolicyGuard | undefined
  readonly #credentials: ServerCredentialStorePort | undefined
  readonly #now: () => Date

  constructor(options: VoiceServiceOptions = {}) {
    this.#config = options.config
    this.#connectUpstream = options.connectUpstream ?? connectDashScopeWebSocket
    this.#deploymentPolicy = options.deploymentPolicy
    this.#credentials = options.credentials
    this.#now = options.now ?? (() => new Date())
    this.limiter = new VoiceRateLimiter({
      config: options.limits,
      now: () => this.#now().getTime(),
    })
  }

  #resolveEffectiveOverrides(
    overrides?: VoiceCredentialOverrides,
  ): { readonly overrides: VoiceCredentialOverrides | undefined; readonly usesByok: boolean; readonly storedConfigured: boolean } {
    this.#deploymentPolicy?.assertClientEndpointAllowed(overrides?.workspace)
    const headerApiKey = overrides?.apiKey?.trim()
    if (headerApiKey !== undefined && headerApiKey.length > 0) {
      return {
        overrides,
        usesByok: true,
        storedConfigured: false,
      }
    }
    const actorId = overrides?.actorId?.trim()
    if (actorId !== undefined && actorId.length > 0 && this.#credentials !== undefined) {
      const stored = this.#credentials.getVoiceCredential(actorId)
      if (stored !== undefined) {
        this.#deploymentPolicy?.assertClientEndpointAllowed(stored.workspace)
        return {
          overrides: {
            actorId,
            apiKey: stored.apiKey,
            workspace: overrides?.workspace ?? stored.workspace,
          },
          usesByok: true,
          storedConfigured: true,
        }
      }
    }
    return {
      overrides,
      usesByok: false,
      storedConfigured: false,
    }
  }

  #resolveCredentialsForExecution(
    overrides?: VoiceCredentialOverrides,
  ): ResolvedBailianCredentials | null {
    this.#deploymentPolicy?.assertAllowed('cloud-and-browser-voice')
    const effective = this.#resolveEffectiveOverrides(overrides)
    if (effective.usesByok) {
      this.#deploymentPolicy?.assertAllowed('byok-model-keys')
    }
    return resolveBailianCredentials(this.#config, effective.overrides)
  }

  getConfig(overrides?: VoiceCredentialOverrides): VoiceConfigResponse {
    if (this.#deploymentPolicy?.worldMode === 'live') {
      this.#deploymentPolicy.assertClientEndpointAllowed(overrides?.workspace)
    }
    const voiceAllowed = this.#deploymentPolicy?.isAllowed('cloud-and-browser-voice') ?? true
    const byokAllowed = this.#deploymentPolicy?.isAllowed('byok-model-keys') ?? true
    const serverTokenConfigured = (this.#config?.bailianToken?.trim().length ?? 0) > 0

    let storedConfigured = false
    let effectiveOverrides = overrides
    if (voiceAllowed && byokAllowed) {
      const resolvedEffective = this.#resolveEffectiveOverrides(overrides)
      storedConfigured = resolvedEffective.storedConfigured
      effectiveOverrides = resolvedEffective.overrides
    } else if (!byokAllowed && overrides !== undefined) {
      effectiveOverrides = {
        ...(overrides.actorId === undefined ? {} : { actorId: overrides.actorId }),
        ...(overrides.workspace === undefined ? {} : { workspace: overrides.workspace }),
      }
    }

    const resolved = voiceAllowed
      ? resolveBailianCredentials(this.#config, effectiveOverrides)
      : null
    const base = buildVoiceConfigResponse({
      bailianConfigured: resolved !== null,
      serverTokenConfigured,
      defaultVoice: defaultSambertVoiceOf(this.#config),
    })
    return {
      ...base,
      ...(storedConfigured ? { storedCredentialConfigured: true } : {}),
      ...(!voiceAllowed ? { policyDisabled: true } : {}),
    }
  }

  async synthesize(
    request: VoiceSynthesizeRequest,
    overrides?: VoiceCredentialOverrides,
    signal?: AbortSignal,
  ): Promise<SynthesizedSpeechResult> {
    const credentials = this.#resolveCredentialsForExecution(overrides)
    if (credentials === null) {
      throw new VoiceServiceError(
        'VOICE_PROVIDER_UNCONFIGURED',
        'Bailian voice token is not configured. Set BAILIAN_TOKEN on the server or save a voice key in Settings > Models.',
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
    const credentials = this.#resolveCredentialsForExecution(input.overrides)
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
