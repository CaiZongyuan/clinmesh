import type { AppSpaceId } from '@clinmesh/ui/appearance'
import { Button } from '@clinmesh/ui/components/button'
import { Kbd } from '@clinmesh/ui/components/kbd'
import { Tooltip, TooltipContent, TooltipTrigger } from '@clinmesh/ui/components/tooltip'
import {
  BotIcon,
  MessageSquareIcon,
  MicroscopeIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  StethoscopeIcon,
} from 'lucide-react'
import clinmeshMarkUrl from '../assets/clinmesh-mark.webp'
import { useAppearance } from './appearance-context.tsx'
import { useAssistantUxPreferences } from '../features/assistant/index.ts'
import type { WorkspaceLocale } from './workspace-i18n.ts'

interface RailItemDef {
  id: AppSpaceId
  shortZh: string
  shortEn: string
  fullZh: string
  fullEn: string
  shortcut: string
  icon: typeof StethoscopeIcon
}

const MAIN_SPACE_ITEMS: readonly RailItemDef[] = [
  {
    id: 'clinical',
    shortZh: '工作台',
    shortEn: 'Clinic',
    fullZh: '临床工作台',
    fullEn: 'Clinical Workbench',
    shortcut: 'Alt+1',
    icon: StethoscopeIcon,
  },
  {
    id: 'chat',
    shortZh: '聊天',
    shortEn: 'Chat',
    fullZh: '全屏聊天',
    fullEn: 'Chat',
    shortcut: 'Alt+2',
    icon: MessageSquareIcon,
  },
  {
    id: 'agents',
    shortZh: '智能体',
    shortEn: 'Agents',
    fullZh: '个人智能体',
    fullEn: 'Personal Agents',
    shortcut: 'Alt+3',
    icon: BotIcon,
  },
  {
    id: 'research',
    shortZh: '科研',
    shortEn: 'Lab',
    fullZh: '临床科研',
    fullEn: 'Research',
    shortcut: 'Alt+4',
    icon: MicroscopeIcon,
  },
]

