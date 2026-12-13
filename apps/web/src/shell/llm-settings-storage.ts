import {
  LLM_RUNTIME_HEADERS,
  llmProviderKindSchema,
  llmReasoningEffortSchema,
  llmThinkingModeSchema,
  type LlmProviderKind,
  type LlmReasoningEffort,
  type LlmThinkingMode,
} from '@clinmesh/contracts/llm-runtime'
import type { LlmAgentRole } from '@clinmesh/contracts/agent-sessions'
import { useSyncExternalStore } from 'react'
import { z } from 'zod'

const LLM_SETTINGS_STORAGE_KEY = 'clinmesh.llm-settings:v1'
const LLM_SETTINGS_CHANGE_EVENT = 'clinmesh:llm-settings-change'

export type LiveLlmProviderKind = Exclude<LlmProviderKind, 'mock'>

const storedAgentConfigSchema = z.object({
  modelId: z.string().max(200),
  reasoningEffort: llmReasoningEffortSchema,
  thinkingMode: llmThinkingModeSchema.default('auto'),
  localProviderId: z.string().max(120).nullable().default(null),
})

const storedLlmSettingsSchema = z.object({
  mockMode: z.boolean(),
  provider: llmProviderKindSchema.exclude(['mock']),
  baseUrl: z.string().max(500),
  showLiveThinking: z.boolean().default(false),
  patient: storedAgentConfigSchema,
  assistant: storedAgentConfigSchema,
})

export type StoredAgentRoleConfig = z.infer<typeof storedAgentConfigSchema>
export type StoredLlmSettings = z.infer<typeof storedLlmSettingsSchema>

export const DEFAULT_PROVIDER_BASE_URLS: Record<LiveLlmProviderKind, string> = {
  'openai-compatible': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
}

export const DEFAULT_PROVIDER_MODELS: Record<LiveLlmProviderKind, string> = {
  'openai-compatible': 'gpt-4.1-mini',
  anthropic: 'claude-sonnet-4-5',
  gemini: 'gemini-2.5-flash',
}

export const DEFAULT_LLM_SETTINGS: StoredLlmSettings = {
  mockMode: false,
  provider: 'openai-compatible',
  baseUrl: DEFAULT_PROVIDER_BASE_URLS['openai-compatible'],
  showLiveThinking: false,
  patient: {
    modelId: DEFAULT_PROVIDER_MODELS['openai-compatible'],
    reasoningEffort: 'off',
    thinkingMode: 'auto',
    localProviderId: null,
  },
  assistant: {
    modelId: DEFAULT_PROVIDER_MODELS['openai-compatible'],
    reasoningEffort: 'medium',
    thinkingMode: 'auto',
    localProviderId: null,
  },
}

let cachedRaw: string | null | undefined
let cachedSnapshot: StoredLlmSettings = DEFAULT_LLM_SETTINGS

function stripLegacySecretFields(raw: string): { sanitizedRaw: string; hadSecret: boolean; parsed: StoredLlmSettings | null } {
  const json: unknown = JSON.parse(raw)
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return { sanitizedRaw: raw, hadSecret: false, parsed: null }
  }
  const record = { ...(json as Record<string, unknown>) }
  const hadSecret = 'apiKey' in record || 'api_key' in record || 'secret' in record
  if (hadSecret) {
    delete record.apiKey
    delete record.api_key
    delete record.secret
  }
  const parsed = storedLlmSettingsSchema.safeParse(record)
  if (!parsed.success) {
    return { sanitizedRaw: raw, hadSecret, parsed: null }
  }
  return {
    sanitizedRaw: JSON.stringify(parsed.data),
    hadSecret,
    parsed: parsed.data,
  }
}

export function purgeLegacyLlmCredentialsFromStorage(storage: Storage | undefined): boolean {
  if (storage === undefined) return false
  let changed = false
  try {
    const raw = storage.getItem(LLM_SETTINGS_STORAGE_KEY)
    if (raw !== null) {
      const result = stripLegacySecretFields(raw)
      if (result.hadSecret) {
        if (result.parsed !== null) {
          storage.setItem(LLM_SETTINGS_STORAGE_KEY, result.sanitizedRaw)
        } else {
          storage.removeItem(LLM_SETTINGS_STORAGE_KEY)
        }
        changed = true
      }
    }
  } catch {
    // Ignore restricted browser storage.
  }
  if (changed) {
    cachedRaw = undefined
  }
  return changed
}

