import {
  medicalSpatialViewerPreferencesSchema,
  type MedicalSpatialViewerPreferences,
} from '@clinmesh/contracts/medical-spatial'
import { useCallback, useSyncExternalStore } from 'react'

const STORAGE_KEY = 'clinmesh.medical-spatial.viewer-preferences.v1'

export const DEFAULT_MEDICAL_SPATIAL_VIEWER_PREFERENCES: MedicalSpatialViewerPreferences =
  medicalSpatialViewerPreferencesSchema.parse({})

const listeners = new Set<() => void>()
let cachedPreferences: MedicalSpatialViewerPreferences = readStoredPreferences()

function readStoredPreferences(): MedicalSpatialViewerPreferences {
  if (typeof window === 'undefined') {
    return DEFAULT_MEDICAL_SPATIAL_VIEWER_PREFERENCES
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_MEDICAL_SPATIAL_VIEWER_PREFERENCES
    const parsed = medicalSpatialViewerPreferencesSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : DEFAULT_MEDICAL_SPATIAL_VIEWER_PREFERENCES
  } catch {
    return DEFAULT_MEDICAL_SPATIAL_VIEWER_PREFERENCES
  }
}

export function getMedicalSpatialViewerPreferences(): MedicalSpatialViewerPreferences {
  return cachedPreferences
}

export function updateMedicalSpatialViewerPreferences(
  patch: Partial<MedicalSpatialViewerPreferences>,
): MedicalSpatialViewerPreferences {
  const parsed = medicalSpatialViewerPreferencesSchema.safeParse({
    ...cachedPreferences,
    ...patch,
  })
  if (!parsed.success) {
    return cachedPreferences
  }
  cachedPreferences = parsed.data
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cachedPreferences))
    } catch {
      // Ignore storage quota or private browsing errors.
    }
  }
  for (const listener of listeners) {
    listener()
  }
  return cachedPreferences
}

export function resetMedicalSpatialViewerPreferences(): MedicalSpatialViewerPreferences {
  return updateMedicalSpatialViewerPreferences(DEFAULT_MEDICAL_SPATIAL_VIEWER_PREFERENCES)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return
    cachedPreferences = readStoredPreferences()
    listener()
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage)
  }
  return () => {
    listeners.delete(listener)
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage)
    }
  }
}

export function useMedicalSpatialViewerPreferences(): {
  readonly preferences: MedicalSpatialViewerPreferences
  readonly updatePreferences: (patch: Partial<MedicalSpatialViewerPreferences>) => void
  readonly resetPreferences: () => void
} {
  const preferences = useSyncExternalStore(
    subscribe,
    getMedicalSpatialViewerPreferences,
    () => DEFAULT_MEDICAL_SPATIAL_VIEWER_PREFERENCES,
  )
  const updatePreferences = useCallback((patch: Partial<MedicalSpatialViewerPreferences>) => {
    updateMedicalSpatialViewerPreferences(patch)
  }, [])
  const resetPreferences = useCallback(() => {
    resetMedicalSpatialViewerPreferences()
  }, [])
  return { preferences, updatePreferences, resetPreferences }
}
