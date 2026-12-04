import type { AppSpaceId } from '@clinmesh/ui/appearance'
import { create } from 'zustand'

export interface RecentVisit {
  path: string
  space: AppSpaceId
  labelZh: string
  labelEn: string
}

const SPECIALTY_DOCK_STORAGE_KEY = 'clinmesh.assistant.specialtyDockExpanded.v1'

function readStoredSpecialtyDockExpanded(): boolean {
  if (typeof window === 'undefined') return true
  try {
    return window.localStorage.getItem(SPECIALTY_DOCK_STORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

interface SpaceNavigationState {
  /** Last visited URL per top-level space so switching spaces restores context. */
  spaceLastUrls: Partial<Record<AppSpaceId, string>>
  /** Last non-settings URL visited, powering Settings "← Back to app". */
  lastNonSettingsPath: string | null
  /** Recent visited routes for Command Palette quick recall (max 5). */
  recentVisits: readonly RecentVisit[]
  /** Clinician assistant right-sidebar open state, preserved across route/department transitions. */
  assistantOpen: boolean
  setAssistantOpen: (open: boolean) => void
  /** Right-sidebar specialty companion dock collapse state, persisted across reloads. */
  specialtyDockExpanded: boolean
  setSpecialtyDockExpanded: (expanded: boolean) => void
  /** Explicit route target pending an in-flight role switch (prevents role-default redirect race). */
  pendingPostRolePath: string | null
  setPendingPostRolePath: (path: string | null) => void
  recordVisit: (visit: RecentVisit) => void
}

const MAX_RECENT = 5

export const useSpaceNavigationStore = create<SpaceNavigationState>(set => ({
  spaceLastUrls: {},
  lastNonSettingsPath: null,
  recentVisits: [],
  assistantOpen: false,
  setAssistantOpen: open => set({ assistantOpen: open }),
  specialtyDockExpanded: readStoredSpecialtyDockExpanded(),
  setSpecialtyDockExpanded: expanded => {
    try {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(SPECIALTY_DOCK_STORAGE_KEY, String(expanded))
      }
    } catch {
      // ignore storage errors
    }
    set({ specialtyDockExpanded: expanded })
  },
  pendingPostRolePath: null,
  setPendingPostRolePath: path => set({ pendingPostRolePath: path }),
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
}))
