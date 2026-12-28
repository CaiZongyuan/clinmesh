import { isIP } from 'node:net'
import type { VoiceConfigResponse, VoiceSynthesizeRequest } from '@clinmesh/contracts/voice'
import {
  isAlwaysBlockedMetadataHost,
  isAlwaysForbiddenIp,
  isBlockedSpecialHostname,
  isPrivateOrNonPublicIp,
  stripIpv6Brackets,
  type DeploymentPolicyGuard,
  type ServerCredentialStorePort,
} from '../../kernel/index.ts'
import {
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  connectDashScopeWebSocket, defaultSambertVoiceOf, resolveBailianCredentials, VoiceServiceError,
  type ConnectVoiceUpstream, type ServerVoiceConfig, type VoiceCredentialOverrides,
} from './bailian-voice-config.ts'
import { CURATED_SAMBERT_VOICES, selectPatientSambertVoice } from './bailian-voices.ts'
import { transcribeRecording } from './paraformer-file-client.ts'
import { createParaformerSession } from './paraformer-realtime-client.ts'
import type { SttProviderPort, SttSessionInput, TtsProviderPort } from './provider-ports.ts'
import { synthesizeSambertWav } from './sambert-tts-client.ts'

const VOICE_IDS = [
  'standard-male', 'natural-male', 'young-male', 'mature-male', 'warm-female',
  'composed-female', 'young-female', 'friendly-female', 'child', 'expressive-female',
] as const

export interface BailianProviderOptions {
  config?: ServerVoiceConfig | undefined
  connectUpstream?: ConnectVoiceUpstream | undefined
  deploymentPolicy?: DeploymentPolicyGuard | undefined
  credentials?: ServerCredentialStorePort | undefined
  now?: (() => Date) | undefined
}

function parseCanonicalUrl(raw: string | undefined): URL | undefined {
  const trimmed = raw?.trim()
  if (trimmed === undefined || trimmed.length === 0) return undefined
  try {
    return new URL(trimmed)
  } catch {
    return undefined
  }
}

function isAllowedServerPrivateTarget(url: URL): boolean {
  const bareHost = stripIpv6Brackets(url.hostname)
  if (isAlwaysBlockedMetadataHost(bareHost)) return false
  if (isIP(bareHost) !== 0) {
    return isPrivateOrNonPublicIp(bareHost) && !isAlwaysForbiddenIp(bareHost)
  }
  return isBlockedSpecialHostname(bareHost)
}

export class BailianVoiceProvider implements SttProviderPort, TtsProviderPort {
  readonly options: VoiceConfigResponse['ttsOptions'] = ['rate', 'pitch', 'volume', 'patient-demographics']
  readonly voices = CURATED_SAMBERT_VOICES.map((voice, i) => ({ ...voice, id: VOICE_IDS[i]! }))
  readonly defaultVoice: string
  readonly #options: BailianProviderOptions
  readonly #connect: ConnectVoiceUpstream

