import type { SessionContext } from '@clinmesh/contracts/his'
import {
  isDemoProfileCapabilityDisabled,
  type ContractModuleId,
  type DemoProfileId,
} from '@clinmesh/contracts/runtime-assembly'
import type { AppSpaceId } from '@clinmesh/ui/appearance'
import {
  ActivityIcon,
  BlocksIcon,
  BotIcon,
  ChartNoAxesCombinedIcon,
  ClipboardCheckIcon,
  ClipboardPlusIcon,
  CloudUploadIcon,
  ComponentIcon,
  CpuIcon,
  DatabaseIcon,
  HeartPulseIcon,
  KeyboardIcon,
  LayersIcon,
  LayoutDashboardIcon,
  MessageSquareIcon,
  MicroscopeIcon,
  ScanLineIcon,
  PaletteIcon,
  PillIcon,
  ReceiptTextIcon,
  ShieldCheckIcon,
  StethoscopeIcon,
  UsersIcon,
} from 'lucide-react'

export type WorkspaceTheme = 'system' | 'light' | 'dark'

export const workspaceRoutes = [
  { key: 'overview', path: '/', icon: LayoutDashboardIcon },
  { key: 'scenarioData', path: '/scenario-data', icon: DatabaseIcon },
  { key: 'registration', path: '/registration', icon: ClipboardPlusIcon },
  { key: 'triage', path: '/triage', icon: HeartPulseIcon },
  { key: 'consultation', path: '/consultation', icon: StethoscopeIcon },
  { key: 'careOperations', path: '/care-operations', icon: ClipboardCheckIcon },
  { key: 'billing', path: '/billing', icon: ReceiptTextIcon },
  { key: 'pharmacy', path: '/pharmacy', icon: PillIcon },
  { key: 'inpatient', path: '/inpatient', icon: HeartPulseIcon },
] as const

export type WorkspaceSection = (typeof workspaceRoutes)[number]['key']

export const platformSpaceRoutes = [
  { key: 'chatSpace', path: '/chat', icon: MessageSquareIcon },
  { key: 'agentsSpace', path: '/agents', icon: BotIcon },
  { key: 'researchSpace', path: '/research', icon: MicroscopeIcon },
  { key: 'imagingSpace', path: '/imaging', icon: ScanLineIcon },
] as const

export type PlatformSpaceSection = (typeof platformSpaceRoutes)[number]['key']

export const settingsRoutes = [
  { key: 'settingsGeneral', path: '/settings', icon: PaletteIcon },
  { key: 'settingsShortcuts', path: '/settings/shortcuts', icon: KeyboardIcon },
  { key: 'modelsProvider', path: '/settings/models', icon: CpuIcon },
  { key: 'modelUsage', path: '/settings/model-usage', icon: ChartNoAxesCombinedIcon },
  { key: 'modulesAndPacks', path: '/settings/modules', icon: BlocksIcon },
  { key: 'agentWriteApproval', path: '/settings/agent-write-approval', icon: ShieldCheckIcon },
  { key: 'staffAccounts', path: '/settings/staff', icon: UsersIcon },
  { key: 'artifactRemotes', path: '/settings/remotes', icon: CloudUploadIcon },
  ...(import.meta.env.DEV
    ? ([
        { key: 'uiComponents', path: '/settings/developer/components', icon: ComponentIcon },
        { key: 'devReflections', path: '/settings/developer/reflections', icon: ActivityIcon },
      ] as const)
    : ([] as const)),
  { key: 'openArtifactStudio', path: '/settings/developer/canvas', icon: LayersIcon },
] as const

export type SettingsSection = (typeof settingsRoutes)[number]['key']
export type AppSection = WorkspaceSection | PlatformSpaceSection | SettingsSection

export function isSettingsSection(section: AppSection): section is SettingsSection {
  return settingsRoutes.some(route => route.key === section)
}

export function isPlatformSpaceSection(section: AppSection): section is PlatformSpaceSection {
  return platformSpaceRoutes.some(route => route.key === section)
}

export function sectionToAppSpace(section: AppSection): AppSpaceId {
  if (isSettingsSection(section)) return 'settings'
  if (section === 'chatSpace') return 'chat'
  if (section === 'agentsSpace') return 'agents'
  if (section === 'researchSpace') return 'research'
  if (section === 'imagingSpace') return 'imaging'
  return 'clinical'
}

