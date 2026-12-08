import { useSyncExternalStore } from 'react'
import { z } from 'zod'

export const consultationPipSnapPresetSchema = z.enum(['left-bottom', 'mid-bottom', 'right-bottom'])
export type ConsultationPipSnapPreset = z.infer<typeof consultationPipSnapPresetSchema>

export const CONSULTATION_PIP_PREFS_STORAGE_KEY = 'clinmesh.outpatient.consultation-pip-prefs:v1'
export const CONSULTATION_PEEK_OPACITY_BOUNDS = {
  min: 15,
  max: 85,
  step: 5,
  defaultPct: 25,
} as const

export const consultationPipPreferencesSchema = z.object({
  version: z.literal(1),
  defaultSnap: consultationPipSnapPresetSchema,
  peekOpacityPct: z.number().int().min(CONSULTATION_PEEK_OPACITY_BOUNDS.min).max(CONSULTATION_PEEK_OPACITY_BOUNDS.max),
}).strict()

export type ConsultationPipPreferences = z.infer<typeof consultationPipPreferencesSchema>

export const DEFAULT_CONSULTATION_PIP_PREFERENCES: ConsultationPipPreferences = {
  version: 1,
  defaultSnap: 'left-bottom',
  peekOpacityPct: CONSULTATION_PEEK_OPACITY_BOUNDS.defaultPct,
}

let cachedPrefs: ConsultationPipPreferences | null = null
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) listener()
}

export function normalizeConsultationPeekOpacityPct(value: number): number {
  if (!Number.isFinite(value)) return CONSULTATION_PEEK_OPACITY_BOUNDS.defaultPct
  return Math.max(
    CONSULTATION_PEEK_OPACITY_BOUNDS.min,
    Math.min(CONSULTATION_PEEK_OPACITY_BOUNDS.max, Math.round(value)),
  )
}

export function readConsultationPipPreferences(bypassCache = false): ConsultationPipPreferences {
  if (!bypassCache && cachedPrefs !== null) return cachedPrefs
  if (typeof window === 'undefined') return DEFAULT_CONSULTATION_PIP_PREFERENCES
  try {
    const raw = window.localStorage.getItem(CONSULTATION_PIP_PREFS_STORAGE_KEY)
    if (raw === null) {
      cachedPrefs = DEFAULT_CONSULTATION_PIP_PREFERENCES
      return cachedPrefs
    }
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      cachedPrefs = DEFAULT_CONSULTATION_PIP_PREFERENCES
      return cachedPrefs
    }
    const candidate = {
      ...DEFAULT_CONSULTATION_PIP_PREFERENCES,
      ...(parsed as Record<string, unknown>),
      version: 1 as const,
    }
    const validated = consultationPipPreferencesSchema.safeParse(candidate)
    cachedPrefs = validated.success ? validated.data : DEFAULT_CONSULTATION_PIP_PREFERENCES
    return cachedPrefs
  } catch {
    cachedPrefs = DEFAULT_CONSULTATION_PIP_PREFERENCES
    return cachedPrefs
  }
}

export function updateConsultationPipPreferences(
  patch: Partial<Omit<ConsultationPipPreferences, 'version'>>,
): ConsultationPipPreferences {
  const current = readConsultationPipPreferences()
  const candidate: ConsultationPipPreferences = {
    version: 1,
    defaultSnap: patch.defaultSnap ?? current.defaultSnap,
    peekOpacityPct: patch.peekOpacityPct === undefined
      ? current.peekOpacityPct
      : normalizeConsultationPeekOpacityPct(patch.peekOpacityPct),
  }
  const validated = consultationPipPreferencesSchema.safeParse(candidate)
  const next = validated.success ? validated.data : current
  cachedPrefs = next
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(CONSULTATION_PIP_PREFS_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // Storage quota or restricted browser storage is non-fatal.
    }
  }
  emitChange()
  return next
}

export function setConsultationDefaultSnap(defaultSnap: ConsultationPipSnapPreset): ConsultationPipPreferences {
  return updateConsultationPipPreferences({ defaultSnap })
}

export function setConsultationPeekOpacityPct(peekOpacityPct: number): ConsultationPipPreferences {
  return updateConsultationPipPreferences({ peekOpacityPct })
}

export function resetConsultationPipPreferences(): ConsultationPipPreferences {
  return updateConsultationPipPreferences(DEFAULT_CONSULTATION_PIP_PREFERENCES)
}

export function invalidateConsultationPipPreferencesCache(): void {
  cachedPrefs = null
  emitChange()
}

export function subscribeConsultationPipPreferences(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useConsultationPipPreferences(): ConsultationPipPreferences {
  return useSyncExternalStore(
    subscribeConsultationPipPreferences,
    () => readConsultationPipPreferences(),
    () => DEFAULT_CONSULTATION_PIP_PREFERENCES,
  )
}
