import type { RoleCode, SessionContext } from '@clinmesh/contracts/his'
import {
  contractModuleIdSchema,
  isDemoProfileCapabilityDisabled,
  resolveDemoProfile,
  type ContractModuleId,
  type DemoProfileId,
} from '@clinmesh/contracts/runtime-assembly'
import type { AppSpaceId } from '@clinmesh/ui/appearance'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import type { AppSection, PlatformSpaceSection, SettingsSection } from './routes.ts'
import type { SettingsSearchItem } from './settings-layout.tsx'
import { registerSignOutCleanup } from './sign-out-cleanup.ts'

export const sessionQueryKey = ['session-context'] as const

interface ModuleAvailabilityState {
  disabledModules: readonly ContractModuleId[]
  markDisabled: (moduleId: ContractModuleId) => void
  syncEnabled: (enabledModules: readonly ContractModuleId[]) => void
  reset: () => void
}

export const useModuleAvailabilityStore = create<ModuleAvailabilityState>(set => ({
  disabledModules: [],
  markDisabled: (moduleId) => set(state => (
    state.disabledModules.includes(moduleId)
      ? state
      : { disabledModules: [...state.disabledModules, moduleId] }
  )),
  syncEnabled: (enabledModules) => set(state => {
    if (state.disabledModules.length === 0) return state
    const enabledSet = new Set<ContractModuleId>(enabledModules)
    const remaining = state.disabledModules.filter(id => !enabledSet.has(id))
    return remaining.length === state.disabledModules.length
      ? state
      : { disabledModules: remaining }
  }),
  reset: () => set(state => (state.disabledModules.length === 0 ? state : { disabledModules: [] })),
}))

registerSignOutCleanup(() => {
  useModuleAvailabilityStore.getState().reset()
})

export function resetRuntimeDisabledModules(): void {
  useModuleAvailabilityStore.getState().reset()
}

export function markModuleDisabled(moduleId: ContractModuleId): void {
  useModuleAvailabilityStore.getState().markDisabled(moduleId)
}

export function syncSessionEnabledModules(enabledModules: readonly ContractModuleId[] | undefined): void {
  if (enabledModules !== undefined) {
    useModuleAvailabilityStore.getState().syncEnabled(enabledModules)
  }
}

interface CodedStatusError {
  readonly code?: unknown
  readonly details?: Record<string, unknown> | undefined
  readonly message?: unknown
  readonly status?: unknown
}

/** Recognizes 503 MODULE_DISABLED across ApiClientError, VoiceApiError, and plain error objects. */
export function isModuleDisabledError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as CodedStatusError
  return candidate.status === 503 && candidate.code === 'MODULE_DISABLED'
}

function inferModuleIdFromPath(rawPath: string | undefined): ContractModuleId | undefined {
  if (rawPath === undefined || rawPath.length === 0) return undefined
  const pathname = rawPath.split('?', 1)[0] ?? rawPath
  if (pathname.startsWith('/api/his/v1/longitudinal/')) return 'longitudinal-care'
  if (pathname === '/api/voice' || pathname.startsWith('/api/voice/')) return 'voice'
  if (pathname === '/api/his/v1/clinical-changesets' || pathname.startsWith('/api/his/v1/clinical-changesets/')) return 'clinical-proposal'
  if (pathname === '/fhir/R5' || pathname.startsWith('/fhir/R5/')) return 'fhir-interop'
  if (/^\/api\/his\/v1\/inpatient\/admissions\/[^/]+\/drg(?:\/|$)/.test(pathname)) return 'drg-cn'
  if (pathname === '/api/open-artifact' || pathname.startsWith('/api/open-artifact/')) return 'collaboration-canvas'
  if (pathname === '/api/data/v1/remotes' || pathname.startsWith('/api/data/v1/remotes/')) return 'remote-distribution'
  if (
    pathname === '/api/agents'
    || pathname.startsWith('/api/agents/')
    || pathname === '/api/agent-runtime'
    || pathname.startsWith('/api/agent-runtime/')
    || pathname === '/api/model-usage'
    || pathname.startsWith('/api/model-usage/')
    || pathname === '/api/artifacts'
    || pathname.startsWith('/api/artifacts/')
    || pathname.startsWith('/api/his/v1/evaluation/')
  ) {
    return 'agent-runtime'
  }
  if (pathname === '/api/data/v1/lakehouse' || pathname.startsWith('/api/data/v1/lakehouse/') || pathname === '/api/lakehouse' || pathname.startsWith('/api/lakehouse/')) return 'lakehouse'
  if (pathname === '/api/medical-spatial' || pathname.startsWith('/api/medical-spatial/')) return 'medical-spatial'
  if (pathname === '/api/agent/mirage' || pathname.startsWith('/api/agent/mirage/') || pathname === '/api/mirage' || pathname.startsWith('/api/mirage/')) return 'agent-mirage'
  if (/^\/api\/his\/v1\/inpatient\/admissions\/[^/]+\/(?:material-reservations|material-estimates|payments|financial-adjustments)(?:\/|$)/.test(pathname)) {
    return 'billing'
  }
  if (/^\/api\/sim\/v1\/(?:scenario-runs|scenarios|synthetic-cases|synthetic-patients|case-packs|admin\/synthetic-cases|admin\/imaging-preparations|admin\/imaging-coverage|admin\/pathology-preparations|admin\/pathology-coverage)(?:\/|$)/.test(pathname)) {
    return 'case-simulation'
  }
  if (/^\/api\/sim\/v1\/admin\/(?:imaging-assets|pathology-assets)(?:\/|$)/.test(pathname) || pathname.startsWith('/api/his/v1/imaging-studies/')) {
    return 'diagnostics'
  }
  return undefined
}

