import { VOICE_SAMPLE_RATE, type VoiceConfigResponse } from '@clinmesh/contracts/voice'

export function buildVoiceConfigResponse(input: Pick<VoiceConfigResponse,
  'sttAvailable' | 'ttsAvailable' | 'browserFallbackAllowed' | 'serverTokenConfigured'
  | 'storedCredentialConfigured' | 'voices' | 'defaultVoice' | 'ttsOptions'
>): VoiceConfigResponse {
  return {
    ...input,
    sttProvider: input.sttAvailable ? 'server' : input.browserFallbackAllowed ? 'web-speech' : 'unavailable',
    ttsProvider: input.ttsAvailable ? 'server' : input.browserFallbackAllowed ? 'web-speech' : 'unavailable',
    policyDisabled: !input.browserFallbackAllowed && !input.sttAvailable && !input.ttsAvailable,
    defaultVoice: input.ttsAvailable ? input.defaultVoice : null,
    voices: input.ttsAvailable ? input.voices : [],
    ttsOptions: input.ttsAvailable ? input.ttsOptions : [],
    sampleRate: VOICE_SAMPLE_RATE,
  }
}
