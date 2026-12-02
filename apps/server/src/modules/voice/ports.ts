import type { Server as HttpServer } from 'node:http'
import type {
  SambertVoiceId,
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
} from '../../infrastructure/voice/bailian-voice-config.ts'
import { VoiceServiceError } from '../../infrastructure/voice/bailian-voice-config.ts'
import type {
  ParaformerSession,
  ParaformerSessionCallbacks,
} from '../../infrastructure/voice/paraformer-realtime-client.ts'
import type { IdentityPort } from '../identity/ports.ts'

export {
  VoiceServiceError,
  type ConnectVoiceUpstream,
  type ParaformerSession,
  type ParaformerSessionCallbacks,
  type ServerVoiceConfig,
  type VoiceCredentialOverrides,
}

export interface SynthesizedSpeechResult {
  wav: Uint8Array
  voice: SambertVoiceId
  rate: number
}

export interface VoicePort {
  getConfig(overrides?: VoiceCredentialOverrides): VoiceConfigResponse
  synthesize(
    request: VoiceSynthesizeRequest,
    overrides?: VoiceCredentialOverrides,
    signal?: AbortSignal,
  ): Promise<SynthesizedSpeechResult>
  openSttSession(input: {
    mode: VoiceCaptureMode
    languageHints?: readonly ('zh' | 'en')[] | undefined
    overrides?: VoiceCredentialOverrides | undefined
    callbacks: ParaformerSessionCallbacks
  }): Promise<ParaformerSession>
  attachSttWebSocket?(server: HttpServer, identity: IdentityPort): WebSocketServer
}

export const VOICE_PORT = createPortToken<VoicePort>('voice.port', {
  owner: 'voice',
  description: 'Optional L4 realtime speech STT/TTS proxy and Web Speech degradation port',
})