  constructor(options: BailianProviderOptions) {
    this.#options = options
    const configuredServerWsUrl = parseCanonicalUrl(options.config?.bailianWsUrl)
    this.#connect = options.connectUpstream ?? ((credentials, signal) => connectDashScopeWebSocket(
      credentials,
      signal,
      DEFAULT_HANDSHAKE_TIMEOUT_MS,
      {
        isRegisteredDestination: url => (
          options.deploymentPolicy?.isRegisteredEndpoint('speech', url.href) === true
          || (
            configuredServerWsUrl !== undefined
            && url.href === configuredServerWsUrl.href
            && isAllowedServerPrivateTarget(url)
          )
        ),
      },
    ))
    this.defaultVoice = this.#publicVoice(defaultSambertVoiceOf(options.config))
  }

  #publicVoice(cloudVoice: string): string {
    return VOICE_IDS[CURATED_SAMBERT_VOICES.findIndex(voice => voice.id === cloudVoice)]!
  }

  #effective(overrides?: VoiceCredentialOverrides) {
    const policy = this.#options.deploymentPolicy
    policy?.assertClientEndpointAllowed(overrides?.workspace)
    if (overrides?.apiKey?.trim()) return { overrides, storedConfigured: false, usesByok: true }
    const stored = overrides?.actorId ? this.#options.credentials?.getVoiceCredential(overrides.actorId) : undefined
    if (stored) {
      policy?.assertClientEndpointAllowed(stored.workspace)
      return {
        overrides: { ...overrides, apiKey: stored.apiKey, workspace: overrides?.workspace ?? stored.workspace },
        storedConfigured: true, usesByok: true,
      }
    }
    return { overrides, storedConfigured: false, usesByok: false }
  }

  credentialStatus(overrides?: VoiceCredentialOverrides) {
    const policy = this.#options.deploymentPolicy
    if (policy?.worldMode === 'live') policy.assertClientEndpointAllowed(overrides?.workspace)
    const allowed = policy?.isAllowed('cloud-and-browser-voice') ?? true
    const byokAllowed = policy?.isAllowed('byok-model-keys') ?? true
    const effective = allowed && byokAllowed ? this.#effective(overrides) : {
      overrides: { actorId: overrides?.actorId, workspace: overrides?.workspace }, storedConfigured: false,
    }
    return {
      available: allowed && resolveBailianCredentials(this.#options.config, effective.overrides) !== null,
      serverTokenConfigured: Boolean(this.#options.config?.bailianToken?.trim()),
      storedCredentialConfigured: effective.storedConfigured,
    }
  }

  isAvailable(overrides?: VoiceCredentialOverrides): boolean {
    return this.credentialStatus(overrides).available
  }

  #credentials(overrides?: VoiceCredentialOverrides) {
    this.#options.deploymentPolicy?.assertAllowed('cloud-and-browser-voice')
    const effective = this.#effective(overrides)
    if (effective.usesByok) this.#options.deploymentPolicy?.assertAllowed('byok-model-keys')
    const credentials = resolveBailianCredentials(this.#options.config, effective.overrides)
    if (!credentials) throw new VoiceServiceError('VOICE_PROVIDER_UNCONFIGURED', 'Speech service is not configured', 503)
    return credentials
  }

  assertExecutionAllowed(overrides?: VoiceCredentialOverrides): void {
    this.#credentials(overrides)
  }

  async transcribeFile(wav: ArrayBuffer, overrides: VoiceCredentialOverrides, signal: AbortSignal, valid: () => boolean) {
    const credentials = this.#credentials(overrides)
    return transcribeRecording(wav, credentials, signal, () => {
      if (!valid() || credentials.token !== this.#credentials(overrides).token) {
        throw new VoiceServiceError('VOICE_SESSION_ABORTED', '听写授权失效')
      }
    }, overrides.sttModel)
  }

  async openSession(input: SttSessionInput) {
    return createParaformerSession({
      credentials: this.#credentials(input.overrides), connectUpstream: this.#connect,
      mode: input.mode, languageHints: input.languageHints, callbacks: input.callbacks, signal: input.signal,
      model: input.overrides?.sttModel,
    })
  }

  async synthesize(request: VoiceSynthesizeRequest, overrides?: VoiceCredentialOverrides, signal?: AbortSignal) {
    const credentials = this.#credentials(overrides)
    const suggestion = selectPatientSambertVoice({
      gender: request.patientGender, birthDate: request.patientBirthDate, now: this.#options.now?.(),
    })
    const hasPatient = request.patientGender !== undefined || request.patientBirthDate !== undefined
    const voice = request.voice ?? (hasPatient ? this.#publicVoice(suggestion.voice) : this.defaultVoice)
    const index = this.voices.findIndex(option => option.id === voice)
    if (index < 0) throw new VoiceServiceError('VOICE_OPTION_UNSUPPORTED', 'The requested voice is not available', 400)
    const rate = request.rate ?? (!request.voice && hasPatient ? suggestion.rate : 1)
    const wav = await synthesizeSambertWav({
      credentials, connectUpstream: this.#connect, text: request.text,
      voice: CURATED_SAMBERT_VOICES[index]!.id, model: overrides?.ttsModel,
      rate, pitch: request.pitch, volume: request.volume, signal,
    })
    return { wav, voice, rate }
  }
}