export function extractDisabledModuleId(error: unknown, requestPath?: string): ContractModuleId | undefined {
  if (!isModuleDisabledError(error)) return undefined
  const candidate = error as CodedStatusError
  const detailModule = candidate.details?.moduleId
  if (typeof detailModule === 'string') {
    const parsed = contractModuleIdSchema.safeParse(detailModule)
    if (parsed.success) return parsed.data
  }
  if (typeof candidate.message === 'string') {
    const match = /module\s+"([a-z0-9-]+)"\s+is\s+disabled/i.exec(candidate.message)
    if (match?.[1] !== undefined) {
      const parsed = contractModuleIdSchema.safeParse(match[1])
      if (parsed.success) return parsed.data
    }
  }
  return inferModuleIdFromPath(requestPath)
}

export function markModuleDisabledFromError(error: unknown, requestPath?: string): ContractModuleId | undefined {
  const moduleId = extractDisabledModuleId(error, requestPath)
  if (moduleId !== undefined) {
    markModuleDisabled(moduleId)
  }
  return moduleId
}

/**
 * Shared TanStack Query `refetchInterval` callback that immediately stops polling
 * once a query receives `503 MODULE_DISABLED`.
 */
export function pollUnlessModuleDisabled(
  active: boolean,
  intervalMs: number,
): (query: { readonly state: { readonly error: Error | null } }) => number | false {
  return (query) => {
    if (!active || isModuleDisabledError(query.state.error)) return false
    return intervalMs
  }
}

export function isModuleEnabled(
  enabledModules: readonly ContractModuleId[] | undefined,
  moduleId: ContractModuleId,
  runtimeDisabled: readonly ContractModuleId[] = useModuleAvailabilityStore.getState().disabledModules,
): boolean {
  if (runtimeDisabled.includes(moduleId)) return false
  if (enabledModules !== undefined) return enabledModules.includes(moduleId)
  return true
}

export function useActiveEnabledModules(
  session?: Pick<SessionContext, 'enabledModules'> | null,
): readonly ContractModuleId[] | undefined {
  const queryClient = useQueryClient()
  const subscribe = useCallback(
    (onStoreChange: () => void) => queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === sessionQueryKey[0]) {
        onStoreChange()
      }
    }),
    [queryClient],
  )
  const getSnapshot = useCallback(
    () => queryClient.getQueryData<SessionContext>(sessionQueryKey)?.enabledModules,
    [queryClient],
  )
  const cachedEnabledModules = useSyncExternalStore(subscribe, getSnapshot, () => undefined)
  return session?.enabledModules ?? cachedEnabledModules
}

