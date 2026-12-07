import type { SessionContext } from '@clinmesh/contracts/his'
import {
  ArtifactRemotesSettingsPage,
  ModulesAndPacksSettingsPage,
} from '../data-governance/index.ts'
import { AppearanceSettingsPage } from './appearance-settings-page.tsx'
import { ComponentCatalog } from './component-catalog.tsx'
import { DevReflectionsSettingsPage } from './dev-reflections-settings-page.tsx'
import { ModelUsageWorkspace } from './model-usage-workspace.tsx'
import { ModelsSettingsPage } from './models-settings-page.tsx'
import { OpenArtifactSettingsPage } from './open-artifact-settings-page.tsx'
import { RemindersSettingsPage } from './reminders-settings-page.tsx'
import { SearchSourcesSettingsPage } from './search-sources-settings-page.tsx'
import type { FontSizePreference } from '../../shell/preferences.ts'
import { ShortcutsSettingsPage } from './shortcuts-settings-page.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { SettingsSection, WorkspaceTheme } from '../../shell/routes.ts'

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

  if (activeSection === 'searchSources') {
    return <SearchSourcesSettingsPage locale={locale} session={session} />
  }

  if (activeSection === 'remindersAndBriefs') {
    return <RemindersSettingsPage locale={locale} session={session} />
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

  if (activeSection === 'artifactRemotes') {
    return <ArtifactRemotesSettingsPage locale={locale} session={session} />
  }

  if (activeSection === 'uiComponents') {
    return <ComponentCatalog embedded locale={locale} />
  }

  if (activeSection === 'devReflections') {
    return <DevReflectionsSettingsPage locale={locale} />
  }

  if (activeSection === 'openArtifactStudio') {
    return <OpenArtifactSettingsPage locale={locale} />
  }

  return (
    <AppearanceSettingsPage
      highlightAnchor={highlightAnchor ?? null}
      locale={locale}
      onLocaleChange={onLocaleChange}
    />
  )
}
