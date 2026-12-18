import type { Server as HttpServer } from 'node:http'
import type {
  SambertVoiceId,
  SyncActiveVoiceProviderResponse,
  VoiceCaptureMode,
  VoiceConfigResponse,
  VoiceSynthesizeRequest,
} from '@clinmesh/contracts/voice'
import type { WebSocketServer } from 'ws'
import { createPortToken } from '../../kernel/index.ts'
import type {
  ConnectVoiceUpstream,
  ServerVoiceConfig,
  VoiceCredentialOverrides,
  VoiceUpstreamConnectTimings,
} from '../../infrastructure/voice/bailian-voice-config.ts'
import { VoiceServiceError } from '../../infrastructure/voice/bailian-voice-config.ts'
import type {
  ParaformerSession,
  ParaformerSessionCallbacks,
  ParaformerSessionTelemetry,
} from '../../infrastructure/voice/paraformer-realtime-client.ts'
import {
  VoiceRateLimiter,
  type SttConnectionLease,
  type VoiceRateLimitConfig,
} from '../../infrastructure/voice/voice-rate-limiter.ts'
import type { IdentityPort } from '../identity/ports.ts'

export {
  VoiceRateLimiter,
  VoiceServiceError,
  type ConnectVoiceUpstream,
  type ParaformerSession,
  type ParaformerSessionCallbacks,
  type ParaformerSessionTelemetry,
  type ServerVoiceConfig,
  type SttConnectionLease,
  type VoiceCredentialOverrides,
  type VoiceRateLimitConfig,
  type VoiceUpstreamConnectTimings,
}

export interface SynthesizedSpeechResult {
  wav: Uint8Array
  voice: SambertVoiceId
  rate: number
}

export interface VoicePort {
  readonly limiter?: VoiceRateLimiter | undefined
  getConfig(overrides?: VoiceCredentialOverrides): VoiceConfigResponse
  synthesize(
    request: VoiceSynthesizeRequest,
    overrides?: VoiceCredentialOverrides,
    signal?: AbortSignal,
  ): Promise<SynthesizedSpeechResult>
  openSttSession(input: {
    mode: VoiceCaptureMode
    languageHints?: readonly ('zh' | 'en')[] | undefined
    traceId?: string | undefined
    recordingId?: string | undefined
    onTelemetry?: ((telemetry: ParaformerSessionTelemetry) => void) | undefined
    overrides?: VoiceCredentialOverrides | undefined
    callbacks: ParaformerSessionCallbacks
    signal?: AbortSignal | undefined
  }): Promise<ParaformerSession>
  attachSttWebSocket?(server: HttpServer, identity: IdentityPort): WebSocketServer
  syncWorkspaceVoiceOverrides?(
    workspaceId: string,
    overrides?: VoiceCredentialOverrides,
    options?: { restore?: boolean },
  ): SyncActiveVoiceProviderResponse
  bindPrevisitVoiceOverrides?(
    workspaceId: string,
    sessionId: string,
    expiresAtIso: string,
    overrides?: VoiceCredentialOverrides,
    virtualNow?: string,
  ): boolean
  clearPrevisitVoiceSession?(sessionId: string): void
  resolvePrevisitVoiceOverrides?(
    workspaceId: string,
    sessionId?: string,
  ): VoiceCredentialOverrides | undefined
  isPrevisitVoiceAvailable?(workspaceId: string, sessionId?: string): boolean
  close?(): void
}

export const VOICE_PORT = createPortToken<VoicePort>('voice.port', {
  owner: 'voice',
  description: 'Optional L4 realtime speech STT/TTS proxy and Web Speech degradation port',
})
