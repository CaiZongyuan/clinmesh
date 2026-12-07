import type {
  PlatformViewContext,
  PlatformViewEntities,
  PlatformViewTab,
  UiOpenSpaceAppsTarget,
  UiOpenSpaceDataTarget,
  UiOpenSpaceResearchTarget,
} from '@clinmesh/contracts/agent-sessions'
import { platformViewContextSchema } from '@clinmesh/contracts/agent-sessions'
import type { AnalyticsEngineKind, ExplorerGeneratedViewSpec } from '@clinmesh/contracts/analytics'
import type { AppSpaceId } from '@clinmesh/ui/appearance'
import { create } from 'zustand'
import { useActiveEncounterStore } from './active-encounter-context.tsx'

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
  readonly datasetKey?: string | undefined
  readonly tab?:
    | 'overview'
    | 'schema'
    | 'explore'
    | 'explorer'
    | 'lineage'
    | 'governance'
    | 'quality-jobs'
    | 'clinical-exports'
    | 'sources'
    | 'virtual-patients'
    | undefined
  readonly inspectorSection?: 'sample' | 'schema' | 'lineage' | 'governance' | undefined
  readonly explorerEngine?: AnalyticsEngineKind | undefined
  readonly explorerViewSpec?: ExplorerGeneratedViewSpec | undefined
}

export interface ResearchTargetHandoff {
  readonly section?: 'intelligence' | 'cohort' | undefined
  readonly tab?: 'today' | 'following' | 'library' | 'evidence-wiki' | 'projects' | undefined
  readonly projectId?: string | undefined
  readonly searchQuery?: string | undefined
  readonly studySeed?: ResearchStudySeed | undefined
}

export interface AppsTargetHandoff {
  readonly mode?: 'gallery' | 'host' | 'studio' | undefined
  readonly appId?: string | undefined
  readonly pageId?: string | undefined
  readonly studioTab?: 'manifest' | 'tsx' | 'builder' | 'health' | 'versions' | undefined
}

