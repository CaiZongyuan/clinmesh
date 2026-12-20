import type { RemoteDistributionPluginModule } from '../../shell/plugin-contracts.ts'
import { ArtifactRemotesSettingsPage } from './artifact-remotes-settings-page.tsx'

export const remoteDistributionPlugin: RemoteDistributionPluginModule = {
  ArtifactRemotesSettingsPage,
}

export default remoteDistributionPlugin
