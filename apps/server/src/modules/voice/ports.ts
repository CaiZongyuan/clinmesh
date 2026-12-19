import type { Server as HttpServer } from 'node:http'
import type {
  AmbientView,
  VoiceCaptureMode,
  VoiceConfigResponse,
  VoiceSynthesizeRequest,
} from '@clinmesh/contracts/voice'
import type { WebSocketServer } from 'ws'
import { createPortToken, type ActorContext } from '../../kernel/index.ts'
import type {
  ConnectVoiceUpstream,
  ServerVoiceConfig,
  VoiceCredentialOverrides,
} from '../../infrastructure/voice/bailian-voice-config.ts'
import { VoiceServiceError } from '../../infrastructure/voice/bailian-voice-config.ts'
import type { SttSession, SttSessionCallbacks } from '../../infrastructure/voice/provider-ports.ts'
export type { SttProviderPort, TtsProviderPort, SttSession, SttSessionCallbacks } from '../../infrastructure/voice/provider-ports.ts'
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
  type ServerVoiceConfig,
  type SttConnectionLease,
  type VoiceCredentialOverrides,
  type VoiceRateLimitConfig,
}

export interface SynthesizedSpeechResult {
  wav: Uint8Array
  voice: string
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
  transcribeFile?(wav: ArrayBuffer, overrides: VoiceCredentialOverrides, signal: AbortSignal, valid: () => boolean): Promise<string>
  openSttSession(input: {
    mode: VoiceCaptureMode
    languageHints?: readonly ('zh' | 'en')[] | undefined
    overrides?: VoiceCredentialOverrides | undefined
    callbacks: SttSessionCallbacks
    signal?: AbortSignal | undefined
  }): Promise<SttSession>
  attachSttWebSocket?(server: HttpServer, identity: IdentityPort): WebSocketServer
  readAmbientScribe?(actor: ActorContext, caseId: string): AmbientView | undefined
  onAmbientSegmentSaved?(listener: (payload: { readonly actor: ActorContext; readonly caseId: string }) => void): () => void
}

export const VOICE_PORT = createPortToken<VoicePort>('voice.port', {
  owner: 'voice',
  description: 'Optional L4 realtime speech STT/TTS proxy and Web Speech degradation port',
})