export interface RoleWorkspaceAccess {
  readonly defaultSection: WorkspaceSection
  readonly allowedSections: readonly WorkspaceSection[]
}

export const roleWorkspaceAccess: Record<SessionContext['actor']['roleCode'], RoleWorkspaceAccess> = {
  administrator: { defaultSection: 'scenarioData', allowedSections: ['scenarioData'] },
  cashier: { defaultSection: 'billing', allowedSections: ['billing'] },
  'outpatient-doctor': { defaultSection: 'consultation', allowedSections: ['consultation', 'careOperations'] },
  'inpatient-doctor': { defaultSection: 'inpatient', allowedSections: ['inpatient'] },
  'ward-nurse': { defaultSection: 'inpatient', allowedSections: ['inpatient'] },
  'medical-records': { defaultSection: 'inpatient', allowedSections: ['inpatient'] },
  'medical-insurance': { defaultSection: 'inpatient', allowedSections: ['inpatient'] },
  pharmacist: { defaultSection: 'pharmacy', allowedSections: ['pharmacy'] },
  registrar: { defaultSection: 'registration', allowedSections: ['registration'] },
  'triage-nurse': { defaultSection: 'triage', allowedSections: ['triage'] },
  'followup-nurse': { defaultSection: 'careOperations', allowedSections: ['careOperations'] },
}

export const roleSections: Record<SessionContext['actor']['roleCode'], WorkspaceSection> = {
  administrator: roleWorkspaceAccess.administrator.defaultSection,
  cashier: roleWorkspaceAccess.cashier.defaultSection,
  'outpatient-doctor': roleWorkspaceAccess['outpatient-doctor'].defaultSection,
  'inpatient-doctor': roleWorkspaceAccess['inpatient-doctor'].defaultSection,
  'ward-nurse': roleWorkspaceAccess['ward-nurse'].defaultSection,
  'medical-records': roleWorkspaceAccess['medical-records'].defaultSection,
  'medical-insurance': roleWorkspaceAccess['medical-insurance'].defaultSection,
  pharmacist: roleWorkspaceAccess.pharmacist.defaultSection,
  registrar: roleWorkspaceAccess.registrar.defaultSection,
  'triage-nurse': roleWorkspaceAccess['triage-nurse'].defaultSection,
  'followup-nurse': roleWorkspaceAccess['followup-nurse'].defaultSection,
}

export function isWorkspaceSectionAllowedForRole(
  roleCode: SessionContext['actor']['roleCode'],
  section: WorkspaceSection,
  enabledModules?: readonly ContractModuleId[],
  runtimeDisabled: readonly ContractModuleId[] = [],
  demoProfile?: DemoProfileId,
): boolean {
  if (!roleWorkspaceAccess[roleCode].allowedSections.includes(section)) return false
  if (section === 'careOperations') {
    if (isDemoProfileCapabilityDisabled(demoProfile, 'followup-work-items')) return false
    if (runtimeDisabled.includes('longitudinal-care')) return false
    if (enabledModules !== undefined && !enabledModules.includes('longitudinal-care')) return false
  }
  if (section === 'inpatient') {
    if (isDemoProfileCapabilityDisabled(demoProfile, 'inpatient')) return false
    if (runtimeDisabled.includes('inpatient')) return false
    if (enabledModules !== undefined && !enabledModules.includes('inpatient')) return false
  }
  return true
}

export function getAllowedWorkspaceRoutesForRole(
  roleCode: SessionContext['actor']['roleCode'],
  enabledModules?: readonly ContractModuleId[],
  runtimeDisabled: readonly ContractModuleId[] = [],
  demoProfile?: DemoProfileId,
): ReadonlyArray<(typeof workspaceRoutes)[number]> {
  return roleWorkspaceAccess[roleCode].allowedSections
    .filter(section => isWorkspaceSectionAllowedForRole(roleCode, section, enabledModules, runtimeDisabled, demoProfile))
    .map(section => workspaceRoutes.find(route => route.key === section))
    .filter((route): route is (typeof workspaceRoutes)[number] => route !== undefined)
}

export function resolveRoleHomePath(
  roleCode: SessionContext['actor']['roleCode'],
  worldMode?: SessionContext['worldMode'],
): string {
  if (worldMode === 'live' && roleCode === 'administrator') {
    return '/settings/staff'
  }
  const roleSection = roleSections[roleCode]
  return workspaceRoutes.find(route => route.key === roleSection)?.path ?? '/'
}
