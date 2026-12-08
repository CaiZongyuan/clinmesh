import {
  VOICE_RUNTIME_HEADERS,
  sambertVoiceIdSchema,
  type SambertVoiceId,
} from '@clinmesh/contracts/voice'
import { useSyncExternalStore } from 'react'
import { z } from 'zod'

const VOICE_SETTINGS_STORAGE_KEY = 'clinmesh.voice-settings:v1'
const VOICE_SETTINGS_CHANGE_EVENT = 'clinmesh:voice-settings-change'

const preferredVoiceSchema = z.union([z.literal('auto'), sambertVoiceIdSchema])
const rawRecordSchema = z.record(z.string(), z.unknown())

const storedVoiceSettingsSchema = z.object({
  workspace: z.string().max(128).default(''),
  autoSpeakPatient: z.boolean().default(true),
  preferredVoice: preferredVoiceSchema.default('auto'),
  speechRate: z.number().min(0.5).max(2).default(1),
  selectedDeviceId: z.string().max(256).default(''),
})

export type PreferredVoiceSetting = 'auto' | SambertVoiceId
export type StoredVoiceSettings = z.infer<typeof storedVoiceSettingsSchema>

export const DEFAULT_VOICE_SETTINGS: StoredVoiceSettings = {
  workspace: '',
  autoSpeakPatient: true,
  preferredVoice: 'auto',
  speechRate: 1,
  selectedDeviceId: '',
}

let cachedRaw: string | null | undefined
let cachedSnapshot: StoredVoiceSettings = DEFAULT_VOICE_SETTINGS

function stripLegacyVoiceSecrets(
  raw: string,
): { sanitizedRaw: string; hadSecret: boolean; parsed: StoredVoiceSettings | null } {
  const json: unknown = JSON.parse(raw)
  const recordResult = rawRecordSchema.safeParse(json)
  if (!recordResult.success) {
    return { sanitizedRaw: raw, hadSecret: false, parsed: null }
  }
  const record = { ...recordResult.data }
  const hadSecret = 'apiKey' in record || 'api_key' in record || 'token' in record
  if (hadSecret) {
    delete record.apiKey
    delete record.api_key
    delete record.token
  }
  const parsed = storedVoiceSettingsSchema.safeParse(record)
  if (!parsed.success) {
    return { sanitizedRaw: raw, hadSecret, parsed: null }
  }
  return {
    sanitizedRaw: JSON.stringify(parsed.data),
    hadSecret,
    parsed: parsed.data,
  }
}

export function purgeLegacyVoiceCredentialsFromStorage(storage: Storage | undefined): boolean {
  if (storage === undefined) return false
  let changed = false
  try {
    const raw = storage.getItem(VOICE_SETTINGS_STORAGE_KEY)
    if (raw !== null) {
      const result = stripLegacyVoiceSecrets(raw)
      if (result.hadSecret) {
        if (result.parsed !== null) {
          storage.setItem(VOICE_SETTINGS_STORAGE_KEY, result.sanitizedRaw)
        } else {
          storage.removeItem(VOICE_SETTINGS_STORAGE_KEY)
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

export function readVoiceSettings(): StoredVoiceSettings {
  if (typeof window === 'undefined') return DEFAULT_VOICE_SETTINGS
  try {
    const raw = window.localStorage.getItem(VOICE_SETTINGS_STORAGE_KEY)
    if (raw === cachedRaw) return cachedSnapshot
    if (raw === null) {
      cachedRaw = null
      cachedSnapshot = DEFAULT_VOICE_SETTINGS
      return cachedSnapshot
    }
    const result = stripLegacyVoiceSecrets(raw)
    if (result.hadSecret) {
      try {
        if (result.parsed !== null) {
          window.localStorage.setItem(VOICE_SETTINGS_STORAGE_KEY, result.sanitizedRaw)
          cachedRaw = result.sanitizedRaw
        } else {
          window.localStorage.removeItem(VOICE_SETTINGS_STORAGE_KEY)
          cachedRaw = null
        }
      } catch {
        cachedRaw = raw
      }
    } else {
      cachedRaw = raw
    }
    cachedSnapshot = result.parsed ?? DEFAULT_VOICE_SETTINGS
    return cachedSnapshot
  } catch {
    return DEFAULT_VOICE_SETTINGS
  }
}

export function writeVoiceSettings(next: StoredVoiceSettings): void {
  if (typeof window === 'undefined') return
  try {
    const sanitized = storedVoiceSettingsSchema.parse(next)
    const serialized = JSON.stringify(sanitized)
    window.localStorage.setItem(VOICE_SETTINGS_STORAGE_KEY, serialized)
    cachedRaw = serialized
    cachedSnapshot = sanitized
    window.dispatchEvent(new CustomEvent(VOICE_SETTINGS_CHANGE_EVENT))
  } catch {
    // Ignore storage quota or private browsing write restrictions.
  }
}

export function updateVoiceSettings(
  updater: (current: StoredVoiceSettings) => StoredVoiceSettings,
): StoredVoiceSettings {
  const next = updater(readVoiceSettings())
  writeVoiceSettings(next)
  return next
}

function subscribeVoiceSettings(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === VOICE_SETTINGS_STORAGE_KEY) {
      cachedRaw = undefined
      listener()
    }
  }
  window.addEventListener(VOICE_SETTINGS_CHANGE_EVENT, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(VOICE_SETTINGS_CHANGE_EVENT, listener)
    window.removeEventListener('storage', onStorage)
  }
}

export function useVoiceSettings(): StoredVoiceSettings {
  return useSyncExternalStore(
    subscribeVoiceSettings,
    readVoiceSettings,
    () => DEFAULT_VOICE_SETTINGS,
  )
}

export function buildVoiceRequestHeaders(
  settings: StoredVoiceSettings = readVoiceSettings(),
): Record<string, string> {
  const headers: Record<string, string> = {}
  const workspace = settings.workspace.trim()
  if (workspace.length > 0) {
    headers[VOICE_RUNTIME_HEADERS.workspace] = workspace
  }
  return headers
}