export function useActiveDemoProfile(
  session?: Pick<SessionContext, 'demoProfile'> | null,
): DemoProfileId {
  const queryClient = useQueryClient()
  const subscribe = useCallback(
    (onStoreChange: () => void) => queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === sessionQueryKey[0]) {
        onStoreChange()
      }
    }),
    [queryClient],
  )
  const getSnapshot = useCallback(
    () => queryClient.getQueryData<SessionContext>(sessionQueryKey)?.demoProfile,
    [queryClient],
  )
  const cachedDemoProfile = useSyncExternalStore(subscribe, getSnapshot, () => undefined)
  return resolveDemoProfile(session?.demoProfile ?? cachedDemoProfile)
}

export function useModuleEnabled(
  moduleId: ContractModuleId,
  session?: Pick<SessionContext, 'enabledModules'> | null,
): boolean {
  const enabledModules = useActiveEnabledModules(session)
  const runtimeDisabled = useModuleAvailabilityStore(state => state.disabledModules)
  return isModuleEnabled(enabledModules, moduleId, runtimeDisabled)
}

export function isSpaceEnabled(
  space: AppSpaceId,
  enabledModules: readonly ContractModuleId[] | undefined,
  runtimeDisabled?: readonly ContractModuleId[],
): boolean {
  if (space === 'clinical' || space === 'settings') return true
  if (space === 'chat' || space === 'agents') {
    return isModuleEnabled(enabledModules, 'agent-runtime', runtimeDisabled)
  }
  if (space === 'imaging') {
    return isModuleEnabled(enabledModules, 'medical-spatial', runtimeDisabled)
  }
  return isModuleEnabled(enabledModules, 'lakehouse', runtimeDisabled)
}

export function isPlatformSpaceSectionEnabled(
  section: PlatformSpaceSection,
  enabledModules: readonly ContractModuleId[] | undefined,
  runtimeDisabled?: readonly ContractModuleId[],
): boolean {
  if (section === 'chatSpace') return isSpaceEnabled('chat', enabledModules, runtimeDisabled)
  if (section === 'agentsSpace') return isSpaceEnabled('agents', enabledModules, runtimeDisabled)
  if (section === 'imagingSpace') return isSpaceEnabled('imaging', enabledModules, runtimeDisabled)
  return isSpaceEnabled('research', enabledModules, runtimeDisabled)
}

export function isSettingsSectionEnabled(
  section: SettingsSection,
  enabledModules: readonly ContractModuleId[] | undefined,
  runtimeDisabled?: readonly ContractModuleId[],
): boolean {
  if (section === 'modelsProvider') {
    return isModuleEnabled(enabledModules, 'agent-runtime', runtimeDisabled)
      || isModuleEnabled(enabledModules, 'voice', runtimeDisabled)
  }
  if (
    section === 'modelUsage'
    || section === 'openArtifactStudio'
    || section === 'devReflections'
  ) {
    return isModuleEnabled(enabledModules, 'agent-runtime', runtimeDisabled)
  }
  return true
}

export function isSettingsSearchItemEnabled(
  item: Pick<SettingsSearchItem, 'path'>,
  enabledModules: readonly ContractModuleId[] | undefined,
  runtimeDisabled?: readonly ContractModuleId[],
): boolean {
  if (import.meta.env.DEV && item.path === '/settings/developer/reflections') {
    return isSettingsSectionEnabled('devReflections', enabledModules, runtimeDisabled)
  }
  switch (item.path) {
    case '/settings/models':
      return isSettingsSectionEnabled('modelsProvider', enabledModules, runtimeDisabled)
    case '/settings/model-usage':
      return isSettingsSectionEnabled('modelUsage', enabledModules, runtimeDisabled)
    case '/settings/developer/canvas':
    case '/settings/developer/open-artifact':
      return isSettingsSectionEnabled('openArtifactStudio', enabledModules, runtimeDisabled)
    default:
      return true
  }
}

