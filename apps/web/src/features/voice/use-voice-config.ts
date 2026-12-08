import {
  CURATED_SAMBERT_VOICES,
  DEFAULT_SAMBERT_VOICE,
  VOICE_SAMPLE_RATE,
  type VoiceConfigResponse,
} from '@clinmesh/contracts/voice'
import { useQuery } from '@tanstack/react-query'
import {
  isDeploymentPolicyAllowedInMatrix,
  useRuntimeCapabilities,
} from '../../shell/runtime-capabilities.ts'
import { getVoiceConfig } from './voice-api.ts'
import { useVoiceSettings } from './voice-settings-storage.ts'

export const FALLBACK_VOICE_CONFIG: VoiceConfigResponse = {
  sttProvider: 'web-speech',
  ttsProvider: 'web-speech',
  bailianConfigured: false,
  serverTokenConfigured: false,
  storedCredentialConfigured: false,
  policyDisabled: false,
  defaultVoice: DEFAULT_SAMBERT_VOICE,
  sampleRate: VOICE_SAMPLE_RATE,
  voices: [...CURATED_SAMBERT_VOICES],
}

export function useVoiceConfig() {
  const settings = useVoiceSettings()
  const workspace = settings.workspace.trim()
  const capabilitiesQuery = useRuntimeCapabilities()

  const query = useQuery({
    queryKey: ['voice-config', workspace],
    queryFn: ({ signal }) => getVoiceConfig(signal, settings),
    staleTime: 60_000,
    retry: false,
  })

  const policyDisabled = query.data?.policyDisabled === true
    || !isDeploymentPolicyAllowedInMatrix(capabilitiesQuery.data, 'cloud-and-browser-voice')

  const baseConfig = query.data ?? FALLBACK_VOICE_CONFIG
  const config: VoiceConfigResponse = policyDisabled
    ? { ...baseConfig, policyDisabled: true }
    : baseConfig

  return {
    ...query,
    config,
    policyDisabled,
  }
}
