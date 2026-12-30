import type { SessionContext } from '@clinmesh/contracts/his'
import { CommandDialog } from '@clinmesh/ui/components/command-dialog'
import { useShortcut } from '@clinmesh/ui/hooks/use-shortcuts'
import { useAppearance } from './appearance-context.tsx'
import { lazyWorkspace } from './lazy-workspace.tsx'
import { isSpaceEnabled, useActiveEnabledModules, useModuleAvailabilityStore } from './module-availability.ts'
import { usePluginRegistry } from './plugin-registry.tsx'
import type { WorkspaceLocale } from './workspace-i18n.ts'

const CommandPaletteContent = lazyWorkspace(() => import('./command-palette-content.tsx'))

export interface CommandPaletteProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  locale: WorkspaceLocale
  session?: Pick<SessionContext, 'enabledModules'> & Partial<Pick<SessionContext, 'actor' | 'demoProfile'>> | null | undefined
  clinicalHomePath: string
  onNavigate: (path: string, anchor?: string) => void
  onToggleAssistant?: (() => void) | undefined
}

export function GlobalCommandPalette({
  open,
  onOpenChange,
  locale,
  session,
  clinicalHomePath,
  onNavigate,
  onToggleAssistant,
}: CommandPaletteProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const registry = usePluginRegistry()
  const lakehouseEnabled = registry.isEnabled('lakehouse')
  const medicalSpatialEnabled = registry.isEnabled('medical-spatial')
  const enabledModules = useActiveEnabledModules(session)
  const runtimeDisabled = useModuleAvailabilityStore(state => state.disabledModules)
  const chatEnabled = isSpaceEnabled('chat', enabledModules, runtimeDisabled)
  const agentsEnabled = isSpaceEnabled('agents', enabledModules, runtimeDisabled)
  const researchEnabled = lakehouseEnabled && isSpaceEnabled('research', enabledModules, runtimeDisabled)
  const imagingEnabled = medicalSpatialEnabled && isSpaceEnabled('imaging', enabledModules, runtimeDisabled)
  const { appearance, resolvedColorMode, setRailMode, setColorMode, stopThemePreview } = useAppearance()
  const closePalette = () => {
    stopThemePreview()
    onOpenChange(false)
  }

  // Global safe navigation shortcuts (NEVER bound to clinical data-agent-confirm commits)
  useShortcut('mod+k', event => {
    event.preventDefault()
    if (open) closePalette()
    else onOpenChange(true)
  }, { allowInInput: true })

  useShortcut('mod+b', event => {
    event.preventDefault()
    setRailMode(appearance.railMode === 'expanded' ? 'rail' : 'expanded')
  })

  useShortcut('mod+,', event => {
    event.preventDefault()
    onNavigate('/settings')
  })

  useShortcut('mod+shift+l', event => {
    event.preventDefault()
    setColorMode(resolvedColorMode === 'dark' ? 'light' : 'dark')
  })

  useShortcut('mod+.', event => {
    if (!onToggleAssistant) return
    event.preventDefault()
    onToggleAssistant()
  })

  useShortcut('alt+1', event => {
    event.preventDefault()
    onNavigate(clinicalHomePath)
  })
  useShortcut('alt+2', event => {
    if (!chatEnabled) return
    event.preventDefault()
    onNavigate('/chat')
  })
  useShortcut('alt+3', event => {
    if (!agentsEnabled) return
    event.preventDefault()
    onNavigate('/agents')
  })
  useShortcut('alt+4', event => {
    if (!researchEnabled) return
    event.preventDefault()
    onNavigate('/research')
  })
  useShortcut('alt+5', event => {
    if (!imagingEnabled) return
    event.preventDefault()
    onNavigate('/imaging')
  })

  return (
    <CommandDialog
      onOpenChange={next => {
        if (!next) closePalette()
        else onOpenChange(true)
      }}
      open={open}
      title={zh ? '全局命令面板' : 'Command Palette'}
    >
      {open ? (
        <CommandPaletteContent
          agentsEnabled={agentsEnabled}
          chatEnabled={chatEnabled}
          clinicalHomePath={clinicalHomePath}
          closePalette={closePalette}
          imagingEnabled={imagingEnabled}
          locale={locale}
          onNavigate={onNavigate}
          researchEnabled={researchEnabled}
          session={session}
        />
      ) : null}
    </CommandDialog>
  )
}