export function AppRail({
  activeSpace,
  locale,
  assistantRunning = false,
  governanceActive = false,
  onOpenGovernance,
  onSelectSpace,
  onOpenCommandPalette,
  renderUserMenu,
}: {
  activeSpace: AppSpaceId
  locale: WorkspaceLocale
  assistantRunning?: boolean
  governanceActive?: boolean
  onOpenGovernance?: (() => void) | undefined
  onSelectSpace: (space: AppSpaceId) => void
  onOpenCommandPalette: () => void
  renderUserMenu?: ((options: { expanded: boolean }) => React.ReactNode) | undefined
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const assistantUx = useAssistantUxPreferences()
  const {
    appearance,
    safeMode,
    setRailMode,
    exitSafeMode,
  } = useAppearance()

  if (appearance.railMode === 'hidden') return null

  const expanded = appearance.railMode === 'expanded'

  return (
    <nav
      aria-label={zh ? '应用顶层空间导航' : 'Primary space navigation'}
      className={expanded
        ? 'hidden h-svh w-52 shrink-0 flex-col bg-app-shell px-2.5 py-2 select-none md:flex'
        : 'hidden h-svh w-[60px] shrink-0 flex-col items-center bg-app-shell px-1.5 py-2 select-none md:flex'}
      data-cm="app-rail"
      data-rail-mode={appearance.railMode}
    >
      {/* Brand mark integrated with expand/collapse rail toggle */}
      {expanded ? (
        <div className="mb-2 flex h-9 w-full items-center">
          <Button
            aria-label={zh ? '收起左侧主导航栏' : 'Collapse left sidebar'}
            className="group h-9 w-full justify-start gap-2.5 rounded-md px-1 text-left transition-colors hover:bg-card/60"
            data-cm="brand-mark"
            onClick={() => setRailMode('rail')}
            size="sm"
            title={zh ? '收起左侧栏 (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)'}
            type="button"
            variant="ghost"
          >
            <span className="relative flex size-8 shrink-0 items-center justify-center rounded-md border bg-card p-1 transition-colors group-hover:bg-accent">
              <img
                alt="ClinMesh"
                className="size-6 object-contain transition-opacity duration-150 group-hover:opacity-0 group-focus-visible:opacity-0"
                src={clinmeshMarkUrl}
              />
              <PanelLeftCloseIcon
                aria-hidden="true"
                className="pointer-events-none absolute size-4 text-foreground opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
              />
            </span>
            <span className="min-w-0 leading-tight">
              <span className="block truncate text-sm font-semibold text-foreground" data-cm="brand-wordmark">ClinMesh</span>
              <span className="block truncate text-[11px] font-normal text-muted-foreground">
                {zh ? '医疗智能体平台' : 'Clinical Agent HIS'}
              </span>
            </span>
          </Button>
        </div>
      ) : (
        <div className="mb-2 flex h-9 w-full items-center justify-center">
          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  aria-label={zh ? '展开左侧主导航栏' : 'Expand left sidebar'}
                  className="group relative flex size-8 shrink-0 items-center justify-center rounded-md border bg-card p-1 transition-colors hover:bg-accent"
                  data-cm="brand-mark"
                  onClick={() => setRailMode('expanded')}
                  size="icon"
                  type="button"
                  variant="ghost"
                />
              )}
            >
              <img
                alt="ClinMesh"
                className="size-6 object-contain transition-opacity duration-150 group-hover:opacity-0 group-focus-visible:opacity-0"
                src={clinmeshMarkUrl}
              />
              <PanelLeftOpenIcon
                aria-hidden="true"
                className="pointer-events-none absolute size-4 text-foreground opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
              />
            </TooltipTrigger>
            <TooltipContent side="right">
              <span>{zh ? '展开左侧栏' : 'Expand sidebar'}</span>
              <span className="ml-2 font-mono text-[10px] opacity-75">Ctrl+B</span>
            </TooltipContent>
          </Tooltip>
        </div>
      )}

      {/* Command Palette Trigger (Ctrl+K) */}
      <div className={expanded ? 'mb-2.5 w-full' : 'mb-2.5 flex w-full justify-center'}>
        <Button
          aria-label={zh ? '打开命令面板 (Ctrl+K)' : 'Open Command Palette (Ctrl+K)'}
          className={expanded ? 'h-8 w-full justify-start gap-2 bg-card px-2.5 text-muted-foreground transition-colors' : 'size-10 bg-card text-muted-foreground transition-colors'}
          onClick={onOpenCommandPalette}
          size={expanded ? 'sm' : 'icon'}
          title={zh ? '命令面板 (Ctrl+K)' : 'Command Palette (Ctrl+K)'}
          type="button"
          variant="outline"
        >
          <SearchIcon aria-hidden="true" className="size-4 shrink-0" />
          {expanded ? (
            <>
              <span className="truncate text-xs">{zh ? '搜索或跳转…' : 'Search or jump…'}</span>
              <Kbd className="ml-auto">Ctrl K</Kbd>
            </>
          ) : null}
        </Button>
      </div>

      {expanded ? (
        <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">
          {zh ? '工作空间' : 'Spaces'}
        </div>
      ) : null}

      {/* Main 4 Top-Level Spaces */}
      <div className={expanded ? 'flex w-full flex-col gap-1' : 'flex w-full flex-col items-center gap-1'}>
        {MAIN_SPACE_ITEMS.map(item => {
          const active = activeSpace === item.id && !(item.id === 'clinical' && governanceActive)
          const fullLabel = zh ? item.fullZh : item.fullEn
          const shortLabel = zh ? item.shortZh : item.shortEn
          const Icon = item.icon

          const showDot = assistantRunning && item.id === 'clinical' && (activeSpace !== 'clinical' || governanceActive)

          const button = (
            <Button
              aria-current={active ? 'page' : undefined}
              aria-label={fullLabel}
              className={expanded
                ? (active
                    ? 'relative h-9 w-full justify-start gap-2.5 bg-card px-2.5 font-medium text-foreground shadow-2xs ring-1 ring-border transition-colors'
                    : 'relative h-9 w-full justify-start gap-2.5 px-2.5 font-normal text-muted-foreground transition-colors hover:bg-card/60 hover:text-foreground')
                : (active
                    ? 'relative h-12 w-12 flex-col gap-0.5 rounded-lg bg-card p-1 text-info shadow-2xs ring-1 ring-border transition-colors'
                    : 'relative h-12 w-12 flex-col gap-0.5 rounded-lg p-1 text-muted-foreground transition-colors hover:bg-card/60 hover:text-foreground')}
              data-space={item.id}
              key={item.id}
              onClick={() => onSelectSpace(item.id)}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Icon aria-hidden="true" className={expanded ? 'size-4 shrink-0' : 'size-[18px] shrink-0'} />
              {showDot ? (
                <span
                  aria-hidden="true"
                  className="cm-assistant-running-dot absolute top-1.5 right-1.5 ring-2 ring-app-shell"
                  data-indicator={assistantUx.ongoingIndicator}
                />
              ) : null}
              {expanded ? (
                <>
                  <span className="truncate text-xs">{fullLabel}</span>
                  <span className="ml-auto font-mono text-[10px] text-muted-foreground/80">
                    {item.shortcut}
                  </span>
                </>
              ) : (
                <span className="max-w-full truncate text-[10px] leading-3">{shortLabel}</span>
              )}
            </Button>
          )

          if (expanded) return button
          return (
            <Tooltip key={item.id}>
              <TooltipTrigger render={button} />
              <TooltipContent side="right">
                <span>{fullLabel}</span>
                <span className="ml-2 font-mono text-[10px] opacity-75">{item.shortcut}</span>
              </TooltipContent>
            </Tooltip>
          )
        })}
        {onOpenGovernance !== undefined ? (
          <Button
            aria-current={governanceActive ? 'page' : undefined}
            aria-label={zh ? '专病管理与上线准入' : 'Disease Pack Governance'}
            className={expanded
              ? (governanceActive
                  ? 'h-9 w-full justify-start gap-2.5 bg-card px-2.5 font-medium text-foreground shadow-2xs ring-1 ring-border transition-colors'
                  : 'h-9 w-full justify-start gap-2.5 px-2.5 font-normal text-muted-foreground transition-colors hover:bg-card/60 hover:text-foreground')
              : (governanceActive
                  ? 'h-12 w-12 flex-col gap-0.5 rounded-lg bg-card p-1 text-info shadow-2xs ring-1 ring-border transition-colors'
                  : 'h-12 w-12 flex-col gap-0.5 rounded-lg p-1 text-muted-foreground transition-colors hover:bg-card/60 hover:text-foreground')}
            data-cm="rail-disease-governance"
            onClick={onOpenGovernance}
            size="sm"
            title={zh ? '专病管理与上线准入' : 'Disease Pack Governance'}
            type="button"
            variant="ghost"
          >
            <ShieldCheckIcon aria-hidden="true" className={expanded ? 'size-4 shrink-0' : 'size-[18px] shrink-0'} />
            {expanded ? (
              <span className="truncate text-xs">{zh ? '专病管理' : 'Governance'}</span>
            ) : (
              <span className="max-w-full truncate text-[10px] leading-3">{zh ? '专病管理' : 'Gov'}</span>
            )}
          </Button>
        ) : null}
      </div>

      <div className="flex-1" />

      {/* Footer: Safe Mode recovery (if active) + User Menu */}
      <div className={expanded ? 'flex w-full flex-col gap-1 border-t pt-2' : 'flex w-full flex-col items-center gap-1 border-t pt-2'}>
        {safeMode ? (
          <Button
            aria-label={zh ? '退出主题安全模式' : 'Exit Theme Safe Mode'}
            className={expanded ? 'h-8 w-full justify-start gap-2 px-2.5 text-warning' : 'size-9 text-warning'}
            onClick={exitSafeMode}
            size="sm"
            title={zh ? '当前处于主题安全模式，点击退出' : 'Theme Safe Mode active — click to exit'}
            type="button"
            variant="ghost"
          >
            <ShieldAlertIcon aria-hidden="true" className="size-4 shrink-0" />
            {expanded ? <span className="truncate text-xs">{zh ? '退出安全模式' : 'Exit Safe Mode'}</span> : null}
          </Button>
        ) : null}
        {renderUserMenu?.({ expanded })}
      </div>
    </nav>
  )
}
