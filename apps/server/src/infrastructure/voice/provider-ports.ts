import type {
  VoiceCaptureMode,
  VoiceOption,
  VoiceSegment,
  VoiceSynthesizeRequest,
  VoiceConfigResponse,
} from '@clinmesh/contracts/voice'
import type { VoiceCredentialOverrides } from './bailian-voice-config.ts'

export interface SttSessionCallbacks {
  onReady: () => void
  onInterim: (text: string, segments: VoiceSegment[]) => void
  onFinal: (text: string, segments: VoiceSegment[]) => void
  onEmpty: () => void
  onError: (code: string, message: string) => void
}

export interface SttSession {
  feedAudio: (pcm16Chunk: Uint8Array) => void
  commit: () => void
  stop: () => void
  cancel: () => void
}

export interface SttSessionInput {
  mode: VoiceCaptureMode
  languageHints?: readonly ('zh' | 'en')[] | undefined
  overrides?: VoiceCredentialOverrides | undefined
  callbacks: SttSessionCallbacks
  signal?: AbortSignal | undefined
}

export interface SttProviderPort {
  isAvailable(overrides?: VoiceCredentialOverrides): boolean
  assertExecutionAllowed?(overrides?: VoiceCredentialOverrides): void
  openSession(input: SttSessionInput): Promise<SttSession>
}

export interface SynthesizedSpeechResult {
  wav: Uint8Array
  voice: string
  rate: number
}

export interface TtsProviderPort {
  isAvailable(overrides?: VoiceCredentialOverrides): boolean
  assertExecutionAllowed?(overrides?: VoiceCredentialOverrides): void
  readonly voices: readonly VoiceOption[]
  readonly defaultVoice: string
  readonly options: VoiceConfigResponse['ttsOptions']
  synthesize(request: VoiceSynthesizeRequest, overrides?: VoiceCredentialOverrides, signal?: AbortSignal): Promise<SynthesizedSpeechResult>
}
