import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { createContext, useContext, type ReactNode } from 'react'
import { create } from 'zustand'
import type { WorkspaceLocale } from './workspace-i18n.ts'
import type { SessionContext } from '@clinmesh/contracts/his'
import { WorkspaceSelect } from './workspace-select.tsx'

type WorkspaceMode = 'outpatient' | 'inpatient'
type WorkspaceModePresentation = 'tabs' | 'select'

interface WorkspaceModeState {
  modes: Record<string, WorkspaceMode>
  setMode(scope: string, mode: WorkspaceMode): void
}

const useWorkspaceModeStore = create<WorkspaceModeState>(set => ({
  modes: {},
  setMode: (scope, mode) => set(state => ({ modes: { ...state.modes, [scope]: mode } })),
}))

export function workspaceModeScope(session: SessionContext): string {
  return JSON.stringify([session.user.id, session.actor.actorId, session.actor.workspaceId, session.actor.epoch, session.actor.practitionerRoleId])
}

export function useWorkspaceMode(scope: string): WorkspaceMode {
  return useWorkspaceModeStore(state => state.modes[scope] ?? 'outpatient')
}

export function setWorkspaceMode(scope: string, mode: WorkspaceMode): void {
  useWorkspaceModeStore.getState().setMode(scope, mode)
}

const WorkspaceModeContext = createContext<{
  allowInpatient: boolean
  locale: WorkspaceLocale
  mode: WorkspaceMode
  presentation: WorkspaceModePresentation
  onChange(mode: WorkspaceMode): void
} | null>(null)

export function WorkspaceModeProvider({ allowInpatient = true, children, locale, presentation = 'tabs', scope }: {
  allowInpatient?: boolean
  children: (mode: WorkspaceMode) => ReactNode
  locale: WorkspaceLocale
  presentation?: WorkspaceModePresentation
  scope: string
}): React.JSX.Element {
  const rawMode = useWorkspaceMode(scope)
  const mode: WorkspaceMode = allowInpatient ? rawMode : 'outpatient'
  const setMode = useWorkspaceModeStore(state => state.setMode)
  return <WorkspaceModeContext.Provider value={{
    allowInpatient,
    locale,
    mode,
    presentation,
    onChange: value => {
      if (!allowInpatient && value === 'inpatient') return
      setMode(scope, value)
    },
  }}>
    {children(mode)}
  </WorkspaceModeContext.Provider>
}

export function WorkspaceModeSwitch({ presentation }: { presentation?: WorkspaceModePresentation } = {}): React.JSX.Element | null {
  const context = useContext(WorkspaceModeContext)
  if (context === null || !context.allowInpatient) return null
  const zh = context.locale === 'zh-CN'
  if ((presentation ?? context.presentation) === 'select') return <WorkspaceSelect id="workspace-mode-filter" ariaLabel={zh ? '门诊与住院' : 'Outpatient and inpatient'} value={context.mode}
    items={[{ value: 'outpatient', label: zh ? '门诊' : 'Outpatient' }, { value: 'inpatient', label: zh ? '住院' : 'Inpatient' }]}
    onValueChange={mode => { if (mode === 'outpatient' || mode === 'inpatient') context.onChange(mode) }} />
  return <ToggleGroup aria-label={zh ? '门诊与住院' : 'Outpatient and inpatient'} className="w-full" data-view-switch="" size="sm" spacing={0} value={[context.mode]} variant="outline"
    onValueChange={values => {
      const mode = values[0]
      if (mode === 'outpatient' || mode === 'inpatient') context.onChange(mode)
    }}>
    <ToggleGroupItem className="flex-1" value="outpatient">{zh ? '门诊' : 'Outpatient'}</ToggleGroupItem>
    <ToggleGroupItem className="flex-1" value="inpatient">{zh ? '住院' : 'Inpatient'}</ToggleGroupItem>
  </ToggleGroup>
}
