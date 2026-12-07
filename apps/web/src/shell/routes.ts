import type { SessionContext } from '@clinmesh/contracts/his'
import type { AppSpaceId } from '@clinmesh/ui/appearance'
import {
  ActivityIcon,
  BellIcon,
  BlocksIcon,
  BotIcon,
  ChartNoAxesCombinedIcon,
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
  PaletteIcon,
  PillIcon,
  ReceiptTextIcon,
  SearchIcon,
  StethoscopeIcon,
} from 'lucide-react'

export type WorkspaceTheme = 'system' | 'light' | 'dark'

export const workspaceRoutes = [
  { key: 'overview', path: '/', icon: LayoutDashboardIcon },
  { key: 'scenarioData', path: '/scenario-data', icon: DatabaseIcon },
  { key: 'registration', path: '/registration', icon: ClipboardPlusIcon },
  { key: 'triage', path: '/triage', icon: HeartPulseIcon },
  { key: 'consultation', path: '/consultation', icon: StethoscopeIcon },
  { key: 'billing', path: '/billing', icon: ReceiptTextIcon },
  { key: 'pharmacy', path: '/pharmacy', icon: PillIcon },
  { key: 'inpatient', path: '/inpatient', icon: HeartPulseIcon },
] as const

export type WorkspaceSection = (typeof workspaceRoutes)[number]['key']

export const platformSpaceRoutes = [
  { key: 'chatSpace', path: '/chat', icon: MessageSquareIcon },
  { key: 'agentsSpace', path: '/agents', icon: BotIcon },
  { key: 'researchSpace', path: '/research', icon: MicroscopeIcon },
  { key: 'appsSpace', path: '/apps', icon: BlocksIcon },
  { key: 'dataSpace', path: '/data', icon: DatabaseIcon },
] as const

export type PlatformSpaceSection = (typeof platformSpaceRoutes)[number]['key']

export const settingsRoutes = [
  { key: 'settingsGeneral', path: '/settings', icon: PaletteIcon },
  { key: 'settingsShortcuts', path: '/settings/shortcuts', icon: KeyboardIcon },
  { key: 'modelsProvider', path: '/settings/models', icon: CpuIcon },
  { key: 'searchSources', path: '/settings/search-sources', icon: SearchIcon },
  { key: 'remindersAndBriefs', path: '/settings/reminders', icon: BellIcon },
  { key: 'modelUsage', path: '/settings/model-usage', icon: ChartNoAxesCombinedIcon },
  { key: 'modulesAndPacks', path: '/settings/modules', icon: BlocksIcon },
  { key: 'artifactRemotes', path: '/settings/remotes', icon: CloudUploadIcon },
  { key: 'uiComponents', path: '/settings/developer/components', icon: ComponentIcon },
  { key: 'devReflections', path: '/settings/developer/reflections', icon: ActivityIcon },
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
  if (section === 'appsSpace') return 'apps'
  if (section === 'dataSpace') return 'data'
  return 'clinical'
}

export const roleSections: Record<SessionContext['actor']['roleCode'], WorkspaceSection> = {
  administrator: 'scenarioData',
  cashier: 'billing',
  'outpatient-doctor': 'consultation',
  'inpatient-doctor': 'inpatient',
  'ward-nurse': 'inpatient',
  'medical-records': 'inpatient',
  'medical-insurance': 'inpatient',
  pharmacist: 'pharmacy',
  registrar: 'registration',
  'triage-nurse': 'triage',
}
