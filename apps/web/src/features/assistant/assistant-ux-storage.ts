import { genUiModeSchema } from '@clinmesh/contracts/openui'
import { useSyncExternalStore } from 'react'
import { z } from 'zod'
import { updateLlmSettings, useLlmSettings } from '../../shell/llm-settings-storage.ts'

const STORAGE_KEY = 'clinmesh.assistant.ux:v1'

export const assistantMessageEnterSchema = z.enum(['grow', 'flight', 'off'])
export type AssistantMessageEnter = z.infer<typeof assistantMessageEnterSchema>

export const assistantReasoningDisplaySchema = z.enum(['stepped', 'continuous', 'collapsed'])
export type AssistantReasoningDisplay = z.infer<typeof assistantReasoningDisplaySchema>

export const assistantOngoingIndicatorSchema = z.enum(['breathe', 'ring', 'shimmer'])
export type AssistantOngoingIndicator = z.infer<typeof assistantOngoingIndicatorSchema>

export const assistantSoundCueModeSchema = z.enum(['off', 'background', 'always'])
export type AssistantSoundCueMode = z.infer<typeof assistantSoundCueModeSchema>

export const assistantUxPreferencesSchema = z.object({
  version: z.literal(1),
  streamReveal: z.boolean(),
  smoothFollow: z.boolean(),
  messageEnter: assistantMessageEnterSchema,
  reasoningDisplay: assistantReasoningDisplaySchema,
  ongoingIndicator: assistantOngoingIndicatorSchema,
  showTurnNav: z.boolean(),
  soundCueMode: assistantSoundCueModeSchema,
  defaultGenUiMode: genUiModeSchema,
}).strict()

export type AssistantUxPreferences = z.infer<typeof assistantUxPreferencesSchema>

export const DEFAULT_ASSISTANT_UX_PREFERENCES: AssistantUxPreferences = {
  version: 1,
  streamReveal: true,
  smoothFollow: true,
  messageEnter: 'grow',
  reasoningDisplay: 'stepped',
  ongoingIndicator: 'breathe',
  showTurnNav: true,
  soundCueMode: 'off',
  defaultGenUiMode: 'auto',
}

let cachedPrefs: AssistantUxPreferences | null = null
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) {
    listener()
  }
}

export function readAssistantUxPreferences(): AssistantUxPreferences {
  if (cachedPrefs !== null) return cachedPrefs
  if (typeof window === 'undefined') return DEFAULT_ASSISTANT_UX_PREFERENCES
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (raw === null) {
      cachedPrefs = DEFAULT_ASSISTANT_UX_PREFERENCES
      return cachedPrefs
    }
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      cachedPrefs = DEFAULT_ASSISTANT_UX_PREFERENCES
      return cachedPrefs
    }
    const merged = {
      ...DEFAULT_ASSISTANT_UX_PREFERENCES,
      ...(parsed as Record<string, unknown>),
      version: 1 as const,
    }
    const validated = assistantUxPreferencesSchema.safeParse(merged)
    cachedPrefs = validated.success ? validated.data : DEFAULT_ASSISTANT_UX_PREFERENCES
    return cachedPrefs
  } catch {
    cachedPrefs = DEFAULT_ASSISTANT_UX_PREFERENCES
    return cachedPrefs
  }
}

export function updateAssistantUxPreferences(
  patch: Partial<Omit<AssistantUxPreferences, 'version'>>,
): AssistantUxPreferences {
  const current = readAssistantUxPreferences()
  const candidate = {
    ...current,
    ...patch,
    version: 1 as const,
  }
  const validated = assistantUxPreferencesSchema.safeParse(candidate)
  const next = validated.success ? validated.data : current
  cachedPrefs = next
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    } catch {
      // Storage quota errors are non-fatal.
    }
  }
  emitChange()
  return next
}

export function resetAssistantUxPreferences(): AssistantUxPreferences {
  return updateAssistantUxPreferences(DEFAULT_ASSISTANT_UX_PREFERENCES)
}

/**
 * Resolves the effective streaming reasoning display mode by combining the
 * UX display preference with the master `showLiveThinking` toggle.
 */
export function resolveEffectiveReasoningDisplay(
  reasoningDisplay: AssistantReasoningDisplay,
  showLiveThinking: boolean,
): AssistantReasoningDisplay {
  return showLiveThinking ? reasoningDisplay : 'collapsed'
}

/**
 * Atomically updates both `assistantUx.reasoningDisplay` and `llmSettings.showLiveThinking`
 * so switching reasoning display from any menu or settings page always takes effect.
 */
export function setReasoningDisplayPreference(mode: AssistantReasoningDisplay): void {
  updateAssistantUxPreferences({ reasoningDisplay: mode })
  updateLlmSettings(current => ({
    ...current,
    showLiveThinking: mode !== 'collapsed',
  }))
}

/**
 * Atomically updates `llmSettings.showLiveThinking` and keeps `assistantUx.reasoningDisplay`
 * in sync so toggling live thinking never drifts from the 3-way reasoning display selector.
 */
export function setShowLiveThinkingPreference(enabled: boolean): void {
  updateLlmSettings(current => ({
    ...current,
    showLiveThinking: enabled,
  }))
  const currentMode = readAssistantUxPreferences().reasoningDisplay
  updateAssistantUxPreferences({
    reasoningDisplay: enabled
      ? (currentMode === 'collapsed' ? 'stepped' : currentMode)
      : 'collapsed',
  })
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (typeof window !== 'undefined') {
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) {
        cachedPrefs = null
        emitChange()
      }
    }
    window.addEventListener('storage', onStorage)
    return () => {
      listeners.delete(listener)
      window.removeEventListener('storage', onStorage)
    }
  }
  return () => {
    listeners.delete(listener)
  }
}

export function useAssistantUxPreferences(): AssistantUxPreferences {
  return useSyncExternalStore(
    subscribe,
    readAssistantUxPreferences,
    () => DEFAULT_ASSISTANT_UX_PREFERENCES,
  )
}

export function useEffectiveReasoningDisplay(): AssistantReasoningDisplay {
  const ux = useAssistantUxPreferences()
  const llm = useLlmSettings()
  return resolveEffectiveReasoningDisplay(ux.reasoningDisplay, llm.showLiveThinking)
}
