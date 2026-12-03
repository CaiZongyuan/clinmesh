import {
  CURATED_SAMBERT_VOICES,
  VOICE_SAMPLE_RATE,
  selectPatientSambertVoice,
  type SambertVoiceId,
  type VoiceConfigResponse,
  type VoiceSynthesizeRequest,
} from '@clinmesh/contracts/voice'

export function buildVoiceConfigResponse(input: {
  readonly bailianConfigured: boolean
  readonly serverTokenConfigured: boolean
  readonly defaultVoice: SambertVoiceId
}): VoiceConfigResponse {
  return {
    sttProvider: input.bailianConfigured ? 'paraformer-realtime-v2' : 'web-speech',
    ttsProvider: input.bailianConfigured ? 'sambert' : 'web-speech',
    bailianConfigured: input.bailianConfigured,
    serverTokenConfigured: input.serverTokenConfigured,
    defaultVoice: input.defaultVoice,
    sampleRate: VOICE_SAMPLE_RATE,
    voices: [...CURATED_SAMBERT_VOICES],
  }
}

export function resolveVoiceSynthesisPlan(
  request: VoiceSynthesizeRequest,
  defaultVoice: SambertVoiceId,
  now: Date,
): { readonly voice: SambertVoiceId; readonly rate: number } {
  const patientSuggestion = selectPatientSambertVoice({
    gender: request.patientGender,
    birthDate: request.patientBirthDate,
    now,
  })
  const hasPatientContext = request.patientGender !== undefined || request.patientBirthDate !== undefined
  const voice = request.voice ?? (hasPatientContext ? patientSuggestion.voice : defaultVoice)
  const rate = request.rate ?? (request.voice === undefined && hasPatientContext ? patientSuggestion.rate : 1.0)
  return { voice, rate }
}
