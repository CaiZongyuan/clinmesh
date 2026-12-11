import type { SessionContext } from '@clinmesh/contracts/his'
import { VOICE_SAMPLE_RATE, type VoiceConfigResponse } from '@clinmesh/contracts/voice'
import { useQuery } from '@tanstack/react-query'
import { isModuleDisabledError, useModuleEnabled } from '../../shell/module-availability.ts'
import {
  isDeploymentPolicyAllowedInMatrix,
  useRuntimeCapabilities,
} from '../../shell/runtime-capabilities.ts'
import { getVoiceConfig } from './voice-api.ts'
import { useVoiceSettings } from './voice-settings-storage.ts'

export const FALLBACK_VOICE_CONFIG: VoiceConfigResponse = {
  sttProvider: 'unavailable',
  ttsProvider: 'unavailable',
  sttAvailable: false,
  ttsAvailable: false,
  browserFallbackAllowed: false,
  serverTokenConfigured: false,
  storedCredentialConfigured: false,
  policyDisabled: false,
  defaultVoice: null,
  sampleRate: VOICE_SAMPLE_RATE,
  voices: [],
  ttsOptions: [],
}

export function useVoiceConfig(session?: Pick<SessionContext, 'enabledModules'> | null) {
  const settings = useVoiceSettings()
  const voiceEnabled = useModuleEnabled('voice', session)
  const workspace = settings.workspace.trim()
  const capabilitiesQuery = useRuntimeCapabilities(voiceEnabled)

  const cloudAndBrowserAllowed = isDeploymentPolicyAllowedInMatrix(capabilitiesQuery.data, 'cloud-and-browser-voice')

  const query = useQuery({
    queryKey: ['voice-config', workspace, cloudAndBrowserAllowed],
    queryFn: ({ signal }) => getVoiceConfig(signal, settings),
    enabled: voiceEnabled,
    staleTime: 60_000,
    retry: false,
  })

  const moduleDisabled = !voiceEnabled || isModuleDisabledError(query.error)
  const policyDisabled = query.data?.policyDisabled === true

  const baseConfig = moduleDisabled || query.isPending || query.isError
    ? FALLBACK_VOICE_CONFIG
    : (query.data ?? FALLBACK_VOICE_CONFIG)
  const config: VoiceConfigResponse = policyDisabled
    ? { ...baseConfig, policyDisabled: true }
    : baseConfig

  return {
    ...query,
    config,
    moduleDisabled,
    policyDisabled,
  }
}
