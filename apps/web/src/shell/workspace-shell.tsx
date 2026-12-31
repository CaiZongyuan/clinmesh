import { SparklesIcon as ClinicalSparkles, MicIcon } from 'lucide-react'
import { AdviceSlot, AssistantRailContext, SpecialtyDockSlot, type AssistantRailControls } from './advice-slot.tsx'
import { useMicrophoneStatusStore, voiceDestinationLabel } from '../features/voice/index.ts'
import type { AppSpaceId } from '@clinmesh/ui/appearance'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { useQueryClient } from '@tanstack/react-query'
import type { RoleCode, ScenarioState } from '@clinmesh/contracts/his'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@clinmesh/ui/components/dropdown-menu'
import { Field, FieldGroup, FieldLabel, FieldSet } from '@clinmesh/ui/components/field'
import { HighlightText } from '@clinmesh/ui/components/highlight-text'
import { Input } from '@clinmesh/ui/components/input'
import { Kbd } from '@clinmesh/ui/components/kbd'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@clinmesh/ui/components/sidebar'
import { ThemeSwatch } from '@clinmesh/ui/components/theme-swatch'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@clinmesh/ui/components/tooltip'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Link, useLocation, useNavigate } from '@tanstack/react-router'
import {
  ArrowLeftIcon,
  BotIcon,
  BoxIcon,
  ChevronDownIcon,
  FlaskConicalIcon,
  LayoutDashboardIcon,
  LoaderCircleIcon,
  LogOutIcon,
  Maximize2Icon,
  MaximizeIcon,
  MenuIcon,
  MessageSquareIcon,
  MicroscopeIcon,
  Minimize2Icon,
  MinimizeIcon,
  MonitorIcon,
  MoonIcon,
  PaletteIcon,
  PanelLeftOpenIcon,
  PanelRightCloseIcon,
  SearchIcon,
  SettingsIcon,
  StethoscopeIcon,
  SunIcon,
  UserRoundIcon,
  XIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import clinmeshMarkUrl from '../assets/clinmesh-mark.webp'
import clinmeshWordmarkUrl from '../assets/clinmesh-wordmark.webp'
import { AppRail } from './app-rail.tsx'
import { useAppearance } from './appearance-context.tsx'
import { deferAmbientQuotes, loadClinicianAssistantSidebar } from '../features/assistant/index.ts'
import { lazyWorkspace } from './lazy-workspace.tsx'
import { GlobalCommandPalette } from './command-palette.tsx'
import { InboundSyncStatusBanner } from './inbound-sync-banner.tsx'
import { useLlmSettings } from './llm-settings-storage.ts'
import {
  isRoleEnabled,
  isSettingsSearchItemEnabled,
  isSettingsSectionEnabled,
  isSpaceEnabled,
  useModuleAvailabilityStore,
  useModuleEnabled,
} from './module-availability.ts'
import { useIsPluginEnabled, usePluginRegistry } from './plugin-registry.tsx'
import { ResponsiveSidebarProvider } from './responsive-sidebar.tsx'
import { SectionErrorBoundary } from './runtime-error-boundary.tsx'
import { SETTINGS_SEARCH_INDEX } from './settings-layout.tsx'
import { clampRightRailWidth, DEFAULT_RIGHT_RAIL_WIDTH, useRightRailWidth } from './use-right-rail-width.ts'
import { useSpaceNavigationStore } from './space-navigation-store.ts'
import { useWebRuntime } from './web-runtime.tsx'
import {
  WorkspaceHeaderActionsSlot,
  WorkspaceHeaderFlowSlot,
  WorkspaceHeaderLeadSlot,
  WorkspaceHeaderPatientSlot,
  WorkspaceHeaderProvider,
} from './workspace-card-layout.tsx'
import { getWorkspaceMessages, ROLE_MESSAGE_KEYS, type WorkspaceLocale, type WorkspaceMessageKey } from './workspace-i18n.ts'
import { useWorkspaceMode, workspaceModeScope } from './workspace-mode.tsx'
import {
  getAllowedWorkspaceRoutesForRole,
  isPlatformSpaceSection,
  isSettingsSection,
  isWorkspaceSectionAllowedForRole,
  platformSpaceRoutes,
  resolveRoleHomePath,
  roleSections,
  roleWorkspaceAccess,
  sectionToAppSpace,
  settingsRoutes,
  workspaceRoutes,
  type AppSection,
  type PlatformSpaceSection,
  type RoleWorkspaceAccess,
  type SettingsSection,
  type WorkspaceSection,
  type WorkspaceTheme,
} from './routes.ts'
import { WorkspaceSelect } from './workspace-select.tsx'

export {
  getAllowedWorkspaceRoutesForRole,
  isPlatformSpaceSection,
  isSettingsSection,
  isWorkspaceSectionAllowedForRole,
  platformSpaceRoutes,
  resolveRoleHomePath,
  roleSections,
  roleWorkspaceAccess,
  sectionToAppSpace,
  settingsRoutes,
  workspaceRoutes,
  type AppSection,
  type PlatformSpaceSection,
  type RoleWorkspaceAccess,
  type SettingsSection,
  type WorkspaceSection,
  type WorkspaceTheme,
}

const DEVELOPER_SETTINGS_KEYS = new Set<string>(
  import.meta.env.DEV
    ? ['uiComponents', 'devReflections', 'openArtifactStudio']
    : ['openArtifactStudio'],
)

function resolveSectionLabel(
  section: AppSection,
  locale: WorkspaceLocale,
  messages: ReturnType<typeof getWorkspaceMessages>,
): string {
  if (import.meta.env.DEV) {
    if (section === 'uiComponents') return locale === 'zh-CN' ? 'UI 组件' : 'UI components'
    if (section === 'devReflections') return locale === 'zh-CN' ? '工具调用反思' : 'Tool reflections'
  }
  if (section === 'uiComponents' || section === 'devReflections') return ''
  return messages[section]
}

interface WorkspaceShellProps {
  activeSection: AppSection
  children: ReactNode
  session: SessionContext
  locale: WorkspaceLocale
  onLocaleChange: (locale: WorkspaceLocale) => void
  onRoleChange: (practitionerRoleId: string) => void
  onSignOut: () => void
  onThemeChange: (theme: WorkspaceTheme) => void
  onJumpToSettingsAnchor?: (path: string, anchor?: string) => void
  roleChangePending: boolean
  identityChangeBlocked?: boolean
  signOutPending: boolean
  theme: WorkspaceTheme
}

type PreferenceControlProps = Pick<
  WorkspaceShellProps,
  'locale' | 'onLocaleChange' | 'onThemeChange' | 'theme'
> & {
  messages: ReturnType<typeof getWorkspaceMessages>
  showLabel?: boolean
  showLocale?: boolean
}

const themeOptions = [
  { value: 'system', label: 'themeSystem', icon: MonitorIcon },
  { value: 'light', label: 'themeLight', icon: SunIcon },
  { value: 'dark', label: 'themeDark', icon: MoonIcon },
] satisfies Array<{
  value: WorkspaceTheme
  label: WorkspaceMessageKey
  icon: typeof MonitorIcon
}>

const localeOptions = [
  { value: 'zh-CN', label: 'chinese' },
  { value: 'en-US', label: 'english' },
] satisfies Array<{
  value: WorkspaceLocale
  label: WorkspaceMessageKey
}>

const roleMessageKeys = ROLE_MESSAGE_KEYS

const roleGroups: Record<SessionContext['actor']['roleCode'], 'outpatient' | 'inpatient' | 'system'> = {
  administrator: 'system',
  cashier: 'outpatient',
  'outpatient-doctor': 'outpatient',
  'inpatient-doctor': 'inpatient',
  'ward-nurse': 'inpatient',
  'medical-records': 'inpatient',
  'medical-insurance': 'inpatient',
  pharmacist: 'outpatient',
  registrar: 'outpatient',
  'triage-nurse': 'outpatient',
  'followup-nurse': 'outpatient',
}

const roleGroupSections = [
  { key: 'outpatient', messageKey: 'roleGroupOutpatient' },
  { key: 'inpatient', messageKey: 'roleGroupInpatient' },
  { key: 'system', messageKey: 'roleGroupSystem' },
] as const satisfies ReadonlyArray<{ key: 'outpatient' | 'inpatient' | 'system'; messageKey: WorkspaceMessageKey }>

function actingPractitionerLabel(
  role: SessionContext['availableRoles'][number],
  messages: ReturnType<typeof getWorkspaceMessages>,
): string {
  const roleLabel = messages[roleMessageKeys[role.code]]
  const practitionerName = role.practitionerName
  return practitionerName === roleLabel ? roleLabel : `${roleLabel} · ${practitionerName}`
}

function firstValue<Value extends string>(values: Value[]): Value | undefined {
  return values[0]
}

function Brand({
  appName,
  logoAlt,
  productTagline,
}: {
  appName: string
  logoAlt: string
  productTagline: string
}): React.JSX.Element {
  const { isMobile, state } = useSidebar()

  if (!isMobile && state === 'collapsed') {
    return (
      <div className="flex h-10 w-full items-center justify-center">
        <img alt={logoAlt} className="size-8 shrink-0" src={clinmeshMarkUrl} />
      </div>
    )
  }

  return (
    <div className="flex min-w-0 items-center gap-3 px-1 py-1">
      <div className="flex w-16 shrink-0 flex-col items-center justify-center bg-white py-1">
        <img alt={logoAlt} className="size-9 shrink-0" src={clinmeshMarkUrl} />
        <img alt="Clinmesh" className="mt-0.5 h-auto w-14 shrink-0" src={clinmeshWordmarkUrl} />
      </div>
      <div className="min-w-0 whitespace-nowrap">
        <div className="text-sm font-semibold">{appName}</div>
        <div className="mt-1 text-[length:var(--text-2xs)] leading-none text-muted-foreground">{productTagline}</div>
      </div>
    </div>
  )
}

export function AppearanceControls({
  locale,
  messages,
  onLocaleChange,
  onThemeChange,
  showLabel = true,
  showLocale = true,
  theme,
}: PreferenceControlProps): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2 group-data-[collapsible=icon]:hidden">
      {showLabel ? (
        <div className="text-xs font-medium text-muted-foreground">{messages.appearanceLabel}</div>
      ) : null}
      <div className="flex items-center justify-between gap-2">
        {showLocale ? (
          <ToggleGroup
            aria-label={messages.languageLabel}
            onValueChange={values => {
              const value = firstValue(values as WorkspaceLocale[])
              if (value !== undefined) onLocaleChange(value)
            }}
            size="sm"
            spacing={0}
            value={[locale]}
            variant="outline"
          >
            {localeOptions.map(option => (
              <ToggleGroupItem key={option.value} value={option.value}>
                {messages[option.label]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        ) : null}
        <ToggleGroup
          aria-label={messages.themeLabel}
          onValueChange={values => {
            const value = firstValue(values as WorkspaceTheme[])
            if (value !== undefined) onThemeChange(value)
          }}
          size="sm"
          spacing={0}
          value={[theme]}
          variant="outline"
        >
          {themeOptions.map(option => (
            <ToggleGroupItem
              aria-label={messages[option.label]}
              key={option.value}
              title={messages[option.label]}
              value={option.value}
            >
              <option.icon aria-hidden="true" />
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
    </div>
  )
}

function UserMenu({
  expanded = false,
  placement = 'rail',
  open,
  onOpenChange,
  settingsMode,
  locale,
  messages,
  onRoleChange,
  onSelectSpace,
  onSignOut,
  onThemeChange,
  roleChangePending,
  identityChangeBlocked = false,
  signOutPending,
  theme,
  session,
}: Pick<PreferenceControlProps, 'messages' | 'onThemeChange' | 'theme'> & {
  expanded?: boolean | undefined
  placement?: 'rail' | 'header' | undefined
  open: boolean
  onOpenChange: (open: boolean) => void
  settingsMode: boolean
  locale: WorkspaceLocale
  onRoleChange: (practitionerRoleId: string) => void
  onSelectSpace: (space: AppSpaceId) => void
  onSignOut: () => void
  roleChangePending: boolean
  identityChangeBlocked?: boolean
  session: SessionContext
  signOutPending: boolean
}): React.JSX.Element {
  const { allThemes, activeTheme, resolvedColorMode, setTheme } = useAppearance()
  const queryClient = useQueryClient()
  const zh = locale === 'zh-CN'
  const lakehouseEnabled = useIsPluginEnabled('lakehouse')
  const medicalSpatialEnabled = useIsPluginEnabled('medical-spatial')
  const runtimeDisabled = useModuleAvailabilityStore(state => state.disabledModules)
  const chatEnabled = isSpaceEnabled('chat', session.enabledModules, runtimeDisabled)
  const agentsEnabled = isSpaceEnabled('agents', session.enabledModules, runtimeDisabled)
  const researchEnabled = lakehouseEnabled && isSpaceEnabled('research', session.enabledModules, runtimeDisabled)
  const imagingEnabled = medicalSpatialEnabled && isSpaceEnabled('imaging', session.enabledModules, runtimeDisabled)
  const cachedScenarios = queryClient.getQueriesData<ScenarioState>({ queryKey: ['scenario-current'] })
  const activeHandoffs = cachedScenarios.find(([, data]) => data?.epoch === session.actor.epoch)?.[1]?.handoffs ?? []
  const roleTodoCount = (code: RoleCode): number => {
    const stageMap: Partial<Record<RoleCode, ReadonlyArray<string>>> = {
      registrar: ['registration'],
      'triage-nurse': ['triage'],
      'outpatient-doctor': ['doctor', 'diagnostics'],
      cashier: ['payment', 'unknown', 'declined'],
      administrator: ['blocked'],
    }
    const stages = stageMap[code]
    if (!stages) return 0
    return activeHandoffs
      .filter(entry => stages.includes(entry.stage))
      .reduce((sum, entry) => sum + entry.count, 0)
  }
  const activeRole = session.availableRoles.find(role => role.id === session.actor.practitionerRoleId)
  const people = new Map<string, SessionContext['availableRoles'][number]>()
  for (const role of session.availableRoles) {
    if (
      role.id !== session.actor.practitionerRoleId
      && !isRoleEnabled(role.code, session.enabledModules, runtimeDisabled, session.demoProfile)
    ) {
      continue
    }
    const key = `${role.practitionerId}/${role.code}`
    if (!people.has(key) || role.id === session.actor.practitionerRoleId) people.set(key, role)
  }
  const activeRoleLabel = activeRole === undefined
    ? messages[roleMessageKeys[session.actor.roleCode]]
    : actingPractitionerLabel(activeRole, messages)

  return (
    <DropdownMenu onOpenChange={onOpenChange} open={open}>
      <DropdownMenuTrigger
        aria-label={messages.userMenu}
        render={(
          <Button
            className={placement === 'rail'
              ? (expanded
                  ? 'h-9 w-full min-w-0 justify-start gap-2.5 rounded-lg px-2.5 text-left text-muted-foreground transition-colors hover:bg-card/60 hover:text-foreground aria-expanded:bg-card aria-expanded:text-foreground aria-expanded:ring-1 aria-expanded:ring-border'
                  : 'size-10 shrink-0 rounded-lg p-0 text-muted-foreground transition-colors hover:bg-card/60 hover:text-foreground aria-expanded:bg-card aria-expanded:text-foreground aria-expanded:ring-1 aria-expanded:ring-border')
              : 'max-w-40 min-w-0 justify-start gap-1.5 px-2 sm:max-w-56'}
            data-cm={placement === 'rail' ? 'rail-user-menu' : 'header-user-menu'}
            size={placement === 'rail' ? (expanded ? 'sm' : 'icon') : 'sm'}
            title={activeRoleLabel}
            variant="ghost"
          />
        )}
      >
        <UserRoundIcon
          aria-hidden="true"
          className={placement === 'rail' ? (expanded ? 'size-4 shrink-0' : 'size-[18px] shrink-0') : 'size-4 shrink-0'}
        />
        {placement === 'rail' ? (
          expanded ? (
            <>
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{activeRoleLabel}</span>
              <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            </>
          ) : (
            <span className="sr-only">{activeRoleLabel}</span>
          )
        ) : (
          <>
            <span className="hidden truncate text-xs font-medium @min-[480px]/workspace-header:inline">{activeRoleLabel}</span>
            <ChevronDownIcon aria-hidden="true" data-icon="inline-end" />
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="max-h-[min(84dvh,44rem)] w-[min(calc(100vw-1.5rem),37rem)] overflow-y-auto rounded-lg border border-border bg-popover p-0"
        collisionPadding={12}
        data-role-card-switcher=""
        side={placement === 'rail' ? 'right' : 'bottom'}
        sideOffset={placement === 'rail' ? 10 : 6}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="flex flex-wrap items-center justify-between gap-2 bg-muted/45 px-3 py-2.5">
            <span className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden="true"
                className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-xs font-semibold text-foreground"
              >
                {session.user.name.slice(0, 1) || 'U'}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold leading-tight text-foreground">{session.user.name}</span>
                <span className="mt-0.5 block truncate text-xs font-normal leading-tight text-muted-foreground">{session.user.email}</span>
              </span>
            </span>
            <Badge className="bg-card/85 text-[11px] font-normal text-muted-foreground" variant="outline">
              {zh ? '切换工作台 · 保留原单与草稿' : 'Switch workbench · drafts preserved'}
            </Badge>
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator className="mx-0 my-0" />
        <div className="bg-muted/20 px-2.5 py-2">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="px-1 pt-0 pb-1 text-[11px] font-semibold text-muted-foreground">
              {messages.practitionerRole}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          <div className="space-y-2">
            {roleGroupSections.map(section => {
              const members = [...people.values()].filter(role => roleGroups[role.code] === section.key)
              if (members.length === 0) return null
              return (
                <DropdownMenuGroup aria-label={messages[section.messageKey]} key={section.key}>
                  <DropdownMenuLabel className="px-1 pt-0.5 pb-1 text-[11px] font-medium text-muted-foreground">
                    {messages[section.messageKey]}
                  </DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 md:grid-cols-3"
                    onValueChange={onRoleChange}
                    value={session.actor.practitionerRoleId}
                  >
                    {members.map(role => {
                      const isCurrent = role.id === session.actor.practitionerRoleId
                      const todoCount = roleTodoCount(role.code)
                      const label = actingPractitionerLabel(role, messages)
                      const monogram = role.practitionerName.slice(0, 1) || label.slice(0, 1)
                      return (
                        <DropdownMenuRadioItem
                          aria-label={label}
                          className="min-h-14 items-start rounded-lg border border-border bg-card px-2.5 py-2 pr-7 transition-colors hover:border-info/50 hover:bg-accent/40 focus:bg-accent/40 data-highlighted:border-info/50 data-highlighted:bg-accent/40 aria-checked:border-info aria-checked:bg-info/10"
                          disabled={roleChangePending || identityChangeBlocked}
                          title={identityChangeBlocked ? (zh ? '原操作恢复完成后可切换岗位' : 'Finish recovering the original action before switching roles') : undefined}
                          key={role.id}
                          value={role.id}
                        >
                          <span className="flex w-full min-w-0 items-start gap-2">
                            <span
                              aria-hidden="true"
                              className={cn(
                                'mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold',
                                isCurrent ? 'bg-info text-info-foreground!' : 'bg-muted text-foreground',
                              )}
                            >
                              {monogram}
                            </span>
                            <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                              <span className="line-clamp-1 text-[13px] font-medium leading-snug text-foreground">{label}</span>
                              <span className="line-clamp-1 text-[11px] leading-snug text-muted-foreground">
                                {role.locationName ?? role.locationId}
                              </span>
                              {isCurrent || todoCount > 0 ? (
                                <span className="mt-0.5 flex flex-wrap items-center gap-1">
                                  {isCurrent ? (
                                    <Badge variant="info" className="px-1.5 py-0 text-[10px] leading-4">{zh ? '当前岗位' : 'Current role'}</Badge>
                                  ) : null}
                                  {todoCount > 0 ? (
                                    <Badge variant="warning" className="px-1.5 py-0 text-[10px] leading-4 tabular-nums">
                                      {zh ? `待办理 · ${todoCount}` : `Pending · ${todoCount}`}
                                    </Badge>
                                  ) : null}
                                </span>
                              ) : null}
                            </span>
                          </span>
                        </DropdownMenuRadioItem>
                      )
                    })}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              )
            })}
          </div>
        </div>
        <DropdownMenuSeparator className="mx-0 my-0" />
        <div className="p-1.5">
          <DropdownMenuGroup>
            {session.worldMode === 'live' && session.actor.roleCode === 'administrator' ? (
              <DropdownMenuItem
                className="h-8 gap-2.5 rounded-md px-2.5 text-[13px]"
                render={<Link to={resolveRoleHomePath(session.actor.roleCode, session.worldMode)} />}
              >
                <LayoutDashboardIcon aria-hidden="true" className="text-muted-foreground" />
                {messages.staffAccounts}
              </DropdownMenuItem>
            ) : (
              getAllowedWorkspaceRoutesForRole(session.actor.roleCode, session.enabledModules, runtimeDisabled, session.demoProfile).map(route => {
                const Icon = route.icon
                return (
                  <DropdownMenuItem
                    className="h-8 gap-2.5 rounded-md px-2.5 text-[13px]"
                    key={route.key}
                    render={<Link to={route.path} />}
                  >
                    <Icon aria-hidden="true" className="text-muted-foreground" />
                    {messages[route.key]}
                  </DropdownMenuItem>
                )
              })
            )}
            {chatEnabled ? (
              <DropdownMenuItem className="h-8 gap-2.5 rounded-md px-2.5 text-[13px]" render={<Link to="/chat" />}>
                <MessageSquareIcon aria-hidden="true" className="text-muted-foreground" />
                {messages.chatSpace}
              </DropdownMenuItem>
            ) : null}
            {agentsEnabled ? (
              <DropdownMenuItem className="h-8 gap-2.5 rounded-md px-2.5 text-[13px]" render={<Link to="/agents" />}>
                <BotIcon aria-hidden="true" className="text-muted-foreground" />
                {messages.agentsSpace}
              </DropdownMenuItem>
            ) : null}
            {researchEnabled ? (
              <DropdownMenuItem className="h-8 gap-2.5 rounded-md px-2.5 text-[13px]" render={<Link to="/research" />}>
                <MicroscopeIcon aria-hidden="true" className="text-muted-foreground" />
                {messages.researchSpace}
              </DropdownMenuItem>
            ) : null}
            {imagingEnabled ? (
              <DropdownMenuItem className="h-8 gap-2.5 rounded-md px-2.5 text-[13px]" render={<Link to="/imaging" />}>
                <BoxIcon aria-hidden="true" className="text-muted-foreground" />
                {messages.imagingSpace}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem className="h-8 gap-2.5 rounded-md px-2.5 text-[13px]" onClick={() => onSelectSpace('settings')}>
              <SettingsIcon aria-hidden="true" className="text-muted-foreground" />
              {messages.settings}
            </DropdownMenuItem>
            {settingsMode ? <SettingsNavigationItem label={messages.settingsNavigation} /> : null}
          </DropdownMenuGroup>
        </div>
        <DropdownMenuSeparator className="mx-0 my-0" />
        <div className="p-1.5">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="px-2 pt-0.5 pb-1 text-[11px] font-medium text-muted-foreground">
              {messages.themeLabel}
            </DropdownMenuLabel>
            <DropdownMenuRadioGroup
              className="mx-1 mb-1 grid grid-cols-3 gap-1 rounded-lg border border-border/70 bg-muted/50 p-0.5"
              onValueChange={value => onThemeChange(value as WorkspaceTheme)}
              value={theme}
            >
              {themeOptions.map(option => (
                <DropdownMenuRadioItem
                  className="justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground aria-checked:bg-card aria-checked:text-foreground aria-checked:ring-1 aria-checked:ring-border/80 [&>[data-slot=dropdown-menu-radio-item-indicator]]:hidden"
                  key={option.value}
                  value={option.value}
                >
                  <option.icon aria-hidden="true" className="size-3.5 shrink-0" />
                  <span>{messages[option.label]}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger className="h-8 gap-2.5 rounded-md px-2.5 text-[13px]">
                <PaletteIcon aria-hidden="true" className="text-muted-foreground" data-icon="inline-start" />
                <span className="flex-1">{zh ? '界面皮肤' : 'Interface Theme'}</span>
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <ThemeSwatch mode={resolvedColorMode} theme={activeTheme} />
                  <span>{zh ? activeTheme.name : (activeTheme.enName ?? activeTheme.name)}</span>
                </span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-56 p-1.5" sideOffset={6}>
                <DropdownMenuRadioGroup
                  onValueChange={value => setTheme(value)}
                  value={activeTheme.id}
                >
                  {allThemes.map(item => (
                    <DropdownMenuRadioItem className="h-8 gap-2 rounded-md px-2 pr-8 text-[13px]" key={item.id} value={item.id}>
                      <ThemeSwatch mode={resolvedColorMode} theme={item} />
                      <span className="truncate">{zh ? item.name : (item.enName ?? item.name)}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuGroup>
        </div>
        <DropdownMenuSeparator className="mx-0 my-0" />
        <div className="p-1.5">
          <DropdownMenuItem
            className="h-8 gap-2.5 rounded-md px-2.5 text-[13px] text-muted-foreground hover:text-destructive focus:bg-destructive/10 focus:text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive dark:focus:bg-destructive/20 dark:data-highlighted:bg-destructive/20"
            disabled={signOutPending || identityChangeBlocked}
            onClick={onSignOut}
            title={identityChangeBlocked ? (zh ? '原操作恢复完成后可退出登录' : 'Finish recovering the original action before signing out') : undefined}
          >
            <LogOutIcon aria-hidden="true" />
            {signOutPending ? messages.signingOut : messages.signOut}
          </DropdownMenuItem>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function SettingsNavigationItem({ label }: { label: string }) {
  const { toggleSidebar } = useSidebar()
  return (
    <DropdownMenuItem className="h-8 gap-2.5 rounded-md px-2.5 text-[13px]" onClick={toggleSidebar}>
      <LayoutDashboardIcon aria-hidden="true" className="text-muted-foreground" />
      {label}
    </DropdownMenuItem>
  )
}

function StandaloneDisplayButton({ locale }: { locale: WorkspaceLocale }) {
  const runtime = useWebRuntime()
  const [fullscreen, setFullscreen] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const update = () => { setFullscreen(document.fullscreenElement !== null); setFailed(false) }
    document.addEventListener('fullscreenchange', update)
    return () => document.removeEventListener('fullscreenchange', update)
  }, [])
  const label = locale === 'zh-CN' ? fullscreen ? '退出全屏' : '全屏 ClinMesh' : fullscreen ? 'Exit fullscreen' : 'Fullscreen ClinMesh'
  const Icon = fullscreen ? MinimizeIcon : MaximizeIcon
  const available = typeof document.documentElement.requestFullscreen === 'function'
  const toggle = async () => {
    try {
      if (fullscreen) await document.exitFullscreen()
      else await (runtime.appearanceRoot.current ?? document.documentElement).requestFullscreen()
    } catch { setFailed(true) }
  }
  return (
    <Button data-agent-responsibility=""
      aria-label={label}
      disabled={!available}
      onClick={() => void toggle()}
      size="icon"
      title={!available
        ? locale === 'zh-CN' ? '此浏览器不支持全屏' : 'Fullscreen is unavailable in this browser'
        : failed ? locale === 'zh-CN' ? '无法切换全屏，请重试' : 'Unable to change fullscreen; try again' : label}
      type="button"
      variant="ghost"
    >
      <Icon aria-hidden="true" />
    </Button>
  )
}

function SettingsSidebarSearch({
  locale,
  routeKey,
  session,
  onSelect,
}: {
  locale: WorkspaceLocale
  routeKey: string
  session: SessionContext
  onSelect: (path: string, anchor?: string) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const pluginRegistry = usePluginRegistry()
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  useEffect(() => {
    setQuery('')
    setActiveIndex(0)
  }, [routeKey])
  const runtimeDisabled = useModuleAvailabilityStore(state => state.disabledModules)
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q.length === 0) return []
    return SETTINGS_SEARCH_INDEX.filter(item =>
      (item.requiredPlugin === undefined || pluginRegistry.isEnabled(item.requiredPlugin))
      && isSettingsSearchItemEnabled(item, session.enabledModules, runtimeDisabled)
      && (
        item.titleZh.toLowerCase().includes(q)
        || item.titleEn.toLowerCase().includes(q)
        || item.sectionZh.toLowerCase().includes(q)
        || item.sectionEn.toLowerCase().includes(q)
        || item.keywords.some(k => k.toLowerCase().includes(q))
      ),
    )
  }, [pluginRegistry, query, runtimeDisabled, session.enabledModules])

  const openMatch = (index: number) => {
    const chosen = matches[index]
    if (!chosen) return
    onSelect(chosen.path, chosen.anchor)
    setQuery('')
    setActiveIndex(0)
  }

  return (
    <div className="px-2 pb-1 group-data-[collapsible=icon]:hidden">
      <div className="relative">
        <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          aria-label={zh ? '搜索设置项' : 'Search settings'}
          className="h-8 pr-7 pl-8 text-xs"
          onChange={event => {
            setQuery(event.currentTarget.value)
            setActiveIndex(0)
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'ArrowDown' && matches.length > 0) {
              event.preventDefault()
              setActiveIndex(curr => Math.min(curr + 1, matches.length - 1))
            } else if (event.key === 'ArrowUp' && matches.length > 0) {
              event.preventDefault()
              setActiveIndex(curr => Math.max(curr - 1, 0))
            } else if (event.key === 'Enter' && matches.length > 0) {
              event.preventDefault()
              openMatch(activeIndex)
            } else if (event.key === 'Escape' && query.length > 0) {
              event.preventDefault()
              setQuery('')
              setActiveIndex(0)
            }
          }}
          placeholder={zh ? '搜索设置项…' : 'Search settings…'}
          value={query}
        />
        {query.length > 0 ? (
          <Button
            aria-label={zh ? '清空设置搜索' : 'Clear settings search'}
            className="absolute top-1/2 right-1 size-6 -translate-y-1/2 text-muted-foreground"
            onClick={() => {
              setQuery('')
              setActiveIndex(0)
            }}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <XIcon aria-hidden="true" className="size-3" />
          </Button>
        ) : null}
      </div>
      {query.trim().length > 0 ? (
        <div
          aria-label={zh ? '设置搜索结果' : 'Settings search results'}
          className="mt-1.5 flex max-h-56 flex-col gap-0.5 overflow-y-auto rounded-md border bg-card p-1 shadow-sm"
          role="listbox"
        >
          {matches.length === 0 ? (
            <div className="px-2 py-2 text-xs text-muted-foreground">
              {zh ? '无匹配设置项' : 'No matching settings'}
            </div>
          ) : (
            matches.map((item, index) => (
              <Button
                aria-selected={index === activeIndex}
                className="h-auto w-full flex-col items-start gap-0.5 px-2 py-1.5 text-left font-normal"
                key={item.id}
                onClick={() => openMatch(index)}
                onMouseEnter={() => setActiveIndex(index)}
                role="option"
                size="sm"
                type="button"
                variant={index === activeIndex ? 'secondary' : 'ghost'}
              >
                <span className="w-full truncate text-xs font-medium text-foreground">
                  <HighlightText query={query} text={zh ? item.titleZh : item.titleEn} />
                </span>
                <span className="text-[10px] text-muted-foreground">
                  <HighlightText query={query} text={zh ? item.sectionZh : item.sectionEn} />
                </span>
              </Button>
            ))
          )}
        </div>
      ) : null}
    </div>
  )
}

function NavigationProgress({ sectionKey }: { sectionKey: string }): React.JSX.Element {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    setVisible(true)
    const timer = window.setTimeout(() => setVisible(false), 320)
    return () => window.clearTimeout(timer)
  }, [sectionKey])
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0.5 overflow-hidden transition-opacity duration-200"
      data-cm="nav-progress"
      style={{ opacity: visible ? 1 : 0 }}
    >
      {visible ? <div className="clinmesh-nav-progress-sweep h-full w-1/3 bg-brand" /> : null}
    </div>
  )
}

function CompactSpaceSheet({
  open,
  onOpenChange,
  activeSpace,
  locale,
  session,
  onSelectSpace,
  onOpenCommandPalette,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  activeSpace: AppSpaceId
  locale: WorkspaceLocale
  session: SessionContext
  onSelectSpace: (space: AppSpaceId) => void
  onOpenCommandPalette: () => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const lakehouseEnabled = useIsPluginEnabled('lakehouse')
  const medicalSpatialEnabled = useIsPluginEnabled('medical-spatial')
  const runtimeDisabled = useModuleAvailabilityStore(state => state.disabledModules)
  const allItems: Array<{ id: AppSpaceId; label: string; icon: typeof StethoscopeIcon }> = [
    { id: 'clinical', label: zh ? '临床工作台' : 'Clinical Workbench', icon: StethoscopeIcon },
    { id: 'chat', label: zh ? '全屏聊天' : 'Chat', icon: MessageSquareIcon },
    { id: 'agents', label: zh ? '个人智能体' : 'Personal Agents', icon: BotIcon },
    ...(lakehouseEnabled
      ? [{ id: 'research' as const, label: zh ? '临床科研' : 'Clinical Research', icon: MicroscopeIcon }]
      : []),
    ...(medicalSpatialEnabled
      ? [{ id: 'imaging' as const, label: zh ? '医疗三维影像工作台' : '3D Imaging Workbench', icon: BoxIcon }]
      : []),
    { id: 'settings', label: zh ? '设置中心' : 'Settings', icon: SettingsIcon },
  ]
  const items = allItems.filter(item => isSpaceEnabled(item.id, session.enabledModules, runtimeDisabled))
  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetContent className="w-64 p-0" side="left">
        <SheetHeader className="border-b px-4 py-3 text-left">
          <SheetTitle className="text-sm">{zh ? '应用空间导航' : 'App Spaces'}</SheetTitle>
          <SheetDescription className="text-xs">
            {zh ? '在临床工作台、聊天、智能体、科研与设置间快速切换。' : 'Switch between Clinical, Chat, Agents, Research, and Settings.'}
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-1 p-3">
          <Button
            className="mb-2 w-full justify-start gap-2 text-muted-foreground"
            onClick={() => {
              onOpenChange(false)
              onOpenCommandPalette()
            }}
            size="sm"
            type="button"
            variant="outline"
          >
            <SearchIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '搜索或跳转…' : 'Search or jump…'}</span>
          </Button>
          {items.map(item => {
            const Icon = item.icon
            const active = activeSpace === item.id
            return (
              <Button
                aria-current={active ? 'page' : undefined}
                className="w-full justify-start gap-2.5"
                key={item.id}
                onClick={() => {
                  onSelectSpace(item.id)
                  onOpenChange(false)
                }}
                size="sm"
                type="button"
                variant={active ? 'secondary' : 'ghost'}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                <span>{item.label}</span>
              </Button>
            )
          })}
        </div>
      </SheetContent>
    </Sheet>
  )
}

function SettingsNavigationSidebar({
  activeSection,
  backToAppPath,
  locale,
  messages,
  onNavigate,
  onOpenCommandPalette,
  primarySettingsRoutes,
  routeKey,
  session,
  visibleDeveloperSettingsRoutes,
}: {
  activeSection: AppSection
  backToAppPath: string
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onNavigate: (path: string, anchor?: string) => void
  onOpenCommandPalette: () => void
  primarySettingsRoutes: readonly (typeof settingsRoutes)[number][]
  routeKey: string
  session: SessionContext
  visibleDeveloperSettingsRoutes: readonly (typeof settingsRoutes)[number][]
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const { isMobile, setOpenMobile } = useSidebar()
  useEffect(() => {
    setOpenMobile(false)
  }, [routeKey, setOpenMobile])
  const closeMobile = useCallback(() => {
    if (isMobile) setOpenMobile(false)
  }, [isMobile, setOpenMobile])

  return (
    <Sidebar
      className="absolute"
      collapsible="icon"
      mobileDescription={messages.mobileSettingsNavigationDescription}
      mobileTitle={messages.settingsNavigation}
      variant="sidebar"
    >
      <SidebarHeader className="gap-2 border-b pb-2.5">
        <Button
          className="h-8 w-full justify-start gap-2 px-2 text-xs font-medium text-foreground"
          data-cm="settings-back-to-app"
          onClick={() => {
            closeMobile()
            onNavigate(backToAppPath)
          }}
          size="sm"
          type="button"
          variant="ghost"
        >
          <ArrowLeftIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{zh ? '返回工作台' : 'Back to workspace'}</span>
        </Button>
        <Brand
          appName={messages.appName}
          logoAlt={messages.logoAlt}
          productTagline={messages.productTagline}
        />
      </SidebarHeader>
      <SidebarContent className="pt-2">
        <SettingsSidebarSearch
          locale={locale}
          onSelect={(path, anchor) => {
            closeMobile()
            onNavigate(path, anchor)
          }}
          routeKey={routeKey}
          session={session}
        />
        <nav aria-label={messages.settingsNavigation}>
          <SidebarGroup>
            <SidebarGroupLabel>{messages.settings}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {primarySettingsRoutes.map(item => (
                  <SidebarMenuItem key={item.key}>
                    <SidebarMenuButton
                      aria-current={item.key === activeSection ? 'page' : undefined}
                      isActive={item.key === activeSection}
                      onClick={closeMobile}
                      render={<Link to={item.path} />}
                      tooltip={resolveSectionLabel(item.key, locale, messages)}
                    >
                      <item.icon aria-hidden="true" />
                      <span>{resolveSectionLabel(item.key, locale, messages)}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
          {visibleDeveloperSettingsRoutes.length > 0 ? (
            <SidebarGroup>
              <SidebarGroupLabel>{messages.developer}</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {visibleDeveloperSettingsRoutes.map(item => (
                    <SidebarMenuItem key={item.key}>
                      <SidebarMenuButton
                        aria-current={item.key === activeSection ? 'page' : undefined}
                        isActive={item.key === activeSection}
                        onClick={closeMobile}
                        render={<Link to={item.path} />}
                        tooltip={resolveSectionLabel(item.key, locale, messages)}
                      >
                        <item.icon aria-hidden="true" />
                        <span>{resolveSectionLabel(item.key, locale, messages)}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ) : null}
        </nav>
      </SidebarContent>
      <SidebarFooter className="border-t pt-2">
        <Button
          className="h-8 w-full justify-between px-2 text-xs text-muted-foreground"
          onClick={() => {
            closeMobile()
            onOpenCommandPalette()
          }}
          size="sm"
          type="button"
          variant="ghost"
        >
          <span className="inline-flex items-center gap-1.5">
            <SearchIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '命令面板' : 'Commands'}</span>
          </span>
          <Kbd>Ctrl K</Kbd>
        </Button>
      </SidebarFooter>
    </Sidebar>
  )
}

const NARROW_RIGHT_RAIL_MEDIA_QUERY = '(max-width: 1023px)'
const INPATIENT_NARROW_RIGHT_RAIL_MEDIA_QUERY = '(max-width: 1279px)'
const COMPACT_RAIL_MEDIA_QUERY = '(max-width: 767px)'

function useViewportMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false
  ))

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mediaQuery = window.matchMedia(query)
    const update = () => setMatches(mediaQuery.matches)
    update()
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', update)
      return () => mediaQuery.removeEventListener('change', update)
    }
    return undefined
  }, [query])

  return matches
}

const ClinicianAssistantSidebar = lazyWorkspace(loadClinicianAssistantSidebar, 'parent')

export function WorkspaceShell({
  activeSection,
  children,
  locale,
  onLocaleChange: _onLocaleChange,
  onRoleChange,
  onSignOut,
  onThemeChange,
  onJumpToSettingsAnchor,
  roleChangePending,
  identityChangeBlocked = false,
  session,
  signOutPending,
  theme,
}: WorkspaceShellProps): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const location = useLocation()
  const navigate = useNavigate()
  const remoteDistributionEnabled = useIsPluginEnabled('remote-distribution')
  const collaborationCanvasEnabled = useIsPluginEnabled('collaboration-canvas')
  const llmSettings = useLlmSettings()
  const { appearance, setRailMode, stopThemePreview } = useAppearance()
  const spaceLastUrls = useSpaceNavigationStore(s => s.spaceLastUrls)
  const lastNonSettingsPath = useSpaceNavigationStore(s => s.lastNonSettingsPath)
  const recordVisit = useSpaceNavigationStore(s => s.recordVisit)
  const [assistantOpen, setAssistantOpen] = useState<boolean | undefined>(undefined)
  const isNarrowRightRailViewport = useViewportMediaQuery(
    activeSection === 'inpatient' ? INPATIENT_NARROW_RIGHT_RAIL_MEDIA_QUERY : NARROW_RIGHT_RAIL_MEDIA_QUERY,
  )
  const isCompactRailViewport = useViewportMediaQuery(COMPACT_RAIL_MEDIA_QUERY)
  const showHeaderUserMenu = isCompactRailViewport || appearance.railMode === 'hidden'
  const [adviceSlot, setAdviceSlot] = useState<HTMLElement | null>(null)
  const [specialtyDockSlot, setSpecialtyDockSlot] = useState<HTMLElement | null>(null)
  const [hasAdviceContent, setHasAdviceContent] = useState(false)
  const [advicePendingCount, setAdvicePendingCount] = useState(0)
  const [adviceUpdating, setAdviceUpdating] = useState(false)
  const hadAdviceContentRef = useRef(false)
  const [chatSelected, setChatSelected] = useState(false)
  const [wideMode, setWideMode] = useState(false)
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1440))
  const rightRailWidth = useRightRailWidth()

  useEffect(() => {
    if (!wideMode || typeof window === 'undefined') return
    const handleResize = () => setViewportWidth(window.innerWidth)
    handleResize()
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [wideMode])
  const doctorStation =
    (activeSection === 'consultation' && session.actor.roleCode === 'outpatient-doctor')
    || (activeSection === 'inpatient' && session.actor.roleCode === 'inpatient-doctor')
  const [assistantRunning, setAssistantRunning] = useState(false)
  const [assistantActivityLabel, setAssistantActivityLabel] = useState<string | null>(null)
  const [commandOpen, setCommandOpen] = useState(false)

  useEffect(() => {
    if (!adviceSlot) {
      setHasAdviceContent(false)
      if (hadAdviceContentRef.current) {
        hadAdviceContentRef.current = false
        setAdvicePendingCount(0)
      }
      return
    }
    const update = () => {
      const hasChild = adviceSlot.childElementCount > 0
      setHasAdviceContent(hasChild)
      if (hadAdviceContentRef.current && !hasChild) {
        setAdvicePendingCount(0)
        setAdviceUpdating(false)
      }
      hadAdviceContentRef.current = hasChild
    }
    update()
    const observer = new MutationObserver(update)
    observer.observe(adviceSlot, { childList: true })
    return () => observer.disconnect()
  }, [adviceSlot])
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [userMenuOpen, setUserMenuOpen] = useState(false)
  const routeKey = `${activeSection}:${location.pathname}${location.searchStr}${location.hash}`

  useEffect(() => {
    setMobileNavOpen(false)
    setUserMenuOpen(false)
    setCommandOpen(false)
    stopThemePreview()
  }, [routeKey, stopThemePreview])

  useEffect(() => {
    setUserMenuOpen(false)
  }, [showHeaderUserMenu])
  const runtimeDisabled = useModuleAvailabilityStore(state => state.disabledModules)
  const agentRuntimeEnabled = useModuleEnabled('agent-runtime', session)
  const modelsSettingsEnabled = isSettingsSectionEnabled('modelsProvider', session.enabledModules, runtimeDisabled)
  const primarySettingsRoutes = useMemo(
    () => settingsRoutes.filter(item =>
      !DEVELOPER_SETTINGS_KEYS.has(item.key)
      && (item.key !== 'artifactRemotes' || remoteDistributionEnabled)
      && isSettingsSectionEnabled(item.key, session.enabledModules, runtimeDisabled),
    ),
    [remoteDistributionEnabled, runtimeDisabled, session.enabledModules],
  )
  const visibleDeveloperSettingsRoutes = useMemo(
    () => settingsRoutes.filter(item =>
      DEVELOPER_SETTINGS_KEYS.has(item.key)
      && (item.key !== 'openArtifactStudio' || collaborationCanvasEnabled)
      && isSettingsSectionEnabled(item.key, session.enabledModules, runtimeDisabled),
    ),
    [collaborationCanvasEnabled, runtimeDisabled, session.enabledModules],
  )

  const mode = useWorkspaceMode(workspaceModeScope(session))
  const activeRoleSection = roleSections[session.actor.roleCode]
  const clinicalHomePath = resolveRoleHomePath(session.actor.roleCode, session.worldMode)
  const inpatientTitles: Partial<Record<SessionContext['actor']['roleCode'], string>> = {
    registrar: locale === 'zh-CN' ? '住院登记' : 'Inpatient registration',
    cashier: locale === 'zh-CN' ? '住院收费' : 'Inpatient billing',
    pharmacist: locale === 'zh-CN' ? '住院药房' : 'Inpatient pharmacy',
  }
  const workspaceTitle = mode === 'inpatient'
    ? inpatientTitles[session.actor.roleCode] ?? messages[activeRoleSection]
    : messages[activeRoleSection]

  const settingsMode = isSettingsSection(activeSection)
  const platformSpaceMode = isPlatformSpaceSection(activeSection)
  const clinicalMode = !settingsMode && !platformSpaceMode
  const railVisible = assistantOpen ?? (doctorStation && !isNarrowRightRailViewport)
  const showAdvicePane = doctorStation && railVisible && !chatSelected
  const showChatPane = clinicalMode && agentRuntimeEnabled && railVisible && (!doctorStation || chatSelected)
  const railVisuallyOpen = railVisible && (showChatPane || (showAdvicePane && hasAdviceContent))
  const assistantRailControls = useMemo<AssistantRailControls>(() => ({
    open: railVisuallyOpen,
    mode: chatSelected ? 'chat' : 'advice',
    openRail: (nextMode) => {
      if (nextMode === 'chat') setChatSelected(true)
      else if (nextMode === 'advice') setChatSelected(false)
      setAssistantOpen(true)
    },
    closeRail: () => setAssistantOpen(false),
    setAdvicePendingCount,
    setAdviceUpdating,
    assistantRunning,
    assistantActivityLabel,
  }), [assistantActivityLabel, assistantRunning, chatSelected, railVisuallyOpen])
  const effectiveRightRailWidth = wideMode
    ? clampRightRailWidth(Math.min(600, Math.max(520, Math.round(viewportWidth * 0.46))))
    : rightRailWidth.width
  const micDestination = useMicrophoneStatusStore(state => state.activeDestination)
  const micPausedByWhisper = useMicrophoneStatusStore(state => state.pausedByWhisper)
  const micResumeClinical = useMicrophoneStatusStore(state => state.onResumeClinical)
  const clearMicPausedNotice = useMicrophoneStatusStore(state => state.clearPausedNotice)
  const canQuote = clinicalMode && agentRuntimeEnabled && session.actor.roleCode === 'outpatient-doctor'
    && !roleChangePending && !signOutPending
  useEffect(() => {
    if (canQuote) return deferAmbientQuotes(() => { setChatSelected(true); setAssistantOpen(true) })
  }, [canQuote, session.user.id, session.actor.workspaceId, session.actor.epoch, session.actor.practitionerRoleId])
  const activeSpace = sectionToAppSpace(activeSection)
  const workingRoles = session.availableRoles.filter(role => role.practitionerId === session.actor.practitionerId
    && role.code === session.actor.roleCode)

  const headerTitle = activeSection === activeRoleSection ? workspaceTitle : resolveSectionLabel(activeSection, locale, messages)
  const backToAppPath = lastNonSettingsPath ?? clinicalHomePath

  // Record per-space last URL and recent visits (Multica space-memory pattern)
  useEffect(() => {
    const pathname = typeof window !== 'undefined' ? window.location.pathname : clinicalHomePath
    recordVisit({
      path: pathname,
      space: activeSpace,
      labelZh: headerTitle,
      labelEn: headerTitle,
    })
  }, [activeSection, activeSpace, clinicalHomePath, headerTitle, recordVisit])

  const handleNavigate = useCallback((path: string, anchor?: string) => {
    setMobileNavOpen(false)
    setUserMenuOpen(false)
    setCommandOpen(false)
    stopThemePreview()
    if (onJumpToSettingsAnchor) {
      onJumpToSettingsAnchor(path, anchor)
    } else {
      void navigate({ to: path })
    }
  }, [navigate, onJumpToSettingsAnchor, stopThemePreview])

  const handleSelectSpace = useCallback((space: AppSpaceId) => {
    const home =
      space === 'clinical'
        ? clinicalHomePath
        : space === 'chat'
          ? '/chat'
          : space === 'agents'
            ? '/agents'
            : space === 'research'
              ? '/research'
              : space === 'imaging'
                ? '/imaging'
                : '/settings'
    // Clicking another space restores its last visited path; clicking active space returns to its home.
    const target = space === activeSpace ? home : (spaceLastUrls[space] ?? home)
    handleNavigate(target)
  }, [activeSpace, clinicalHomePath, handleNavigate, spaceLastUrls])

  const content = (
    <>
      <header className="@container/workspace-header sticky top-0 z-10 flex h-12 shrink-0 items-center gap-2 border-b bg-card px-3" data-cm="header">
        <Button
          aria-label={zh ? '打开应用空间导航' : 'Open space navigation'}
          className="md:hidden"
          onClick={() => setMobileNavOpen(true)}
          size="icon-sm"
          title={zh ? '切换空间' : 'Switch space'}
          type="button"
          variant="ghost"
        >
          <MenuIcon aria-hidden="true" className="size-4" />
        </Button>
        {settingsMode ? (
          <Button
            aria-label={zh ? '返回工作台' : 'Back to workspace'}
            className="gap-1 md:hidden"
            onClick={() => handleNavigate(backToAppPath)}
            size="xs"
            type="button"
            variant="ghost"
          >
            <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
            <span>{zh ? '返回' : 'Back'}</span>
          </Button>
        ) : null}
        {appearance.railMode === 'hidden' ? (
          <Button
            aria-label={locale === 'zh-CN' ? '显示左侧应用导航轨' : 'Show left navigation rail'}
            onClick={() => setRailMode('rail')}
            size="icon-sm"
            title={locale === 'zh-CN' ? '显示左侧应用导航轨 (Ctrl+B)' : 'Show navigation rail (Ctrl+B)'}
            type="button"
            variant="ghost"
          >
            <PanelLeftOpenIcon aria-hidden="true" className="size-4" />
          </Button>
        ) : null}
        <WorkspaceHeaderLeadSlot />
        <h1 data-agent-page-title="" className="min-w-0 max-w-44 shrink-0 truncate text-[0.9375rem] font-semibold">
          {headerTitle}
        </h1>
        <WorkspaceHeaderPatientSlot />
        <WorkspaceHeaderFlowSlot />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {micDestination !== null ? (
            <Badge
              className="gap-1"
              data-voice-destination-pill=""
              data-voice-destination={micDestination}
              variant={micDestination === 'assistant-whisper' ? 'warning' : 'info'}
            >
              <MicIcon aria-hidden="true" className="size-3" />
              <span>{voiceDestinationLabel(micDestination, zh)}</span>
            </Badge>
          ) : micPausedByWhisper ? (
            <div
              className="inline-flex items-center gap-1 rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs text-warning"
              data-voice-whisper-paused-pill=""
              role="status"
            >
              <span>{zh ? '诊间听写已因助手私语暂停' : 'Consultation dictation paused by whisper'}</span>
              {micResumeClinical ? (
                <Button
                  className="h-5 px-1.5 text-xs"
                  onClick={() => {
                    clearMicPausedNotice()
                    micResumeClinical()
                  }}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {zh ? '恢复诊间记录' : 'Resume'}
                </Button>
              ) : null}
              <Button
                className="h-5 px-1 text-xs"
                onClick={clearMicPausedNotice}
                size="xs"
                type="button"
                variant="ghost"
              >
                {zh ? '忽略' : 'Dismiss'}
              </Button>
            </div>
          ) : null}
          <WorkspaceHeaderActionsSlot />
          {llmSettings.mockMode && modelsSettingsEnabled ? (
            <Link
              aria-label={locale === 'zh-CN' ? '当前为 Mock 模式，点击前往模型设置' : 'Mock Mode active, open Models settings'}
              className="inline-flex items-center"
              to="/settings/models"
            >
              <Badge data-clinmesh-mock-badge="" variant="secondary">
                <FlaskConicalIcon aria-hidden="true" className="size-3" />
                <span>Mock Mode</span>
              </Badge>
            </Link>
          ) : null}
          {clinicalMode && agentRuntimeEnabled ? (() => {
            const toggleLabel = locale === 'zh-CN'
              ? (railVisuallyOpen ? '收起临床助手' : '展开临床助手')
              : (railVisuallyOpen ? 'Hide clinician assistant' : 'Show clinician assistant')
            const tooltipDescription = locale === 'zh-CN'
              ? '点击展开或收起右侧临床助手与诊疗建议侧栏'
              : 'Toggle the right Clinician Assistant & Clinical Advice sidebar'
            const triggerButton = (
              <Button
                aria-expanded={railVisuallyOpen}
                aria-label={toggleLabel}
                className={railVisuallyOpen
                  ? 'relative h-7 shrink-0 gap-1.5 rounded-md border-info/40 bg-info/10 px-2.5 text-xs font-medium text-info hover:bg-info/15 hover:text-info'
                  : 'relative h-7 shrink-0 gap-1.5 rounded-md px-2.5 text-xs font-medium text-foreground'}
                data-cm="header-assistant-trigger"
                onClick={() => {
                  if (railVisuallyOpen) {
                    setAssistantOpen(false)
                  } else {
                    if (!doctorStation || !hasAdviceContent) setChatSelected(true)
                    setAssistantOpen(true)
                  }
                }}
                size="sm"
                title={toggleLabel}
                type="button"
                variant="outline"
              >
                {assistantRunning ? (
                  <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-info" />
                ) : (
                  <ClinicalSparkles aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                )}
                <span className="hidden @min-[540px]/workspace-header:inline">
                  {locale === 'zh-CN' ? '临床助手' : 'Assistant'}
                </span>
              </Button>
            )
            return (
              <Tooltip>
                <TooltipTrigger render={triggerButton} />
                <TooltipContent side="bottom">
                  <span>{tooltipDescription}</span>
                </TooltipContent>
              </Tooltip>
            )
          })() : null}
          <StandaloneDisplayButton locale={locale} />
          {showHeaderUserMenu ? (
            <UserMenu
              locale={locale}
              messages={messages}
              onOpenChange={setUserMenuOpen}
              onRoleChange={onRoleChange}
              onSelectSpace={handleSelectSpace}
              onSignOut={onSignOut}
              onThemeChange={onThemeChange}
              open={userMenuOpen}
              placement="header"
              roleChangePending={roleChangePending}
              identityChangeBlocked={identityChangeBlocked}
              session={session}
              settingsMode={settingsMode}
              signOutPending={signOutPending}
              theme={theme}
            />
          ) : null}
        </div>
      </header>
      <div
        className={settingsMode
          ? 'flex min-h-0 flex-1 flex-col overflow-y-auto bg-background outline-none'
          : 'flex min-h-0 flex-1 flex-col overflow-hidden bg-background outline-none'}
        data-clinmesh-workspace-panel=""
        tabIndex={-1}
      >
        <InboundSyncStatusBanner
          isAdministrator={session.actor.roleCode === 'administrator'}
          locale={locale}
          onOpenModulesSettings={onJumpToSettingsAnchor === undefined
            ? undefined
            : () => onJumpToSettingsAnchor('/settings/modules')}
        />
        {clinicalMode && workingRoles.length > 1 && activeSection !== 'inpatient' ? (
          <FieldSet className="shrink-0 border-b p-3" disabled={roleChangePending || identityChangeBlocked}>
            <FieldGroup className="max-w-sm">
              <Field>
                <FieldLabel htmlFor="workspace-working-location">{messages.workingLocation}</FieldLabel>
                <WorkspaceSelect
                  id="workspace-working-location"
                  items={workingRoles.map(role => ({ value: role.id, label: role.locationName ?? role.locationId }))}
                  onValueChange={value => { if (value !== null) onRoleChange(value) }}
                  value={session.actor.practitionerRoleId ?? null}
                />
              </Field>
            </FieldGroup>
          </FieldSet>
        ) : null}
        <SectionErrorBoundary
          className="min-h-0 flex-1"
          locale={locale}
          resetKey={`${activeSection}:${session.actor.practitionerRoleId ?? session.actor.roleCode}`}
          sectionLabel={zh ? '工作区视图' : 'Workspace view'}
          testId="workspace-main-error-boundary"
          variant="panel"
        >
          {children}
        </SectionErrorBoundary>
      </div>
    </>
  )

  const commandPalette = (
    <GlobalCommandPalette
      clinicalHomePath={clinicalHomePath}
      locale={locale}
      onNavigate={handleNavigate}
      onOpenChange={setCommandOpen}
      onToggleAssistant={clinicalMode && agentRuntimeEnabled ? () => {
        if (railVisuallyOpen) {
          setAssistantOpen(false)
        } else {
          if (!doctorStation || !hasAdviceContent) setChatSelected(true)
          setAssistantOpen(true)
        }
      } : undefined}
      open={commandOpen}
      session={session}
    />
  )

  const compactNavSheet = (
    <CompactSpaceSheet
      activeSpace={activeSpace}
      locale={locale}
      onOpenChange={setMobileNavOpen}
      onOpenCommandPalette={() => setCommandOpen(true)}
      onSelectSpace={handleSelectSpace}
      open={mobileNavOpen}
      session={session}
    />
  )

  const renderRailUserMenu = ({ expanded }: { expanded: boolean }) => (
    <UserMenu
      expanded={expanded}
      locale={locale}
      messages={messages}
      onOpenChange={setUserMenuOpen}
      onRoleChange={onRoleChange}
      onSelectSpace={handleSelectSpace}
      onSignOut={onSignOut}
      onThemeChange={onThemeChange}
      open={userMenuOpen}
      placement="rail"
      roleChangePending={roleChangePending}
      identityChangeBlocked={identityChangeBlocked}
      session={session}
      settingsMode={settingsMode}
      signOutPending={signOutPending}
      theme={theme}
    />
  )

  if (!settingsMode) {
    return (
      <WorkspaceHeaderProvider>
        <TooltipProvider>
          <div className="flex h-svh min-h-0 min-w-0 overflow-hidden bg-app-shell">
            <AppRail
              activeSpace={activeSpace}
              assistantRunning={assistantRunning}
              locale={locale}
              onOpenCommandPalette={() => setCommandOpen(true)}
              onSelectSpace={handleSelectSpace}
              renderUserMenu={showHeaderUserMenu ? undefined : renderRailUserMenu}
              session={session}
            />
            <div
              className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background md:my-1.5 md:mr-1.5 md:rounded-xl md:border md:border-border/80 md:shadow-2xs"
              data-cm="app-shell-card"
            >
              <NavigationProgress sectionKey={activeSection} />
              <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                <AssistantRailContext.Provider value={assistantRailControls}>
                  <SpecialtyDockSlot.Provider value={doctorStation ? specialtyDockSlot : null}>
                    <AdviceSlot.Provider value={doctorStation ? adviceSlot : null}>{content}</AdviceSlot.Provider>
                  </SpecialtyDockSlot.Provider>
                </AssistantRailContext.Provider>
              </main>
              {doctorStation && <aside
                aria-label={zh ? '诊疗建议侧栏' : 'Clinical advice sidebar'}
                data-agent-hidden=""
                data-clinmesh-assistant-sidebar={showChatPane ? '' : undefined}
                data-clinmesh-right-rail={railVisuallyOpen ? 'open' : 'closed'}
                data-wide={wideMode ? 'true' : 'false'}
                style={railVisuallyOpen ? { width: `${effectiveRightRailWidth}px` } : undefined}
                className={cn(
                  'cm-doctor-advice relative flex min-h-0 max-w-full shrink-0 flex-col border-l bg-card max-lg:absolute max-lg:inset-y-0 max-lg:right-0 max-lg:z-20',
                  !railVisuallyOpen && 'hidden',
                  showAdvicePane && 'has-[>section[data-advice-pane]:empty]:hidden',
                )}
              >
                <div
                  aria-label={zh ? '调整临床助手侧栏宽度' : 'Resize clinician assistant sidebar'}
                  aria-orientation="vertical"
                  aria-valuemax={rightRailWidth.maxWidth}
                  aria-valuemin={rightRailWidth.minWidth}
                  aria-valuenow={effectiveRightRailWidth}
                  className="cm-assistant-resizer max-lg:hidden"
                  role="separator"
                  tabIndex={0}
                  onDoubleClick={() => {
                    setWideMode(false)
                    rightRailWidth.setWidth(DEFAULT_RIGHT_RAIL_WIDTH)
                  }}
                  onPointerDown={event => {
                    setWideMode(false)
                    event.currentTarget.setPointerCapture?.(event.pointerId)
                  }}
                  onPointerMove={rightRailWidth.onPointerMove}
                  onKeyDown={event => {
                    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') setWideMode(false)
                    rightRailWidth.onKeyDown(event)
                  }}
                />
                <div className="flex h-12 shrink-0 items-center justify-between gap-1.5 border-b border-border px-2.5">
                  {agentRuntimeEnabled && hasAdviceContent ? (
                    <div
                      className="flex min-w-0 flex-1 rounded-lg bg-secondary p-0.5"
                      role="group"
                      aria-label={zh ? '助手模式' : 'Assistant mode'}
                      data-testid="assistant-right-tabs"
                    >
                      <Button
                        aria-label={zh ? '诊疗建议' : 'Clinical advice'}
                        aria-pressed={!chatSelected}
                        className={cn(
                          'h-7 min-w-0 flex-1 gap-1.5 rounded-md px-2 text-xs',
                          !chatSelected ? 'bg-card font-semibold text-foreground shadow-xs' : 'text-muted-foreground',
                        )}
                        data-testid="assistant-tab-advice"
                        onClick={() => { setChatSelected(false); setAssistantOpen(true) }}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        <ClinicalSparkles aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                        <span className="truncate">{zh ? '诊疗建议' : 'Clinical advice'}</span>
                        {advicePendingCount > 0 ? (
                          <span
                            aria-hidden="true"
                            className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-info/15 px-1 text-[10px] font-semibold text-info tabular-nums"
                            data-testid="advice-rail-pending-count"
                          >
                            {advicePendingCount}
                          </span>
                        ) : null}
                      </Button>
                      <Button
                        aria-label={zh ? '助手对话' : 'Assistant chat'}
                        aria-pressed={chatSelected}
                        className={cn(
                          'relative h-7 min-w-0 flex-1 gap-1.5 rounded-md px-2 text-xs',
                          chatSelected ? 'bg-card font-semibold text-foreground shadow-xs' : 'text-muted-foreground',
                        )}
                        data-testid="assistant-tab-chat"
                        onClick={() => { setChatSelected(true); setAssistantOpen(true) }}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        {assistantRunning ? (
                          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-info motion-safe:animate-pulse" />
                        ) : (
                          <MessageSquareIcon aria-hidden="true" className="size-3.5 shrink-0" />
                        )}
                        <span className="truncate">{zh ? '助手对话' : 'Assistant chat'}</span>
                      </Button>
                    </div>
                  ) : (
                    <div className="flex min-w-0 items-center gap-2 pl-1">
                      <ClinicalSparkles aria-hidden="true" className="size-4 shrink-0 text-info" />
                      <span className="truncate text-sm font-semibold">
                        {agentRuntimeEnabled
                          ? (zh ? '临床助手' : 'Clinical assistant')
                          : (zh ? '诊疗建议' : 'Clinical advice')}
                      </span>
                    </div>
                  )}
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      aria-label={wideMode ? (zh ? '恢复标准宽度' : 'Restore standard width') : (zh ? '宽屏阅读模式' : 'Wide reading mode')}
                      aria-pressed={wideMode}
                      className="max-lg:hidden"
                      data-testid="right-rail-wide-toggle"
                      onClick={() => setWideMode(prev => !prev)}
                      size="icon-sm"
                      title={wideMode ? (zh ? '恢复标准宽度' : 'Standard width') : (zh ? '宽屏阅读模式' : 'Wide mode')}
                      type="button"
                      variant="ghost"
                    >
                      {wideMode ? (
                        <Minimize2Icon aria-hidden="true" className="size-3.5" />
                      ) : (
                        <Maximize2Icon aria-hidden="true" className="size-3.5" />
                      )}
                    </Button>
                    <Button
                      aria-label={agentRuntimeEnabled
                        ? (zh ? '收起临床助手' : 'Collapse clinician assistant')
                        : (zh ? '收起诊疗建议' : 'Collapse clinical advice')}
                      onClick={() => setAssistantOpen(false)}
                      size="icon-sm"
                      title={zh ? '收起右栏（独立工作）' : 'Close right rail'}
                      type="button"
                      variant="ghost"
                    >
                      <PanelRightCloseIcon aria-hidden="true" className="size-4" />
                    </Button>
                  </div>
                </div>
                <div
                  className="shrink-0 empty:hidden"
                  data-specialty-dock-slot=""
                  ref={setSpecialtyDockSlot}
                />
                <section
                  aria-label={zh ? '诊疗建议' : 'Clinical advice'}
                  data-advice-pane=""
                  className={showAdvicePane ? 'flex min-h-0 flex-1 flex-col overflow-y-auto' : 'hidden'}
                  ref={setAdviceSlot}
                />
                {agentRuntimeEnabled && (assistantOpen !== undefined || showChatPane) ? (
                  <SectionErrorBoundary
                    agentHidden
                    className={showChatPane ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'}
                    locale={locale}
                    onDismiss={() => setAssistantOpen(false)}
                    resetKey={`${showChatPane}:${activeSection}:${session.actor.practitionerRoleId ?? session.actor.roleCode}`}
                    sectionLabel={zh ? '临床助手侧栏' : 'Clinician Assistant'}
                    testId="assistant-sidebar-error-boundary"
                    variant={showChatPane ? 'panel' : 'silent'}
                  >
                    <ClinicianAssistantSidebar
                      embedded
                      locale={locale}
                      onActivityChange={({ running, label }) => {
                        setAssistantRunning(running)
                        setAssistantActivityLabel(label)
                      }}
                      onAdvice={() => { setChatSelected(false); setAssistantOpen(true) }}
                      onCollapse={() => setAssistantOpen(false)}
                      onExpand={() => { setChatSelected(true); setAssistantOpen(true) }}
                      onRunningChange={setAssistantRunning}
                      open={showChatPane}
                      session={session}
                    />
                  </SectionErrorBoundary>
                ) : null}
              </aside>}
              {doctorStation && agentRuntimeEnabled && !railVisuallyOpen && (assistantRunning || adviceUpdating) ? (
                <Button
                  className="fixed right-4 bottom-4 z-30 h-9 max-w-[min(22rem,calc(100vw-2rem))] gap-2 rounded-full border-info/45 bg-card/95 px-3.5 text-xs font-medium text-foreground shadow-md backdrop-blur-xs hover:bg-card"
                  data-agent-hidden=""
                  data-testid="assistant-running-floating-pill"
                  onClick={() => {
                    if (assistantRunning && !adviceUpdating) setChatSelected(true)
                    else setChatSelected(false)
                    setAssistantOpen(true)
                  }}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-info" />
                  <span className="truncate">
                    {assistantActivityLabel
                      ?? (adviceUpdating
                        ? (zh ? '正在刷新诊疗建议…' : 'Refreshing clinical advice…')
                        : (zh ? '临床助手生成中…' : 'Assistant running…'))}
                  </span>
                </Button>
              ) : null}
              {!doctorStation && clinicalMode && agentRuntimeEnabled && (assistantOpen !== undefined || showChatPane) ? (
                <SectionErrorBoundary
                  agentHidden
                  className={showChatPane ? 'w-80 shrink-0 border-l bg-card' : undefined}
                  locale={locale}
                  onDismiss={() => setAssistantOpen(false)}
                  resetKey={`${showChatPane}:${activeSection}:${session.actor.practitionerRoleId ?? session.actor.roleCode}`}
                  sectionLabel={zh ? '临床助手侧栏' : 'Clinician Assistant'}
                  testId="assistant-sidebar-error-boundary"
                  variant={showChatPane ? 'panel' : 'silent'}
                >
                  <ClinicianAssistantSidebar
                    locale={locale}
                    onCollapse={() => setAssistantOpen(false)}
                    onExpand={() => { setChatSelected(true); setAssistantOpen(true) }}
                    onRunningChange={setAssistantRunning}
                    open={showChatPane}
                    session={session}
                  />
                </SectionErrorBoundary>
              ) : null}
            </div>
          </div>
          {compactNavSheet}
          {commandPalette}
        </TooltipProvider>
      </WorkspaceHeaderProvider>
    )
  }

  return (
    <WorkspaceHeaderProvider>
      <TooltipProvider>
        <ResponsiveSidebarProvider
          className="h-svh min-h-0 min-w-0 overflow-hidden bg-app-shell"
          heightMode="viewport"
          style={{
            '--sidebar-width': '14.5rem',
            '--sidebar-width-icon': '3rem',
          } as React.CSSProperties}
        >
          <AppRail
            activeSpace={activeSpace}
            assistantRunning={assistantRunning}
            locale={locale}
            onOpenCommandPalette={() => setCommandOpen(true)}
            onSelectSpace={handleSelectSpace}
            renderUserMenu={showHeaderUserMenu ? undefined : renderRailUserMenu}
            session={session}
          />
          <div
            className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background md:my-1.5 md:mr-1.5 md:rounded-xl md:border md:border-border/80 md:shadow-2xs"
            data-cm="app-shell-card"
          >
            <NavigationProgress sectionKey={activeSection} />
            <SettingsNavigationSidebar
              activeSection={activeSection}
              backToAppPath={backToAppPath}
              locale={locale}
              messages={messages}
              onNavigate={handleNavigate}
              onOpenCommandPalette={() => setCommandOpen(true)}
              primarySettingsRoutes={primarySettingsRoutes}
              routeKey={routeKey}
              session={session}
              visibleDeveloperSettingsRoutes={visibleDeveloperSettingsRoutes}
            />
            <SidebarInset className="min-h-0 min-w-0 overflow-hidden">
              {content}
            </SidebarInset>
          </div>
        </ResponsiveSidebarProvider>
        {compactNavSheet}
        {commandPalette}
      </TooltipProvider>
    </WorkspaceHeaderProvider>
  )
}
