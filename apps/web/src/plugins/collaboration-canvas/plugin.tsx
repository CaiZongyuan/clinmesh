import type { CollaborationCanvasPluginModule } from '../../shell/plugin-contracts.ts'
import {
  dismissOpenArtifactWake,
  getOpenArtifactStatus,
  openOpenArtifact,
  subscribeOpenArtifactEvents,
} from './open-artifact-api.ts'
import { OpenArtifactCard } from './open-artifact-card.tsx'
import { OpenArtifactFrame } from './open-artifact-frame.tsx'
import { OpenArtifactSettingsPage } from './open-artifact-settings-page.tsx'
import { PersonalAgentCanvasTab } from './personal-agent-canvas-tab.tsx'

export const collaborationCanvasPlugin: CollaborationCanvasPluginModule = {
  OpenArtifactCard,
  OpenArtifactFrame,
  OpenArtifactSettingsPage,
  PersonalAgentCanvasTab,
  getOpenArtifactStatus,
  openOpenArtifact,
  dismissOpenArtifactWake,
  subscribeOpenArtifactEvents,
}

export default collaborationCanvasPlugin