export function readLlmSettings(): StoredLlmSettings {
  if (typeof window === 'undefined') return DEFAULT_LLM_SETTINGS
  try {
    const raw = window.localStorage.getItem(LLM_SETTINGS_STORAGE_KEY)
    if (raw === cachedRaw) return cachedSnapshot
    if (raw === null) {
      cachedRaw = null
      cachedSnapshot = DEFAULT_LLM_SETTINGS
      return cachedSnapshot
    }
    const result = stripLegacySecretFields(raw)
    if (result.hadSecret) {
      try {
        if (result.parsed !== null) {
          window.localStorage.setItem(LLM_SETTINGS_STORAGE_KEY, result.sanitizedRaw)
          cachedRaw = result.sanitizedRaw
        } else {
          window.localStorage.removeItem(LLM_SETTINGS_STORAGE_KEY)
          cachedRaw = null
        }
      } catch {
        cachedRaw = raw
      }
    } else {
      cachedRaw = raw
    }
    cachedSnapshot = result.parsed ?? DEFAULT_LLM_SETTINGS
    return cachedSnapshot
  } catch {
    return DEFAULT_LLM_SETTINGS
  }
}

export function writeLlmSettings(next: StoredLlmSettings): void {
  if (typeof window === 'undefined') return
  try {
    const sanitized = storedLlmSettingsSchema.parse(next)
    const serialized = JSON.stringify(sanitized)
    window.localStorage.setItem(LLM_SETTINGS_STORAGE_KEY, serialized)
    cachedRaw = serialized
    cachedSnapshot = sanitized
    window.dispatchEvent(new CustomEvent(LLM_SETTINGS_CHANGE_EVENT))
  } catch {
    // Ignore storage quota or private browsing write restrictions.
  }
}

export function updateLlmSettings(
  updater: (current: StoredLlmSettings) => StoredLlmSettings,
): StoredLlmSettings {
  const next = updater(readLlmSettings())
  writeLlmSettings(next)
  return next
}

function subscribeLlmSettings(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === LLM_SETTINGS_STORAGE_KEY) {
      cachedRaw = undefined
      listener()
    }
  }
  window.addEventListener(LLM_SETTINGS_CHANGE_EVENT, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(LLM_SETTINGS_CHANGE_EVENT, listener)
    window.removeEventListener('storage', onStorage)
  }
}

export function useLlmSettings(): StoredLlmSettings {
  return useSyncExternalStore(
    subscribeLlmSettings,
    readLlmSettings,
    () => DEFAULT_LLM_SETTINGS,
  )
}

export function buildLlmRequestHeaders(
  role: LlmAgentRole,
  settings: StoredLlmSettings = readLlmSettings(),
): Record<string, string> {
  const roleConfig = settings[role]
  if (settings.mockMode) {
    return {
      [LLM_RUNTIME_HEADERS.mode]: 'mock',
      [LLM_RUNTIME_HEADERS.provider]: 'mock',
      [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
      [LLM_RUNTIME_HEADERS.reasoningEffort]: roleConfig.reasoningEffort,
      [LLM_RUNTIME_HEADERS.thinkingMode]: roleConfig.thinkingMode,
    }
  }
  const localProviderId = roleConfig.localProviderId?.trim() ?? ''
  if (localProviderId.length > 0) {
    return {
      [LLM_RUNTIME_HEADERS.mode]: 'local',
      [LLM_RUNTIME_HEADERS.localProvider]: localProviderId,
      ...(roleConfig.modelId.trim().length > 0 ? { [LLM_RUNTIME_HEADERS.modelId]: roleConfig.modelId.trim() } : {}),
      [LLM_RUNTIME_HEADERS.reasoningEffort]: roleConfig.reasoningEffort,
      [LLM_RUNTIME_HEADERS.thinkingMode]: roleConfig.thinkingMode,
    }
  }
  const trimmedBaseUrl = settings.baseUrl.trim()
  const trimmedModel = roleConfig.modelId.trim()
  const defaultRoleConfig = DEFAULT_LLM_SETTINGS[role]
  const isAllDefaults = settings.provider === DEFAULT_LLM_SETTINGS.provider
    && (trimmedBaseUrl.length === 0 || trimmedBaseUrl === DEFAULT_PROVIDER_BASE_URLS[settings.provider])
    && (trimmedModel.length === 0 || trimmedModel === defaultRoleConfig.modelId)
    && roleConfig.reasoningEffort === defaultRoleConfig.reasoningEffort
    && roleConfig.thinkingMode === defaultRoleConfig.thinkingMode

  if (isAllDefaults) {
    return {}
  }

  const effectiveModel = trimmedModel || DEFAULT_PROVIDER_MODELS[settings.provider]
  const includeCustomBaseUrl = trimmedBaseUrl.length > 0
    && trimmedBaseUrl !== DEFAULT_PROVIDER_BASE_URLS[settings.provider]
  return {
    [LLM_RUNTIME_HEADERS.mode]: 'live',
    [LLM_RUNTIME_HEADERS.provider]: settings.provider,
    ...(includeCustomBaseUrl ? { [LLM_RUNTIME_HEADERS.baseUrl]: trimmedBaseUrl } : {}),
    [LLM_RUNTIME_HEADERS.modelId]: effectiveModel,
    [LLM_RUNTIME_HEADERS.reasoningEffort]: roleConfig.reasoningEffort,
    [LLM_RUNTIME_HEADERS.thinkingMode]: roleConfig.thinkingMode,
  }
}

export type { LlmReasoningEffort, LlmThinkingMode }
