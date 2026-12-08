import {
  capabilityMatrixResponseSchema,
  llmCredentialDeleteResponseSchema,
  llmCredentialUpsertResponseSchema,
  serverCredentialsStatusResponseSchema,
  voiceCredentialDeleteResponseSchema,
  voiceCredentialUpsertResponseSchema,
  type CapabilityMatrixResponse,
  type CredentialProviderKind,
  type DeploymentPolicyKey,
  type LlmCredentialDeleteResponse,
  type LlmCredentialStatus,
  type LlmCredentialUpsertRequest,
  type ServerCredentialsStatusResponse,
  type VoiceCredentialDeleteResponse,
  type VoiceCredentialStatus,
  type VoiceCredentialUpsertRequest,
} from '@clinmesh/contracts/runtime-assembly'
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query'
import { useContext } from 'react'
import { apiGet, apiMutation } from './api-client.ts'
import { purgeLegacyLlmCredentialsFromStorage } from './llm-settings-storage.ts'

const VOICE_SETTINGS_STORAGE_KEY = 'clinmesh.voice-settings:v1'

function purgeLegacyVoiceCredentialsInShell(storage: Storage | undefined): boolean {
  if (storage === undefined) return false
  try {
    const raw = storage.getItem(VOICE_SETTINGS_STORAGE_KEY)
    if (raw === null) return false
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
    const record = { ...(parsed as Record<string, unknown>) }
    if (!('apiKey' in record || 'api_key' in record || 'token' in record)) return false
    delete record.apiKey
    delete record.api_key
    delete record.token
    storage.setItem(VOICE_SETTINGS_STORAGE_KEY, JSON.stringify(record))
    return true
  } catch {
    return false
  }
}

export const runtimeCapabilityQueryKeys = {
  capabilities: ['runtime', 'capabilities'] as const,
  credentials: ['settings', 'credentials'] as const,
} as const

const LEGACY_SECRET_STORAGE_KEY_PATTERN = /^clinmesh\..*(api[-_]?key|bailian[-_]?token|voice[-_]?key|llm[-_]?key)/i

function purgeStandaloneLegacySecretKeys(storage: Storage | undefined): number {
  if (storage === undefined) return 0
  let removed = 0
  try {
    const keysToRemove: string[] = []
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i)
      if (key !== null && LEGACY_SECRET_STORAGE_KEY_PATTERN.test(key)) {
        keysToRemove.push(key)
      }
    }
    for (const key of keysToRemove) {
      storage.removeItem(key)
      removed += 1
    }
  } catch {
    // Ignore restricted browser storage environments.
  }
  return removed
}

/**
 * Removes legacy model/voice secrets from browser localStorage and sessionStorage
 * on upgrade so no API keys remain persisted in the browser.
 */
export function purgeLegacyBrowserCredentials(): { readonly cleaned: boolean } {
  if (typeof window === 'undefined') return { cleaned: false }
  const cleanedLocalLlm = purgeLegacyLlmCredentialsFromStorage(window.localStorage)
  const cleanedSessionLlm = purgeLegacyLlmCredentialsFromStorage(window.sessionStorage)
  const cleanedLocalVoice = purgeLegacyVoiceCredentialsInShell(window.localStorage)
  const cleanedSessionVoice = purgeLegacyVoiceCredentialsInShell(window.sessionStorage)
  const removedStandalone = purgeStandaloneLegacySecretKeys(window.localStorage)
    + purgeStandaloneLegacySecretKeys(window.sessionStorage)
  return {
    cleaned: cleanedLocalLlm
      || cleanedSessionLlm
      || cleanedLocalVoice
      || cleanedSessionVoice
      || removedStandalone > 0,
  }
}

export function getRuntimeCapabilities(signal?: AbortSignal): Promise<CapabilityMatrixResponse> {
  return apiGet('/api/assembly/v1/capabilities', capabilityMatrixResponseSchema, signal)
}

const fallbackCapabilitiesQueryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})

export function useRuntimeCapabilities(enabled = true) {
  const queryClient = useContext(QueryClientContext)
  return useQuery({
    queryKey: runtimeCapabilityQueryKeys.capabilities,
    queryFn: ({ signal }) => getRuntimeCapabilities(signal),
    enabled: enabled && queryClient !== undefined,
    staleTime: 30_000,
    retry: false,
  }, queryClient ?? fallbackCapabilitiesQueryClient)
}

export function isDeploymentPolicyAllowedInMatrix(
  matrix: CapabilityMatrixResponse | undefined,
  key: DeploymentPolicyKey,
): boolean {
  if (matrix === undefined) return true
  const entry = matrix.deploymentPolicy.find(item => item.item === key)
  return entry?.allowed ?? true
}

export function getServerCredentialsStatus(
  signal?: AbortSignal,
): Promise<ServerCredentialsStatusResponse> {
  return apiGet('/api/settings/v1/credentials', serverCredentialsStatusResponseSchema, signal)
}

export async function saveLlmCredential(
  input: LlmCredentialUpsertRequest,
): Promise<LlmCredentialStatus> {
  const result = await apiMutation('/api/settings/v1/credentials/llm', llmCredentialUpsertResponseSchema, input, {
    method: 'PUT',
  })
  return result.credential
}

export function deleteLlmCredential(provider: CredentialProviderKind): Promise<LlmCredentialDeleteResponse> {
  return apiMutation(
    `/api/settings/v1/credentials/llm/${encodeURIComponent(provider)}`,
    llmCredentialDeleteResponseSchema,
    {},
    { method: 'DELETE' },
  )
}

export async function saveVoiceCredential(
  input: VoiceCredentialUpsertRequest,
): Promise<VoiceCredentialStatus> {
  const result = await apiMutation('/api/settings/v1/credentials/voice', voiceCredentialUpsertResponseSchema, input, {
    method: 'PUT',
  })
  return result.credential
}

export function deleteVoiceCredential(): Promise<VoiceCredentialDeleteResponse> {
  return apiMutation(
    '/api/settings/v1/credentials/voice',
    voiceCredentialDeleteResponseSchema,
    {},
    { method: 'DELETE' },
  )
}
