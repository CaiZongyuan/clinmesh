import { lazy, Suspense } from 'react'
import type { SessionContext } from '@clinmesh/contracts/his'
import { ModulesAndPacksSettingsPage } from '../data-governance/index.ts'
import { AgentWriteApprovalSettingsPage } from './agent-write-approval-settings-page.tsx'
import { AppearanceSettingsPage } from './appearance-settings-page.tsx'
import { ModelUsageWorkspace } from './model-usage-workspace.tsx'
import { ModelsSettingsPage } from './models-settings-page.tsx'
import { StaffAccountsSettingsPage } from './staff-accounts-settings-page.tsx'
import type { FontSizePreference } from '../../shell/preferences.ts'
import {
  ArtifactRemotesSettingsSlot,
  CollaborationCanvasSettingsSlot,
} from '../../shell/plugin-registry.tsx'
import { ShortcutsSettingsPage } from './shortcuts-settings-page.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { SettingsSection, WorkspaceTheme } from '../../shell/routes.ts'

const LazyDevComponentCatalog = import.meta.env.DEV
  ? lazy(() => import('./component-catalog.tsx').then(mod => ({ default: mod.ComponentCatalog })))
  : null

const LazyDevReflectionsSettingsPage = import.meta.env.DEV
  ? lazy(() => import('./dev-reflections-settings-page.tsx').then(mod => ({ default: mod.DevReflectionsSettingsPage })))
  : null

interface SettingsWorkspaceProps {
  activeSection: SettingsSection
  session: SessionContext
  fontSize: FontSizePreference
  locale: WorkspaceLocale
  highlightAnchor?: string | null
  onFontSizeChange: (fontSize: FontSizePreference) => void
  onLocaleChange: (locale: WorkspaceLocale) => void
  onThemeChange: (theme: WorkspaceTheme) => void
  theme: WorkspaceTheme
}

export function SettingsWorkspace({
  activeSection,
  session,
  locale,
  highlightAnchor,
  onLocaleChange,
}: SettingsWorkspaceProps): React.JSX.Element {
  if (activeSection === 'settingsShortcuts') {
    return <ShortcutsSettingsPage locale={locale} />
  }

  if (activeSection === 'modelsProvider') {
    return <ModelsSettingsPage locale={locale} session={session} />
  }

  if (activeSection === 'modelUsage') {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <ModelUsageWorkspace
          key={`${session.actor.workspaceId}:${session.actor.epoch}:${session.actor.practitionerRoleId}`}
          locale={locale}
          session={session}
        />
      </div>
    )
  }

  if (activeSection === 'modulesAndPacks') {
    return <ModulesAndPacksSettingsPage locale={locale} session={session} />
  }

  if (activeSection === 'agentWriteApproval') {
    return <AgentWriteApprovalSettingsPage locale={locale} session={session} />
  }

  if (activeSection === 'staffAccounts') {
    return <StaffAccountsSettingsPage locale={locale} session={session} />
  }

  if (activeSection === 'artifactRemotes') {
    return <ArtifactRemotesSettingsSlot locale={locale} session={session} />
  }

  if (import.meta.env.DEV && LazyDevComponentCatalog !== null && activeSection === 'uiComponents') {
    return (
      <Suspense fallback={null}>
        <LazyDevComponentCatalog embedded locale={locale} />
      </Suspense>
    )
  }

  if (import.meta.env.DEV && LazyDevReflectionsSettingsPage !== null && activeSection === 'devReflections') {
    return (
      <Suspense fallback={null}>
        <LazyDevReflectionsSettingsPage locale={locale} />
      </Suspense>
    )
  }

  if (activeSection === 'openArtifactStudio') {
    return <CollaborationCanvasSettingsSlot locale={locale} />
  }

  return (
    <AppearanceSettingsPage
      highlightAnchor={highlightAnchor ?? null}
      locale={locale}
      onLocaleChange={onLocaleChange}
    />
  )
}
