import type { AppSpaceId } from '@clinmesh/ui/appearance'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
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
import { toast } from '@clinmesh/ui/components/toast'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@clinmesh/ui/components/tooltip'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  ArrowLeftIcon,
  BellIcon,
  BotIcon,
  ChevronDownIcon,
  FlaskConicalIcon,
  LayoutDashboardIcon,
  LoaderCircleIcon,
  LogOutIcon,
  MaximizeIcon,
  MenuIcon,
  MessageSquareIcon,
  MicroscopeIcon,
  MinimizeIcon,
  MonitorIcon,
  MoonIcon,
  PaletteIcon,
  PanelLeftOpenIcon,
  SearchIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SparklesIcon,
  StethoscopeIcon,
  SunIcon,
  UserRoundIcon,
  XIcon,
} from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import clinmeshMarkUrl from '../assets/clinmesh-mark.webp'
import clinmeshWordmarkUrl from '../assets/clinmesh-wordmark.webp'
import { AppRail } from './app-rail.tsx'
import { useActiveEncounterStore } from './active-encounter-context.tsx'
import { useAppearance } from './appearance-context.tsx'
import { AgentPresenceOverlay } from './agent-presence-overlay.tsx'
import { ClinicianAssistantSidebar } from '../features/assistant/index.ts'
import {
  resolveConsultationAmbientEnabled,
  useCaseAmbientState,
  useConsultationAmbientStore,
} from './consultation-ambient-store.ts'
import {
  formatDepartmentRoleTitle,
  getClinicalPortalRoles,
  isClinicalGovernanceChief,
  sanitizePreviewLabel,
} from './department-portal.tsx'
import { GlobalCommandPalette } from './command-palette.tsx'
import { useLlmSettings } from './llm-settings-storage.ts'
import { ResponsiveSidebarProvider } from './responsive-sidebar.tsx'
import { SectionErrorBoundary } from './runtime-error-boundary.tsx'
import { SETTINGS_SEARCH_INDEX } from './settings-layout.tsx'
import { useClinicalSuggestionsBridgeStore } from './clinical-suggestions-bridge.ts'
import { useInpatientCopilotBridgeStore } from './inpatient-copilot-bridge.ts'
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
  isPlatformSpaceSection,
  isSettingsSection,
  platformSpaceRoutes,
  roleSections,
  sectionToAppSpace,
  settingsRoutes,
  workspaceRoutes,
  type AppSection,
  type PlatformSpaceSection,
  type SettingsSection,
  type WorkspaceSection,
  type WorkspaceTheme,
} from './routes.ts'
import { WorkspaceSelect } from './workspace-select.tsx'

export {
  isPlatformSpaceSection,
  isSettingsSection,
  platformSpaceRoutes,
  roleSections,
  sectionToAppSpace,
  settingsRoutes,
  workspaceRoutes,
  type AppSection,
  type PlatformSpaceSection,
  type SettingsSection,
  type WorkspaceSection,
  type WorkspaceTheme,
}

const DEVELOPER_SETTINGS_KEYS = new Set<string>(['uiComponents', 'devReflections', 'openArtifactStudio'])

interface WorkspaceShellProps {
  activeSection: AppSection
  assistantOpen?: boolean | undefined
  children: ReactNode
  headerExtraActions?: ReactNode
  session: SessionContext
  locale: WorkspaceLocale
  needsDepartmentSelection?: boolean | undefined
  onAssistantOpenChange?: ((open: boolean) => void) | undefined
  onLocaleChange: (locale: WorkspaceLocale) => void
  onOpenClinicalWorkbench?: (() => void) | undefined
  onOpenDepartmentPortal?: (() => void) | undefined
  onOpenGovernance?: (() => void) | undefined
  onRoleChange: (practitionerRoleId: string) => void
  onSignOut: () => void
  onThemeChange: (theme: WorkspaceTheme) => void
  onJumpToSettingsAnchor?: (path: string, anchor?: string) => void
  roleChangePending: boolean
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
}

const roleGroupSections = [
  { key: 'outpatient', messageKey: 'roleGroupOutpatient' },
  { key: 'inpatient', messageKey: 'roleGroupInpatient' },
  { key: 'system', messageKey: 'roleGroupSystem' },
] as const satisfies ReadonlyArray<{ key: 'outpatient' | 'inpatient' | 'system'; messageKey: WorkspaceMessageKey }>

