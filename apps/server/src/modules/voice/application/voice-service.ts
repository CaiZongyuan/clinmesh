import type {
  SyncActiveVoiceProviderResponse,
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
  type ParaformerSessionTelemetry,
} from '../../../infrastructure/voice/paraformer-realtime-client.ts'
import { PrevisitVoiceBindings, type PrevisitVoiceStorage } from '../../../infrastructure/voice/previsit-voice-bindings.ts'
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
  previsitStorage?: PrevisitVoiceStorage | undefined
}

export class VoiceService implements VoicePort {
  readonly limiter: VoiceRateLimiter
  readonly #config: ServerVoiceConfig | undefined
  readonly #connectUpstream: ConnectVoiceUpstream
  readonly #now: () => Date
  readonly #previsitBindings: PrevisitVoiceBindings

  constructor(options: VoiceServiceOptions = {}) {
    this.#config = options.config
    this.#connectUpstream = options.connectUpstream ?? connectDashScopeWebSocket
    this.#now = options.now ?? (() => new Date())
    this.#previsitBindings = new PrevisitVoiceBindings(options.previsitStorage, () => this.#now().getTime())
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

  syncWorkspaceVoiceOverrides(
    workspaceId: string,
    overrides?: VoiceCredentialOverrides,
    options?: { restore?: boolean },
  ): SyncActiveVoiceProviderResponse {
    const apiKey = overrides?.apiKey?.trim() ?? ''
    const workspace = overrides?.workspace?.trim() ?? ''
    const restore = options?.restore === true
    if (restore && (apiKey.length === 0 || this.#previsitBindings.hasWorkspace(workspaceId))) {
      const resolved = resolveBailianCredentials(this.#config, this.#previsitBindings.resolve(workspaceId))
      return {
        synced: false,
        bailianConfigured: resolved !== null,
        source: resolved === null ? 'unconfigured' : resolved.source === 'byok' ? 'workspace-byok' : 'server-env',
      }
    }
    if (apiKey.length > 0) {
      this.#previsitBindings.setWorkspace(
        workspaceId,
        { apiKey, ...(workspace.length > 0 ? { workspace } : {}) },
        restore,
      )
      return { synced: true, bailianConfigured: true, source: 'workspace-byok' }
    }
    this.#previsitBindings.setWorkspace(workspaceId, null)
    const serverConfigured = (this.#config?.bailianToken?.trim().length ?? 0) > 0
    return {
      synced: true,
      bailianConfigured: serverConfigured,
      source: serverConfigured ? 'server-env' : 'unconfigured',
    }
  }

  bindPrevisitVoiceOverrides(
    workspaceId: string,
    sessionId: string,
    expiresAtIso: string,
    overrides?: VoiceCredentialOverrides,
    virtualNow?: string,
  ): boolean {
    const apiKey = overrides?.apiKey?.trim() ?? ''
    if (apiKey.length === 0) return false
    const workspace = overrides?.workspace?.trim() ?? ''
    const nowMs = this.#now().getTime()
    const expiresMs = Date.parse(expiresAtIso)
    const anchorMs = virtualNow !== undefined ? Date.parse(virtualNow) : nowMs
    const remaining = expiresMs - anchorMs
    if (!Number.isFinite(remaining) || remaining <= 0) return false
    const expiresAtMs = nowMs + Math.min(remaining, 86_400_000)
    return this.#previsitBindings.setSession(workspaceId, sessionId, expiresAtMs, {
      apiKey,
      ...(workspace.length > 0 ? { workspace } : {}),
    })
  }

  clearPrevisitVoiceSession(sessionId: string): void {
    this.#previsitBindings.clearSession(sessionId)
  }

  resolvePrevisitVoiceOverrides(workspaceId: string, sessionId?: string): VoiceCredentialOverrides | undefined {
    return this.#previsitBindings.resolve(workspaceId, sessionId)
  }

  isPrevisitVoiceAvailable(workspaceId: string, sessionId?: string): boolean {
    return resolveBailianCredentials(this.#config, this.resolvePrevisitVoiceOverrides(workspaceId, sessionId)) !== null
  }

  close(): void {
    this.#previsitBindings.close()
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
    traceId?: string | undefined
    recordingId?: string | undefined
    onTelemetry?: ((telemetry: ParaformerSessionTelemetry) => void) | undefined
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
      traceId: input.traceId,
      recordingId: input.recordingId,
      onTelemetry: input.onTelemetry,
      callbacks: input.callbacks,
    })
  }
}
