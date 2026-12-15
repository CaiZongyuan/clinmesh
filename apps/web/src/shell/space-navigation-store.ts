import type { AppSpaceId } from '@clinmesh/ui/appearance'
import { create } from 'zustand'

export interface RecentVisit {
  path: string
  space: AppSpaceId
  labelZh: string
  labelEn: string
  /** False for governance views so they do not overwrite the clinical workbench last URL. */
  recordSpaceLastUrl?: boolean | undefined
}

const SPECIALTY_DOCK_STORAGE_KEY = 'clinmesh.assistant.specialtyDockExpanded.v1'
const RIGHT_TAB_STORAGE_KEY = 'clinmesh.assistant.rightTab.v1'

export type RightSidebarTab = 'suggestions' | 'chat'
export type AssistantPresentationMode = 'tabbed-rail' | 'floating-orb'

function readStoredSpecialtyDockExpanded(): boolean {
  if (typeof window === 'undefined') return true
  try {
    return window.localStorage.getItem(SPECIALTY_DOCK_STORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

function readStoredRightTab(): RightSidebarTab | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(RIGHT_TAB_STORAGE_KEY)
    return raw === 'suggestions' || raw === 'chat' ? raw : null
  } catch {
    return null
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
  /** Explicit clinician preference for right-sidebar active tab (null = smart default). */
  rightSidebarTab: RightSidebarTab | null
  setRightSidebarTab: (tab: RightSidebarTab | null) => void
  /** Container presentation mode (Phase 1: tabbed-rail; Phase 2 reserved: floating-orb). */
  assistantPresentationMode: AssistantPresentationMode
  setAssistantPresentationMode: (mode: AssistantPresentationMode) => void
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
  rightSidebarTab: readStoredRightTab(),
  setRightSidebarTab: tab => {
    try {
      if (typeof window !== 'undefined') {
        if (tab === null) {
          window.localStorage.removeItem(RIGHT_TAB_STORAGE_KEY)
        } else {
          window.localStorage.setItem(RIGHT_TAB_STORAGE_KEY, tab)
        }
      }
    } catch {
      // ignore storage errors
    }
    set({ rightSidebarTab: tab })
  },
  assistantPresentationMode: 'tabbed-rail',
  setAssistantPresentationMode: mode => set({ assistantPresentationMode: mode }),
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
      const { recordSpaceLastUrl = true, ...storedVisit } = visit
      const nextSpaceLastUrls: Partial<Record<AppSpaceId, string>> = recordSpaceLastUrl
        ? {
            ...state.spaceLastUrls,
            [visit.space]: visit.path,
          }
        : state.spaceLastUrls
      const nextLastNonSettings =
        visit.space !== 'settings' ? visit.path : state.lastNonSettingsPath
      const deduped = state.recentVisits.filter(item => item.path !== visit.path)
      const nextRecent = [storedVisit, ...deduped].slice(0, MAX_RECENT)
      return {
        spaceLastUrls: nextSpaceLastUrls,
        lastNonSettingsPath: nextLastNonSettings,
        recentVisits: nextRecent,
      }
    })
  },
}))