function actingPractitionerLabel(
  role: SessionContext['availableRoles'][number],
  messages: ReturnType<typeof getWorkspaceMessages>,
  locale: WorkspaceLocale,
  previewMode?: boolean,
): string {
  const roleLabel = messages[roleMessageKeys[role.code]]
  if (previewMode === true) {
    const deptTitle = formatDepartmentRoleTitle(role, locale, true)
    return deptTitle === roleLabel ? roleLabel : `${roleLabel} · ${deptTitle}`
  }
  const practitionerName = clinicalDisplayName(role.practitionerName, previewMode)
  return practitionerName === roleLabel ? roleLabel : `${roleLabel} · ${practitionerName}`
}

function clinicalDisplayName(value: string, previewMode?: boolean): string {
  return sanitizePreviewLabel(value, previewMode)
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
  settingsMode,
  locale,
  messages,
  needsDepartmentSelection = false,
  onOpenClinicalWorkbench,
  onRoleChange,
  onSelectSpace,
  onSignOut,
  onThemeChange,
  roleChangePending,
  signOutPending,
  theme,
  session,
}: Pick<PreferenceControlProps, 'messages' | 'onThemeChange' | 'theme'> & {
  expanded?: boolean | undefined
  settingsMode: boolean
  locale: WorkspaceLocale
  needsDepartmentSelection?: boolean | undefined
  onOpenClinicalWorkbench?: (() => void) | undefined
  onRoleChange: (practitionerRoleId: string) => void
  onSelectSpace: (space: AppSpaceId) => void
  onSignOut: () => void
  roleChangePending: boolean
  session: SessionContext
  signOutPending: boolean
}): React.JSX.Element {
  const { allThemes, activeTheme, resolvedColorMode, setTheme } = useAppearance()
  const zh = locale === 'zh-CN'
  const chiefGovernance = isClinicalGovernanceChief(session)
  const activeRole = session.availableRoles.find(role => role.id === session.actor.practitionerRoleId)
  const people = new Map<string, SessionContext['availableRoles'][number]>()
  for (const role of session.availableRoles) {
    if (chiefGovernance && role.code === 'administrator') continue
    const key = session.previewMode === true
      ? role.id
      : `${role.practitionerId}/${role.code}`
    if (!people.has(key) || role.id === session.actor.practitionerRoleId) people.set(key, role)
  }
  const activeRoleLabel = chiefGovernance && (
    needsDepartmentSelection
    || activeRole === undefined
    || activeRole.code === 'administrator'
  )
    ? clinicalDisplayName(session.user.name, session.previewMode)
    : activeRole === undefined
      ? messages[roleMessageKeys[session.actor.roleCode]]
      : actingPractitionerLabel(activeRole, messages, locale, session.previewMode)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={messages.userMenu}
        render={(
          <Button
            className={expanded
              ? 'h-9 w-full min-w-0 justify-start gap-2.5 rounded-lg px-2.5 text-left text-muted-foreground transition-colors hover:bg-card/60 hover:text-foreground aria-expanded:bg-card aria-expanded:text-foreground'
              : 'size-10 shrink-0 rounded-lg p-0 text-muted-foreground transition-colors hover:bg-card/60 hover:text-foreground aria-expanded:bg-card aria-expanded:text-foreground'}
            data-cm="rail-user-menu"
            size={expanded ? 'sm' : 'icon'}
            title={activeRoleLabel}
            variant="ghost"
          />
        )}
      >
        <UserRoundIcon aria-hidden="true" className={expanded ? 'size-4 shrink-0' : 'size-[18px] shrink-0'} />
        {expanded ? (
          <>
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{activeRoleLabel}</span>
            <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          </>
        ) : (
          <span className="sr-only">{activeRoleLabel}</span>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-64" side="right" sideOffset={8}>
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            <span className="block text-foreground">{clinicalDisplayName(session.user.name, session.previewMode)}</span>
            <span className="block font-normal">{session.user.email}</span>
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>{messages.practitionerRole}</DropdownMenuLabel>
        </DropdownMenuGroup>
        {roleGroupSections.map(section => {
          const members = [...people.values()].filter(role => roleGroups[role.code] === section.key)
          if (members.length === 0) return null
          return (
            <Fragment key={section.key}>
              <DropdownMenuSeparator />
              <DropdownMenuGroup aria-label={messages[section.messageKey]}>
                <DropdownMenuLabel>{messages[section.messageKey]}</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  onValueChange={onRoleChange}
                  value={session.actor.practitionerRoleId}
                >
                  {members.map(role => (
                    <DropdownMenuRadioItem
                      disabled={roleChangePending}
                      key={role.id}
                      value={role.id}
                    >
                      {actingPractitionerLabel(role, messages, locale, session.previewMode)}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
            </Fragment>
          )
        })}
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          {needsDepartmentSelection && onOpenClinicalWorkbench !== undefined ? (
            <DropdownMenuItem onClick={onOpenClinicalWorkbench}>
              <LayoutDashboardIcon aria-hidden="true" />
              {zh ? '临床工作台' : 'Clinical Workbench'}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem render={<Link to={workspaceRoutes.find(route => route.key === roleSections[session.actor.roleCode])?.path ?? '/'} />}>
              <LayoutDashboardIcon aria-hidden="true" />{messages[roleSections[session.actor.roleCode]]}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem render={<Link to="/chat" />}>
            <MessageSquareIcon aria-hidden="true" />{messages.chatSpace}
          </DropdownMenuItem>
          <DropdownMenuItem render={<Link to="/agents" />}>
            <BotIcon aria-hidden="true" />{messages.agentsSpace}
          </DropdownMenuItem>
          <DropdownMenuItem render={<Link to="/research" />}>
            <MicroscopeIcon aria-hidden="true" />{messages.researchSpace}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => onSelectSpace('settings')}><SettingsIcon aria-hidden="true" />{messages.settings}</DropdownMenuItem>
          {settingsMode ? <SettingsNavigationItem label={messages.settingsNavigation} /> : null}
          <NotificationsMenu messages={messages} />
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>{messages.themeLabel}</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            onValueChange={value => onThemeChange(value as WorkspaceTheme)}
            value={theme}
          >
            {themeOptions.map(option => (
              <DropdownMenuRadioItem key={option.value} value={option.value}>
                <option.icon aria-hidden="true" />
                {messages[option.label]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <PaletteIcon aria-hidden="true" data-icon="inline-start" />
              <span>{zh ? '界面皮肤' : 'Interface Theme'}</span>
              <span className="ml-auto text-xs text-muted-foreground">
                {zh ? activeTheme.name : (activeTheme.enName ?? activeTheme.name)}
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-52">
              <DropdownMenuRadioGroup
                onValueChange={value => setTheme(value)}
                value={activeTheme.id}
              >
                {allThemes.map(item => (
                  <DropdownMenuRadioItem key={item.id} value={item.id}>
                    <ThemeSwatch mode={resolvedColorMode} theme={item} />
                    <span className="truncate">{zh ? item.name : (item.enName ?? item.name)}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={signOutPending} onClick={onSignOut}>
          <LogOutIcon aria-hidden="true" />
          {signOutPending ? messages.signingOut : messages.signOut}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function NotificationsMenu({ messages }: { messages: ReturnType<typeof getWorkspaceMessages> }): React.JSX.Element {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <BellIcon aria-hidden="true" data-icon="inline-start" />
        {messages.notifications}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{messages.notificationsTitle}</DropdownMenuLabel>
          <DropdownMenuItem disabled>{messages.noNotifications}</DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

function SettingsNavigationItem({ label }: { label: string }) {
  const { toggleSidebar } = useSidebar()
  return <DropdownMenuItem onClick={toggleSidebar}><LayoutDashboardIcon aria-hidden="true" />{label}</DropdownMenuItem>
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
    <Button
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
  onSelect,
}: {
  locale: WorkspaceLocale
  onSelect: (path: string, anchor?: string) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q.length === 0) return []
    return SETTINGS_SEARCH_INDEX.filter(item =>
      item.titleZh.toLowerCase().includes(q)
      || item.titleEn.toLowerCase().includes(q)
      || item.sectionZh.toLowerCase().includes(q)
      || item.sectionEn.toLowerCase().includes(q)
      || item.keywords.some(k => k.toLowerCase().includes(q)),
    )
  }, [query])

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
  governanceActive = false,
  locale,
  onOpenGovernance,
  onSelectSpace,
  onOpenCommandPalette,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  activeSpace: AppSpaceId
  governanceActive?: boolean | undefined
  locale: WorkspaceLocale
  onOpenGovernance?: (() => void) | undefined
  onSelectSpace: (space: AppSpaceId) => void
  onOpenCommandPalette: () => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const items: Array<{ id: AppSpaceId; label: string; icon: typeof StethoscopeIcon }> = [
    { id: 'clinical', label: zh ? '临床工作台' : 'Clinical Workbench', icon: StethoscopeIcon },
    { id: 'chat', label: zh ? '全屏聊天' : 'Chat', icon: MessageSquareIcon },
    { id: 'agents', label: zh ? '个人智能体' : 'Personal Agents', icon: BotIcon },
    { id: 'research', label: zh ? '临床科研' : 'Clinical Research', icon: MicroscopeIcon },
    { id: 'settings', label: zh ? '设置中心' : 'Settings', icon: SettingsIcon },
  ]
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
            const active = activeSpace === item.id && !(item.id === 'clinical' && governanceActive)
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
          {onOpenGovernance !== undefined ? (
            <Button
              aria-current={governanceActive ? 'page' : undefined}
              className="w-full justify-start gap-2.5"
              onClick={() => {
                onOpenGovernance()
                onOpenChange(false)
              }}
              size="sm"
              type="button"
              variant={governanceActive ? 'secondary' : 'ghost'}
            >
              <ShieldCheckIcon aria-hidden="true" className="size-4 shrink-0" />
              <span>{zh ? '专病管理' : 'Governance'}</span>
            </Button>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  )
}

export function WorkspaceShell({
  activeSection,
  assistantOpen: controlledAssistantOpen,
  children,
  headerExtraActions,
  locale,
  needsDepartmentSelection = false,
  onAssistantOpenChange,
  onLocaleChange: _onLocaleChange,
  onOpenClinicalWorkbench,
  onOpenDepartmentPortal,
  onOpenGovernance,
  onRoleChange,
  onSignOut,
  onThemeChange,
  onJumpToSettingsAnchor,
  roleChangePending,
  session,
  signOutPending,
  theme,
}: WorkspaceShellProps): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const navigate = useNavigate()
  const llmSettings = useLlmSettings()
  const { appearance, setRailMode } = useAppearance()
  const spaceLastUrls = useSpaceNavigationStore(s => s.spaceLastUrls)
  const lastNonSettingsPath = useSpaceNavigationStore(s => s.lastNonSettingsPath)
  const recordVisit = useSpaceNavigationStore(s => s.recordVisit)
  const [uncontrolledAssistantOpen, setUncontrolledAssistantOpen] = useState(false)
  const assistantOpen = controlledAssistantOpen ?? uncontrolledAssistantOpen
  const setAssistantOpen = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(assistantOpen) : next
    if (onAssistantOpenChange !== undefined) {
      onAssistantOpenChange(resolved)
    } else {
      setUncontrolledAssistantOpen(resolved)
    }
  }, [assistantOpen, onAssistantOpenChange])
  const [assistantRunning, setAssistantRunning] = useState(false)
  const suggestionHeaderStatus = useClinicalSuggestionsBridgeStore(s => s.headerStatus)
  const inpatientActiveAdmissionId = useInpatientCopilotBridgeStore(s => s.activeAdmissionId)
  const inpatientPendingOpenNonce = useInpatientCopilotBridgeStore(s => s.pendingOpenRequest?.nonce ?? null)
  const ambientOverride = useConsultationAmbientStore(s => s.ambientOverride)
  const setAmbientEnabled = useConsultationAmbientStore(s => s.setAmbientEnabled)
  const activeOutpatientCaseId = useActiveEncounterStore(s => (s.targetKind === 'outpatient' ? s.caseId : null))
  const { ambientSyncing } = useCaseAmbientState(activeOutpatientCaseId ?? undefined)
  const ambientEnabled = resolveConsultationAmbientEnabled(ambientOverride, session.previewMode)
  const [commandOpen, setCommandOpen] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)

  const mode = useWorkspaceMode(workspaceModeScope(session))
  const activeRoleSection = roleSections[session.actor.roleCode]
  const clinicalHomePath = workspaceRoutes.find(route => route.key === activeRoleSection)?.path ?? '/'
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
  const showAssistantSidebar = clinicalMode && activeSection !== 'diseaseGovernance'

  useEffect(() => {
    if (
      inpatientPendingOpenNonce !== null
      && showAssistantSidebar
      && session.actor.roleCode === 'inpatient-doctor'
      && !assistantOpen
    ) {
      setAssistantOpen(true)
    }
  }, [assistantOpen, inpatientPendingOpenNonce, session.actor.roleCode, setAssistantOpen, showAssistantSidebar])
  const activeSpace = sectionToAppSpace(activeSection)
  const workingRoles = session.availableRoles.filter(role => role.practitionerId === session.actor.practitionerId
    && role.code === session.actor.roleCode)
  const clinicalPortalRoles = getClinicalPortalRoles(session)
  const activeRoleEntry = session.availableRoles.find(role => role.id === session.actor.practitionerRoleId)
  const showDepartmentSwitcher = session.previewMode === true && clinicalPortalRoles.length > 1 && activeRoleEntry !== undefined
  const activeDepartmentLabel = activeRoleEntry === undefined
    ? ''
    : (needsDepartmentSelection || activeRoleEntry.code === 'administrator')
        ? (zh ? '选择科室' : 'Select department')
        : formatDepartmentRoleTitle(activeRoleEntry, locale, session.previewMode)

  const headerTitle = activeSection === activeRoleSection ? workspaceTitle : messages[activeSection]
  const canReturnToInpatientWard = session.actor.roleCode === 'inpatient-doctor'
    && activeSection === 'inpatient'
    && inpatientActiveAdmissionId !== null

  // Record per-space last URL and recent visits (Multica space-memory pattern)
  useEffect(() => {
    const pathname = activeSection === 'diseaseGovernance'
      ? '/governance/disease-packs'
      : (typeof window !== 'undefined' ? window.location.pathname : clinicalHomePath)
    recordVisit({
      path: pathname,
      space: activeSpace,
      labelZh: headerTitle,
      labelEn: headerTitle,
      recordSpaceLastUrl: activeSection !== 'diseaseGovernance',
    })
  }, [activeSection, activeSpace, clinicalHomePath, headerTitle, recordVisit])

  const handleNavigate = useCallback((path: string, anchor?: string) => {
    if (onJumpToSettingsAnchor) {
      onJumpToSettingsAnchor(path, anchor)
    } else {
      void navigate({ to: path })
    }
  }, [navigate, onJumpToSettingsAnchor])

  const handleBackToApp = useCallback(() => {
    if (lastNonSettingsPath !== null) {
      handleNavigate(lastNonSettingsPath)
      return
    }
    if (onOpenClinicalWorkbench !== undefined) {
      onOpenClinicalWorkbench()
      return
    }
    handleNavigate(clinicalHomePath)
  }, [clinicalHomePath, handleNavigate, lastNonSettingsPath, onOpenClinicalWorkbench])

  const handleSelectSpace = useCallback((space: AppSpaceId) => {
    if (space === 'clinical' && onOpenClinicalWorkbench !== undefined) {
      onOpenClinicalWorkbench()
      return
    }
    const home =
      space === 'clinical'
        ? clinicalHomePath
        : space === 'chat'
          ? '/chat'
          : space === 'agents'
            ? '/agents'
            : space === 'research'
              ? '/research'
              : '/settings'
    // Clicking another space restores its last visited path; clicking active space returns to its home.
    const target = space === activeSpace ? home : (spaceLastUrls[space] ?? home)
    handleNavigate(target)
  }, [activeSpace, clinicalHomePath, handleNavigate, onOpenClinicalWorkbench, spaceLastUrls])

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
            onClick={handleBackToApp}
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
        {showDepartmentSwitcher ? (
          <Button
            aria-label={needsDepartmentSelection
              ? (zh ? '尚未选择科室，点击选择登录科室' : 'No department selected, click to choose')
              : (zh ? `当前科室：${activeDepartmentLabel}，点击切换科室` : `Department: ${activeDepartmentLabel}, click to switch`)}
            className="h-7 shrink-0 gap-1.5 rounded-md border-info/30 bg-info/10 px-2.5 text-xs font-semibold text-info hover:bg-info/15"
            data-cm="header-department-switcher"
            disabled={roleChangePending}
            onClick={() => onOpenDepartmentPortal?.()}
            size="sm"
            type="button"
            variant="outline"
          >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-info" />
            <span className="max-w-44 truncate">{activeDepartmentLabel}</span>
            <ChevronDownIcon aria-hidden="true" className="size-3 opacity-70" />
          </Button>
        ) : null}
        <h1 data-agent-page-title="" className="min-w-0 max-w-52 shrink-0 truncate text-[0.9375rem] font-semibold">
          {canReturnToInpatientWard ? (
            <Button
              aria-label={zh ? '返回病区全景监护板' : 'Back to ward telemetry board'}
              className="h-7 gap-1 px-1.5 text-[0.9375rem] font-semibold text-foreground hover:bg-muted/70 hover:text-info"
              data-testid="header-back-to-ward-btn"
              size="sm"
              title={zh ? '点击返回病区全景监护板' : 'Back to ward telemetry board'}
              type="button"
              variant="ghost"
              onClick={() => useInpatientCopilotBridgeStore.getState().requestInpatientAction({
                admissionId: '',
                kind: 'return-to-ward',
              })}
            >
              <span className="truncate">{headerTitle}</span>
              <span aria-hidden="true" className="font-normal text-muted-foreground/70">/</span>
            </Button>
          ) : headerTitle}
        </h1>
        <WorkspaceHeaderPatientSlot />
        <WorkspaceHeaderFlowSlot />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {headerExtraActions}
          <WorkspaceHeaderActionsSlot />
          {llmSettings.mockMode ? (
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
          {showAssistantSidebar ? (() => {
            const toggleLabel = locale === 'zh-CN'
              ? (assistantOpen ? '收起临床助手' : '展开临床助手')
              : (assistantOpen ? 'Hide clinician assistant' : 'Show clinician assistant')
            const tooltipDescription = locale === 'zh-CN'
              ? '点击展开或收起右侧临床助手与智能建议侧栏'
              : 'Toggle the right Clinician Assistant & Smart Suggestions sidebar'
            const pendingCount = suggestionHeaderStatus.pendingSuggestionCount
            const approvalCount = suggestionHeaderStatus.pendingApprovalCount
            const isBusy = assistantRunning || ambientSyncing
            const showAutoSwitch = session.actor.roleCode === 'outpatient-doctor'

            const badgeNode = pendingCount > 0 ? (
              <Badge
                className="h-4 min-w-4 justify-center rounded-full px-1 text-[10px] tabular-nums"
                data-testid="header-assistant-suggestion-count"
                variant="info"
              >
                {pendingCount}
              </Badge>
            ) : approvalCount > 0 ? (
              <Badge
                className="h-4 min-w-4 justify-center rounded-full px-1 text-[10px] tabular-nums"
                data-testid="header-assistant-approval-count"
                variant="warning"
              >
                {approvalCount}
              </Badge>
            ) : null

            if (!showAutoSwitch) {
              const triggerButton = (
                <Button
                  aria-expanded={assistantOpen}
                  aria-label={toggleLabel}
                  className={assistantOpen
                    ? 'relative h-7 shrink-0 gap-1.5 rounded-md border-info/40 bg-info/10 px-2.5 text-xs font-medium text-info hover:bg-info/15 hover:text-info'
                    : 'relative h-7 shrink-0 gap-1.5 rounded-md px-2.5 text-xs font-medium text-foreground'}
                  data-cm="header-assistant-trigger"
                  onClick={() => setAssistantOpen(open => !open)}
                  size="sm"
                  title={toggleLabel}
                  type="button"
                  variant="outline"
                >
                  {isBusy ? (
                    <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-info" />
                  ) : (
                    <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                  )}
                  <span className="hidden @min-[540px]/workspace-header:inline">
                    {locale === 'zh-CN' ? '临床助手' : 'Assistant'}
                  </span>
                  {badgeNode}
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
            }

            const autoActiveVisual = ambientEnabled || ambientSyncing
            const autoLabel = ambientEnabled
              ? (locale === 'zh-CN' ? '关闭自动建议与记录' : 'Disable auto-suggestions and ambient charting')
              : (locale === 'zh-CN' ? '开启自动建议与记录' : 'Enable auto-suggestions and ambient charting')
            const autoTooltip = locale === 'zh-CN'
              ? '开启：问诊与 6 大临床节点自动推演并预填草稿（保护手改、不自动签署）；关闭：暂停后台自动推演与自动写入，仅保留手动生成'
              : 'On: auto-drafts EMR updates and advances suggestions at clinical milestones (protects manual edits); Off: pauses background triggers and auto-staging'

            const leftTriggerButton = (
              <Button
                aria-expanded={assistantOpen}
                aria-label={toggleLabel}
                className={assistantOpen
                  ? 'relative h-full shrink-0 gap-1.5 rounded-none border-0 bg-info/10 px-2.5 text-xs font-medium text-info hover:bg-info/15 hover:text-info'
                  : 'relative h-full shrink-0 gap-1.5 rounded-none border-0 px-2.5 text-xs font-medium text-foreground hover:bg-muted'}
                data-cm="header-assistant-trigger"
                onClick={() => setAssistantOpen(open => !open)}
                size="sm"
                title={toggleLabel}
                type="button"
                variant="ghost"
              >
                {isBusy ? (
                  <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-info" />
                ) : (
                  <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                )}
                <span className="hidden @min-[540px]/workspace-header:inline">
                  {locale === 'zh-CN' ? '临床助手' : 'Assistant'}
                </span>
                {badgeNode}
              </Button>
            )

            const autoSwitchButton = (
              <Button
                aria-checked={ambientEnabled}
                aria-label={autoLabel}
                className="h-full shrink-0 gap-1.5 rounded-none border-0 px-2 text-xs font-medium hover:bg-muted"
                data-ambient-active={ambientSyncing ? 'true' : 'false'}
                data-ambient-enabled={ambientEnabled ? 'true' : 'false'}
                data-testid="assistant-ambient-toggle"
                onClick={() => {
                  const next = !ambientEnabled
                  setAmbientEnabled(next)
                  toast.add({
                    type: 'info',
                    title: next
                      ? (locale === 'zh-CN' ? '已开启自动建议与自动预填草稿' : 'Auto-suggestions & draft prefill enabled')
                      : (locale === 'zh-CN' ? '已暂停自动建议与自动预填草稿' : 'Auto-suggestions & draft prefill paused'),
                  })
                }}
                role="switch"
                size="sm"
                title={autoTooltip}
                type="button"
                variant="ghost"
              >
                <span
                  className={autoActiveVisual
                    ? 'hidden text-xs font-medium text-info @min-[680px]/workspace-header:inline'
                    : 'hidden text-xs font-medium text-muted-foreground @min-[680px]/workspace-header:inline'}
                >
                  {ambientSyncing
                    ? (locale === 'zh-CN' ? '推演中' : 'Syncing')
                    : (locale === 'zh-CN' ? '自动' : 'Auto')}
                </span>
                <span
                  aria-hidden="true"
                  className={autoActiveVisual
                    ? 'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full bg-info transition-colors'
                    : 'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full bg-foreground/25 transition-colors'}
                >
                  <span
                    className={autoActiveVisual
                      ? 'inline-block size-3 translate-x-3.5 rounded-full bg-card shadow-xs transition-transform'
                      : 'inline-block size-3 translate-x-0.5 rounded-full bg-card shadow-xs transition-transform'}
                  />
                </span>
              </Button>
            )

            return (
              <div
                className={assistantOpen || ambientSyncing
                  ? 'inline-flex h-7 shrink-0 items-stretch overflow-hidden rounded-md border border-info/40 bg-card transition-colors'
                  : 'inline-flex h-7 shrink-0 items-stretch overflow-hidden rounded-md border border-border bg-card transition-colors'}
                data-cm="header-assistant-capsule"
              >
                <Tooltip>
                  <TooltipTrigger render={leftTriggerButton} />
                  <TooltipContent side="bottom">
                    <span>{tooltipDescription}</span>
                  </TooltipContent>
                </Tooltip>
                <span aria-hidden="true" className="w-px self-stretch bg-border" />
                <Tooltip>
                  <TooltipTrigger render={autoSwitchButton} />
                  <TooltipContent side="bottom">
                    <span>{autoTooltip}</span>
                  </TooltipContent>
                </Tooltip>
              </div>
            )
          })() : null}
          <StandaloneDisplayButton locale={locale} />
        </div>
      </header>
      <div
        className={settingsMode
          ? 'flex min-h-0 flex-1 flex-col overflow-y-auto bg-background outline-none'
          : 'flex min-h-0 flex-1 flex-col overflow-hidden bg-background outline-none'}
        data-clinmesh-workspace-panel=""
        tabIndex={-1}
      >
        {clinicalMode && workingRoles.length > 1 && activeSection !== 'inpatient' && !showDepartmentSwitcher ? (
          <FieldSet className="shrink-0 border-b p-3" disabled={roleChangePending}>
            <FieldGroup className="max-w-sm">
              <Field>
                <FieldLabel htmlFor="workspace-working-location">{messages.workingLocation}</FieldLabel>
                <WorkspaceSelect
                  id="workspace-working-location"
                  items={workingRoles.map(role => ({ value: role.id, label: clinicalDisplayName(role.locationName ?? role.locationId) }))}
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
      onOpenClinicalWorkbench={onOpenClinicalWorkbench}
      onToggleAssistant={showAssistantSidebar ? () => setAssistantOpen(open => !open) : undefined}
      open={commandOpen}
    />
  )

  const compactNavSheet = (
    <CompactSpaceSheet
      activeSpace={activeSpace}
      governanceActive={activeSection === 'diseaseGovernance'}
      locale={locale}
      onOpenChange={setMobileNavOpen}
      onOpenCommandPalette={() => setCommandOpen(true)}
      onOpenGovernance={onOpenGovernance}
      onSelectSpace={handleSelectSpace}
      open={mobileNavOpen}
    />
  )

  const renderRailUserMenu = ({ expanded }: { expanded: boolean }) => (
    <UserMenu
      expanded={expanded}
      locale={locale}
      messages={messages}
      needsDepartmentSelection={needsDepartmentSelection}
      onOpenClinicalWorkbench={onOpenClinicalWorkbench}
      onRoleChange={onRoleChange}
      onSelectSpace={handleSelectSpace}
      onSignOut={onSignOut}
      onThemeChange={onThemeChange}
      roleChangePending={roleChangePending}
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
              governanceActive={activeSection === 'diseaseGovernance'}
              locale={locale}
              onOpenCommandPalette={() => setCommandOpen(true)}
              onOpenGovernance={onOpenGovernance}
              onSelectSpace={handleSelectSpace}
              renderUserMenu={renderRailUserMenu}
            />
            <div
              className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background md:my-1.5 md:mr-1.5 md:rounded-xl md:border md:border-border/80 md:shadow-2xs"
              data-cm="app-shell-card"
            >
              <NavigationProgress sectionKey={activeSection} />
              <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                {clinicalMode ? (
                  <SectionErrorBoundary locale={locale} resetKey={activeSection} variant="silent">
                    <AgentPresenceOverlay locale={locale} />
                  </SectionErrorBoundary>
                ) : null}
                {content}
              </main>
              {showAssistantSidebar ? (
                <SectionErrorBoundary
                  agentHidden
                  className={assistantOpen ? 'w-80 shrink-0 border-l bg-card' : undefined}
                  locale={locale}
                  onDismiss={() => setAssistantOpen(false)}
                  resetKey={`${assistantOpen}:${activeSection}:${session.actor.practitionerRoleId ?? session.actor.roleCode}`}
                  sectionLabel={zh ? '临床助手侧栏' : 'Clinician Assistant'}
                  testId="assistant-sidebar-error-boundary"
                  variant={assistantOpen ? 'panel' : 'silent'}
                >
                  <ClinicianAssistantSidebar
                    locale={locale}
                    onCollapse={() => setAssistantOpen(false)}
                    onExpand={() => setAssistantOpen(true)}
                    onRunningChange={setAssistantRunning}
                    open={assistantOpen}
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
            governanceActive={false}
            locale={locale}
            onOpenCommandPalette={() => setCommandOpen(true)}
            onOpenGovernance={onOpenGovernance}
            onSelectSpace={handleSelectSpace}
            renderUserMenu={renderRailUserMenu}
          />
          <div
            className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background md:my-1.5 md:mr-1.5 md:rounded-xl md:border md:border-border/80 md:shadow-2xs"
            data-cm="app-shell-card"
          >
            <NavigationProgress sectionKey={activeSection} />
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
                  onClick={handleBackToApp}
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
                <SettingsSidebarSearch locale={locale} onSelect={handleNavigate} />
                <nav aria-label={messages.settingsNavigation}>
                  <SidebarGroup>
                    <SidebarGroupLabel>{messages.settings}</SidebarGroupLabel>
                    <SidebarGroupContent>
                      <SidebarMenu>
                        {settingsRoutes.filter(item => !DEVELOPER_SETTINGS_KEYS.has(item.key)).map(item => (
                          <SidebarMenuItem key={item.key}>
                            <SidebarMenuButton
                              aria-current={item.key === activeSection ? 'page' : undefined}
                              isActive={item.key === activeSection}
                              render={<Link to={item.path} />}
                              tooltip={messages[item.key]}
                            >
                              <item.icon aria-hidden="true" />
                              <span>{messages[item.key]}</span>
                            </SidebarMenuButton>
                          </SidebarMenuItem>
                        ))}
                      </SidebarMenu>
                    </SidebarGroupContent>
                  </SidebarGroup>
                  <SidebarGroup>
                    <SidebarGroupLabel>{messages.developer}</SidebarGroupLabel>
                    <SidebarGroupContent>
                      <SidebarMenu>
                        {settingsRoutes.filter(item => DEVELOPER_SETTINGS_KEYS.has(item.key)).map(item => (
                          <SidebarMenuItem key={item.key}>
                            <SidebarMenuButton
                              aria-current={item.key === activeSection ? 'page' : undefined}
                              isActive={item.key === activeSection}
                              render={<Link to={item.path} />}
                              tooltip={messages[item.key]}
                            >
                              <item.icon aria-hidden="true" />
                              <span>{messages[item.key]}</span>
                            </SidebarMenuButton>
                          </SidebarMenuItem>
                        ))}
                      </SidebarMenu>
                    </SidebarGroupContent>
                  </SidebarGroup>
                </nav>
              </SidebarContent>
              <SidebarFooter className="border-t pt-2">
                <Button
                  className="h-8 w-full justify-between px-2 text-xs text-muted-foreground"
                  onClick={() => setCommandOpen(true)}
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
