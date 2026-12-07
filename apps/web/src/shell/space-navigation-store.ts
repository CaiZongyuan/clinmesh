import type { AppSpaceId } from '@clinmesh/ui/appearance'
import { create } from 'zustand'

export type ClinicianExperienceMode = 'clinical' | 'advanced'

export interface RecentVisit {
  path: string
  space: AppSpaceId
  labelZh: string
  labelEn: string
}

export interface ResearchStudySeed {
  readonly datasetKey?: string | undefined
  readonly datasetTitle?: string | undefined
  readonly assetId?: string | undefined
  readonly assetVersion?: string | undefined
  readonly articleTitle?: string | undefined
  readonly articleSummary?: string | undefined
  readonly articleDoi?: string | undefined
}

export interface DataStudioTargetHandoff {
  readonly datasetKey: string
  readonly tab?: 'overview' | 'schema' | 'explore' | 'lineage' | 'governance' | undefined
}

const EXPERIENCE_MODE_STORAGE_KEY = 'clinmesh.experience-mode:v1'

function loadPersistedExperienceMode(): ClinicianExperienceMode {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return 'clinical'
    const raw = window.localStorage.getItem(EXPERIENCE_MODE_STORAGE_KEY)
    return raw === 'advanced' ? 'advanced' : 'clinical'
  } catch {
    return 'clinical'
  }
}

function persistExperienceMode(mode: ClinicianExperienceMode): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(EXPERIENCE_MODE_STORAGE_KEY, mode)
    }
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

interface SpaceNavigationState {
  /** Last visited URL per top-level space so switching spaces restores context. */
  spaceLastUrls: Partial<Record<AppSpaceId, string>>
  /** Last non-settings URL visited, powering Settings "← Back to app". */
  lastNonSettingsPath: string | null
  /** Recent visited routes for Command Palette quick recall (max 5). */
  recentVisits: readonly RecentVisit[]
  /** Clinician-facing mode vs. research-advanced mode (code, SQL, engines, hashes). */
  experienceMode: ClinicianExperienceMode
  /** Cross-space handoff: launch a Research study prefilled from a dataset or article. */
  pendingResearchStudySeed: ResearchStudySeed | null
  /** Cross-space handoff: jump straight to a specific dataset/tab inside Data Studio. */
  pendingDataStudioTarget: DataStudioTargetHandoff | null
  recordVisit: (visit: RecentVisit) => void
  setExperienceMode: (mode: ClinicianExperienceMode) => void
  setPendingResearchStudySeed: (seed: ResearchStudySeed | null) => void
  consumePendingResearchStudySeed: () => ResearchStudySeed | null
  setPendingDataStudioTarget: (target: DataStudioTargetHandoff | null) => void
  consumePendingDataStudioTarget: () => DataStudioTargetHandoff | null
}

const MAX_RECENT = 5

export const useSpaceNavigationStore = create<SpaceNavigationState>((set, get) => ({
  spaceLastUrls: {},
  lastNonSettingsPath: null,
  recentVisits: [],
  experienceMode: loadPersistedExperienceMode(),
  pendingResearchStudySeed: null,
  pendingDataStudioTarget: null,
  recordVisit: visit => {
    set(state => {
      const nextSpaceLastUrls: Partial<Record<AppSpaceId, string>> = {
        ...state.spaceLastUrls,
        [visit.space]: visit.path,
      }
      const nextLastNonSettings =
        visit.space !== 'settings' ? visit.path : state.lastNonSettingsPath
      const deduped = state.recentVisits.filter(item => item.path !== visit.path)
      const nextRecent = [visit, ...deduped].slice(0, MAX_RECENT)
      return {
        spaceLastUrls: nextSpaceLastUrls,
        lastNonSettingsPath: nextLastNonSettings,
        recentVisits: nextRecent,
      }
    })
  },
  setExperienceMode: mode => {
    persistExperienceMode(mode)
    set({ experienceMode: mode })
  },
  setPendingResearchStudySeed: seed => set({ pendingResearchStudySeed: seed }),
  consumePendingResearchStudySeed: () => {
    const current = get().pendingResearchStudySeed
    if (current !== null) set({ pendingResearchStudySeed: null })
    return current
  },
  setPendingDataStudioTarget: target => set({ pendingDataStudioTarget: target }),
  consumePendingDataStudioTarget: () => {
    const current = get().pendingDataStudioTarget
    if (current !== null) set({ pendingDataStudioTarget: null })
    return current
  },
}))