export interface AssistantDrawerState {
  /** Persists drawer open state across route/space transitions (WorkspaceShell remounts). */
  readonly open: boolean
  /** Session pinned across space handoffs (prevents encounter-scoped auto-eviction). */
  readonly pinnedSessionId: string | null
  /** Space where the cross-space handoff originated (e.g. 'chat'). */
  readonly pinnedFromSpace: AppSpaceId | null
  /** True while a cross-space UI bridge handoff is actively navigating (prevents Presence flicker). */
  readonly handoffInFlight: boolean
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

const DEFAULT_PLATFORM_VIEW: PlatformViewContext = {
  space: 'clinical',
  path: '/',
  sectionKey: 'overview',
  activeTab: null,
  availableTabs: [],
  experienceMode: 'clinical',
  entities: {},
}

const DEFAULT_ASSISTANT_DRAWER: AssistantDrawerState = {
  open: false,
  pinnedSessionId: null,
  pinnedFromSpace: null,
  handoffInFlight: false,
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
  /** Cross-space handoff: jump straight to a specific dataset/tab/explorer spec inside Data Studio. */
  pendingDataStudioTarget: DataStudioTargetHandoff | null
  /** Cross-space handoff: jump straight to a Research section/tab/project/search. */
  pendingResearchTarget: ResearchTargetHandoff | null
  /** Cross-space handoff: jump straight to an App page or Studio tab inside /apps. */
  pendingAppsTarget: AppsTargetHandoff | null
  /** Live non-sensitive client view snapshot reported by WorkspaceShell + active space. */
  activePlatformView: PlatformViewContext
  /** Per-space cached sub-view reports so child-before-parent mount order never drops tab/entity state. */
  spaceViewsBySpace: Partial<
    Record<
      AppSpaceId,
      {
        readonly activeTab?: string | null | undefined
        readonly availableTabs?: readonly PlatformViewTab[] | undefined
        readonly entities?: Partial<PlatformViewEntities> | undefined
      }
    >
  >
  /** Global cross-route assistant drawer & handoff session pinning state. */
  assistantDrawer: AssistantDrawerState
  recordVisit: (visit: RecentVisit) => void
  setExperienceMode: (mode: ClinicianExperienceMode) => void
  setPendingResearchStudySeed: (seed: ResearchStudySeed | null) => void
  consumePendingResearchStudySeed: () => ResearchStudySeed | null
  setPendingDataStudioTarget: (target: DataStudioTargetHandoff | null) => void
  consumePendingDataStudioTarget: () => DataStudioTargetHandoff | null
  setPendingResearchTarget: (target: ResearchTargetHandoff | null) => void
  consumePendingResearchTarget: () => ResearchTargetHandoff | null
  setPendingAppsTarget: (target: AppsTargetHandoff | null) => void
  consumePendingAppsTarget: () => AppsTargetHandoff | null
  syncShellPlatformView: (input: {
    readonly space: AppSpaceId
    readonly path: string
    readonly sectionKey: string
    readonly experienceMode: ClinicianExperienceMode
    readonly settingsSection?: string | undefined
    readonly settingsAnchor?: string | null | undefined
    readonly clinicalSection?: string | undefined
  }) => void
  reportSpaceView: (
    space: AppSpaceId,
    patch: {
      readonly activeTab?: string | null | undefined
      readonly availableTabs?: readonly PlatformViewTab[] | undefined
      readonly entities?: Partial<PlatformViewEntities> | undefined
    },
  ) => void
  getPlatformViewSnapshot: () => PlatformViewContext
  setAssistantDrawerOpen: (open: boolean) => void
  toggleAssistantDrawer: () => void
  openAssistantWithHandoff: (input: {
    readonly sessionId: string
    readonly fromSpace: AppSpaceId
    readonly handoffInFlight?: boolean | undefined
  }) => void
  releasePinnedSession: () => void
  setHandoffInFlight: (inFlight: boolean) => void
  applyOpenSpaceTargets: (input: {
    readonly dataStudioTarget?: UiOpenSpaceDataTarget | undefined
    readonly researchTarget?: UiOpenSpaceResearchTarget | undefined
    readonly appsTarget?: UiOpenSpaceAppsTarget | undefined
  }) => void
}

const MAX_RECENT = 5

function sanitizePathForContext(rawPath: string): string {
  const clean = rawPath.split('?')[0]?.split('#')[0]?.trim() || '/'
  return /^\/[A-Za-z0-9/._-]*$/.test(clean) ? clean.slice(0, 256) : '/'
}

export const useSpaceNavigationStore = create<SpaceNavigationState>((set, get) => ({
  spaceLastUrls: {},
  lastNonSettingsPath: null,
  recentVisits: [],
  experienceMode: loadPersistedExperienceMode(),
  pendingResearchStudySeed: null,
  pendingDataStudioTarget: null,
  pendingResearchTarget: null,
  pendingAppsTarget: null,
  activePlatformView: {
    ...DEFAULT_PLATFORM_VIEW,
    experienceMode: loadPersistedExperienceMode(),
  },
  spaceViewsBySpace: {},
  assistantDrawer: DEFAULT_ASSISTANT_DRAWER,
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
    set(state => ({
      experienceMode: mode,
      activePlatformView: {
        ...state.activePlatformView,
        experienceMode: mode,
        updatedAt: new Date().toISOString(),
      },
    }))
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
  setPendingResearchTarget: target => set({ pendingResearchTarget: target }),
  consumePendingResearchTarget: () => {
    const current = get().pendingResearchTarget
    if (current !== null) set({ pendingResearchTarget: null })
    return current
  },
  setPendingAppsTarget: target => set({ pendingAppsTarget: target }),
  consumePendingAppsTarget: () => {
    const current = get().pendingAppsTarget
    if (current !== null) set({ pendingAppsTarget: null })
    return current
  },
  syncShellPlatformView: input => {
    const safePath = sanitizePathForContext(input.path)
    set(state => {
      const prev = state.activePlatformView
      const spaceChanged = prev.space !== input.space
      const cached = spaceChanged ? state.spaceViewsBySpace[input.space] : undefined
      const baseEntities: PlatformViewEntities = spaceChanged
        ? { ...cached?.entities }
        : { ...prev.entities }
      const nextEntities: PlatformViewEntities = {
        ...baseEntities,
        ...(input.space === 'settings' && input.settingsSection
          ? {
              settingsSection: input.settingsSection,
              ...(input.settingsAnchor !== undefined ? { settingsAnchor: input.settingsAnchor } : {}),
            }
          : {}),
        ...(input.space === 'clinical' && input.clinicalSection
          ? { clinicalSection: input.clinicalSection }
          : {}),
      }
      const nextActiveTab = spaceChanged ? (cached?.activeTab ?? null) : prev.activeTab
      const nextAvailableTabs = spaceChanged ? [...(cached?.availableTabs ?? [])] : prev.availableTabs
      if (
        !spaceChanged
        && prev.path === safePath
        && prev.sectionKey === input.sectionKey
        && prev.experienceMode === input.experienceMode
        && prev.activeTab === nextActiveTab
        && JSON.stringify(prev.availableTabs) === JSON.stringify(nextAvailableTabs)
        && JSON.stringify(prev.entities) === JSON.stringify(nextEntities)
      ) {
        return state
      }
      return {
        activePlatformView: {
          space: input.space,
          path: safePath,
          sectionKey: input.sectionKey,
          activeTab: nextActiveTab,
          availableTabs: nextAvailableTabs,
          experienceMode: input.experienceMode,
          entities: nextEntities,
          updatedAt: new Date().toISOString(),
        },
      }
    })
  },
  reportSpaceView: (space, patch) => {
    set(state => {
      const prevCached = state.spaceViewsBySpace[space]
      const mergedCached = {
        activeTab: patch.activeTab !== undefined ? patch.activeTab : prevCached?.activeTab,
        availableTabs: patch.availableTabs !== undefined ? [...patch.availableTabs] : prevCached?.availableTabs,
        entities: patch.entities
          ? { ...prevCached?.entities, ...patch.entities }
          : prevCached?.entities,
      }
      const cachedChanged = JSON.stringify(prevCached ?? null) !== JSON.stringify(mergedCached)
      const nextSpaceViews = cachedChanged
        ? { ...state.spaceViewsBySpace, [space]: mergedCached }
        : state.spaceViewsBySpace

      const prev = state.activePlatformView
      if (prev.space !== space) {
        return cachedChanged ? { spaceViewsBySpace: nextSpaceViews } : state
      }
      const nextEntities: PlatformViewEntities = patch.entities
        ? { ...prev.entities, ...patch.entities }
        : prev.entities
      const nextActiveTab = patch.activeTab !== undefined ? patch.activeTab : prev.activeTab
      const nextTabs = patch.availableTabs !== undefined ? [...patch.availableTabs] : prev.availableTabs
      if (
        !cachedChanged
        && nextActiveTab === prev.activeTab
        && JSON.stringify(nextTabs) === JSON.stringify(prev.availableTabs)
        && JSON.stringify(nextEntities) === JSON.stringify(prev.entities)
      ) {
        return state
      }
      return {
        spaceViewsBySpace: nextSpaceViews,
        activePlatformView: {
          ...prev,
          activeTab: nextActiveTab,
          availableTabs: nextTabs,
          entities: nextEntities,
          updatedAt: new Date().toISOString(),
        },
      }
    })
  },
  getPlatformViewSnapshot: () => {
    const state = get()
    const base = state.activePlatformView
    const encounter = useActiveEncounterStore.getState()
    const mergedEntities: PlatformViewEntities = base.space === 'clinical'
      ? {
          ...base.entities,
          ...(encounter.encounterId ? { encounterId: encounter.encounterId } : {}),
          ...(encounter.caseId ? { caseId: encounter.caseId } : {}),
          ...(encounter.patientId ? { patientId: encounter.patientId } : {}),
        }
      : base.entities
    const candidate = {
      ...base,
      entities: mergedEntities,
    }
    const parsed = platformViewContextSchema.safeParse(candidate)
    if (parsed.success) return parsed.data
    return {
      space: base.space,
      path: sanitizePathForContext(base.path),
      sectionKey: base.sectionKey || 'overview',
      experienceMode: state.experienceMode,
      entities: {},
    }
  },
  setAssistantDrawerOpen: open => {
    set(state => ({
      assistantDrawer: {
        ...state.assistantDrawer,
        open,
      },
    }))
  },
  toggleAssistantDrawer: () => {
    set(state => ({
      assistantDrawer: {
        ...state.assistantDrawer,
        open: !state.assistantDrawer.open,
      },
    }))
  },
  openAssistantWithHandoff: input => {
    set({
      assistantDrawer: {
        open: true,
        pinnedSessionId: input.sessionId,
        pinnedFromSpace: input.fromSpace,
        handoffInFlight: input.handoffInFlight ?? false,
      },
    })
  },
  releasePinnedSession: () => {
    set(state => ({
      assistantDrawer: {
        ...state.assistantDrawer,
        pinnedSessionId: null,
        pinnedFromSpace: null,
        handoffInFlight: false,
      },
    }))
  },
  setHandoffInFlight: inFlight => {
    set(state => (
      state.assistantDrawer.handoffInFlight === inFlight
        ? state
        : {
            assistantDrawer: {
              ...state.assistantDrawer,
              handoffInFlight: inFlight,
            },
          }
    ))
  },
  applyOpenSpaceTargets: input => {
    const patch: Partial<SpaceNavigationState> = {}
    if (input.dataStudioTarget) {
      patch.pendingDataStudioTarget = {
        ...(input.dataStudioTarget.datasetKey ? { datasetKey: input.dataStudioTarget.datasetKey } : {}),
        ...(input.dataStudioTarget.tab ? { tab: input.dataStudioTarget.tab } : {}),
        ...(input.dataStudioTarget.inspectorSection ? { inspectorSection: input.dataStudioTarget.inspectorSection } : {}),
        ...(input.dataStudioTarget.explorerEngine ? { explorerEngine: input.dataStudioTarget.explorerEngine } : {}),
        ...(input.dataStudioTarget.explorerViewSpec ? { explorerViewSpec: input.dataStudioTarget.explorerViewSpec } : {}),
      }
    }
    if (input.researchTarget) {
      patch.pendingResearchTarget = {
        ...(input.researchTarget.section ? { section: input.researchTarget.section } : {}),
        ...(input.researchTarget.tab ? { tab: input.researchTarget.tab } : {}),
        ...(input.researchTarget.projectId ? { projectId: input.researchTarget.projectId } : {}),
        ...(input.researchTarget.searchQuery ? { searchQuery: input.researchTarget.searchQuery } : {}),
        ...(input.researchTarget.studySeed ? { studySeed: input.researchTarget.studySeed } : {}),
      }
      if (input.researchTarget.studySeed) {
        patch.pendingResearchStudySeed = input.researchTarget.studySeed
      }
    }
    if (input.appsTarget) {
      patch.pendingAppsTarget = {
        ...(input.appsTarget.mode ? { mode: input.appsTarget.mode } : {}),
        ...(input.appsTarget.appId ? { appId: input.appsTarget.appId } : {}),
        ...(input.appsTarget.pageId ? { pageId: input.appsTarget.pageId } : {}),
        ...(input.appsTarget.studioTab ? { studioTab: input.appsTarget.studioTab } : {}),
      }
    }
    if (Object.keys(patch).length > 0) {
      set(patch)
    }
  },
}))

const VALID_DATA_TABS = new Set([
  'overview',
  'schema',
  'explore',
  'explorer',
  'lineage',
  'governance',
  'quality-jobs',
  'clinical-exports',
  'sources',
  'virtual-patients',
])
const VALID_RESEARCH_TABS = new Set(['today', 'following', 'library', 'evidence-wiki', 'projects'])
const VALID_STUDIO_TABS = new Set(['manifest', 'tsx', 'builder', 'health', 'versions'])
const VALID_ENGINES = new Set<AnalyticsEngineKind>(['chartjs', 'vegalite', 'perspective', 'mosaic'])

/**
 * Parses safe query parameters from internal deep links (e.g. OpenUI NavButton
 * `/data?tab=explorer&dataset=specialty_diabetes_cohort` or `/research?tab=projects&projectId=rproj-1`)
 * into `useSpaceNavigationStore` target handoffs and returns the clean router pathname.
 */
export function applySafeDeepLinkQuery(rawPath: string): string {
  const trimmed = rawPath.trim()
  const qIndex = trimmed.indexOf('?')
  if (qIndex === -1) return trimmed
  const pathname = trimmed.slice(0, qIndex) || '/'
  const search = trimmed.slice(qIndex + 1)
  const params = new URLSearchParams(search)
  const store = useSpaceNavigationStore.getState()

  if (pathname === '/data') {
    const tabRaw = params.get('tab') ?? undefined
    const datasetRaw = params.get('dataset') ?? params.get('datasetKey') ?? undefined
    const engineRaw = params.get('engine') ?? undefined
    const tab = tabRaw && VALID_DATA_TABS.has(tabRaw)
      ? (tabRaw as DataStudioTargetHandoff['tab'])
      : undefined
    const explorerEngine = engineRaw && VALID_ENGINES.has(engineRaw as AnalyticsEngineKind)
      ? (engineRaw as AnalyticsEngineKind)
      : undefined
    if (tab || datasetRaw || explorerEngine) {
      store.setPendingDataStudioTarget({
        ...(datasetRaw ? { datasetKey: datasetRaw.slice(0, 256) } : {}),
        ...(tab ? { tab } : {}),
        ...(explorerEngine ? { explorerEngine } : {}),
      })
    }
    return pathname
  }

  if (pathname === '/research') {
    const tabRaw = params.get('tab') ?? undefined
    const sectionRaw = params.get('section') ?? undefined
    const projectId = params.get('projectId') ?? undefined
    const q = params.get('q') ?? undefined
    const tab = tabRaw && VALID_RESEARCH_TABS.has(tabRaw)
      ? (tabRaw as ResearchTargetHandoff['tab'])
      : undefined
    const section = sectionRaw === 'intelligence' || sectionRaw === 'cohort' ? sectionRaw : undefined
    if (tab || section || projectId || q) {
      store.setPendingResearchTarget({
        ...(section ? { section } : {}),
        ...(tab ? { tab } : {}),
        ...(projectId ? { projectId: projectId.slice(0, 128) } : {}),
        ...(q ? { searchQuery: q.slice(0, 200) } : {}),
      })
    }
    return pathname
  }

  if (pathname.startsWith('/apps/')) {
    const pageId = params.get('page') ?? params.get('pageId') ?? undefined
    const studioTabRaw = params.get('studioTab') ?? params.get('tab') ?? undefined
    const studioTab = studioTabRaw && VALID_STUDIO_TABS.has(studioTabRaw)
      ? (studioTabRaw as AppsTargetHandoff['studioTab'])
      : undefined
    if (pageId || studioTab) {
      store.setPendingAppsTarget({
        ...(pageId ? { pageId: pageId.slice(0, 128) } : {}),
        ...(studioTab ? { studioTab } : {}),
      })
    }
    return pathname
  }

  return pathname
}