export function isPathEnabled(
  rawPath: string,
  enabledModules: readonly ContractModuleId[] | undefined,
  runtimeDisabled?: readonly ContractModuleId[],
  demoProfile?: DemoProfileId,
): boolean {
  const path = rawPath.split('?', 1)[0] ?? rawPath
  if (path === '/chat' || path.startsWith('/chat/')) return isSpaceEnabled('chat', enabledModules, runtimeDisabled)
  if (path === '/agents' || path.startsWith('/agents/')) return isSpaceEnabled('agents', enabledModules, runtimeDisabled)
  if (path === '/research' || path.startsWith('/research/')) return isSpaceEnabled('research', enabledModules, runtimeDisabled)
  if (path === '/imaging' || path.startsWith('/imaging/')) return isSpaceEnabled('imaging', enabledModules, runtimeDisabled)
  if (path === '/care-operations' || path.startsWith('/care-operations/')) {
    if (isDemoProfileCapabilityDisabled(demoProfile, 'followup-work-items')) return false
    return isModuleEnabled(enabledModules, 'longitudinal-care', runtimeDisabled)
  }
  if (path === '/inpatient' || path.startsWith('/inpatient/')) {
    if (isDemoProfileCapabilityDisabled(demoProfile, 'inpatient')) return false
    return isModuleEnabled(enabledModules, 'inpatient', runtimeDisabled)
  }
  return isSettingsSearchItemEnabled({ path }, enabledModules, runtimeDisabled)
}

export function isRoleEnabled(
  roleCode: RoleCode,
  enabledModules: readonly ContractModuleId[] | undefined,
  runtimeDisabled?: readonly ContractModuleId[],
  demoProfile?: DemoProfileId,
): boolean {
  switch (roleCode) {
    case 'administrator':
      return true
    case 'registrar':
      return isModuleEnabled(enabledModules, 'outpatient', runtimeDisabled)
        || (
          !isDemoProfileCapabilityDisabled(demoProfile, 'inpatient')
          && isModuleEnabled(enabledModules, 'inpatient', runtimeDisabled)
        )
    case 'outpatient-doctor':
      return isModuleEnabled(enabledModules, 'outpatient', runtimeDisabled)
        || isModuleEnabled(enabledModules, 'longitudinal-care', runtimeDisabled)
    case 'triage-nurse':
      return isModuleEnabled(enabledModules, 'outpatient', runtimeDisabled)
    case 'cashier':
      return isModuleEnabled(enabledModules, 'billing', runtimeDisabled)
    case 'pharmacist':
      return isModuleEnabled(enabledModules, 'pharmacy', runtimeDisabled)
    case 'inpatient-doctor':
    case 'ward-nurse':
    case 'medical-records':
      if (isDemoProfileCapabilityDisabled(demoProfile, 'inpatient')) return false
      return isModuleEnabled(enabledModules, 'inpatient', runtimeDisabled)
    case 'medical-insurance':
      if (isDemoProfileCapabilityDisabled(demoProfile, 'inpatient')) return false
      return isModuleEnabled(enabledModules, 'inpatient', runtimeDisabled)
        && isModuleEnabled(enabledModules, 'drg-cn', runtimeDisabled)
    case 'followup-nurse':
      if (isDemoProfileCapabilityDisabled(demoProfile, 'followup-nurse')) return false
      return isModuleEnabled(enabledModules, 'longitudinal-care', runtimeDisabled)
  }
}

export function isAppSectionEnabled(
  section: AppSection,
  enabledModules: readonly ContractModuleId[] | undefined,
  runtimeDisabled?: readonly ContractModuleId[],
  demoProfile?: DemoProfileId,
): boolean {
  if (section === 'chatSpace' || section === 'agentsSpace' || section === 'researchSpace' || section === 'imagingSpace') {
    return isPlatformSpaceSectionEnabled(section, enabledModules, runtimeDisabled)
  }
  if (
    section === 'settingsGeneral'
    || section === 'settingsShortcuts'
    || section === 'modelsProvider'
    || section === 'modelUsage'
    || section === 'modulesAndPacks'
    || section === 'agentWriteApproval'
    || section === 'staffAccounts'
    || section === 'artifactRemotes'
    || section === 'uiComponents'
    || section === 'devReflections'
    || section === 'openArtifactStudio'
  ) {
    return isSettingsSectionEnabled(section, enabledModules, runtimeDisabled)
  }
  if (section === 'careOperations') {
    if (isDemoProfileCapabilityDisabled(demoProfile, 'followup-work-items')) return false
    return isModuleEnabled(enabledModules, 'longitudinal-care', runtimeDisabled)
  }
  if (section === 'inpatient') {
    if (isDemoProfileCapabilityDisabled(demoProfile, 'inpatient')) return false
    return isModuleEnabled(enabledModules, 'inpatient', runtimeDisabled)
  }
  return true
}
