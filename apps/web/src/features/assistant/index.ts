import './assistant-panel.css'
export { askAdvice, deferAmbientQuotes, quoteAmbientSegment, requestStageDrafts } from './ambient-quote.ts'
export { SessionRecoveryNotice } from './session-recovery-notice.tsx'
export { agentQueryKeys, isAgentSessionQueryKey, patchSessionSummaryInDetailCache, patchSessionSummaryInLists, removeSessionFromCaches, writeSessionDetailCache, type AgentActorScope } from './agent-query-keys.ts'
export { compactAgentSession, createAgentSession, createClinicianMemory, deleteAgentSession, deleteClinicianMemory, exportAgentSession, forkAgentSession, getAgentCapabilities, getAgentExecutionPolicy, getAgentSession, getLlmProviderCatalog, getLlmProviderStatus, listAgentSessions, listClinicalEntities, listClinicianMemories, mergeNewerSessionDetail, recallQueuedAgentInput, renameAgentSession, resetAgentSession, resolveAgentApproval, retryLatestAgentMessage, searchAgentSessions, sendAgentMessage, stopAgentSession, subscribeAgentSessionEvents, testLlmProvider, updateAgentExecutionPolicy, updateAgentSession, updateClinicianMemory } from './agent-sessions-api.ts'
export { getArtifactDetail, listArtifacts } from './artifact-api.ts'
export { ArtifactCard, artifactKindMeta } from './artifact-card.tsx'
export { exportArtifactToOfflineFile } from './artifact-export.ts'
export { ArtifactPanel, useArtifactPanelWidth } from './artifact-panel.tsx'
export { AssistantCapabilitiesMenu } from './assistant-capabilities-menu.tsx'
export { AssistantComposer, type ComposerSendMode } from './assistant-composer.tsx'
export { AssistantPreferencesMenu } from './assistant-preferences-menu.tsx'
export { AssistantSideChat } from './assistant-side-chat.tsx'
export { playAssistantSoundCue, previewAssistantSoundCue } from './assistant-sound-cues.ts'
export { useActiveTurnId, useCompositorSmoothFollow, useDocumentSleepAttribute } from './assistant-stream-motion.ts'
export { AssistantTurnNav, AssistantTurnView, ClinicianApprovalCard, extractMessagePlainText, groupConversationMessages, PendingUiBridgeBanner, resolveBranchEditPoint, RetryCountdownBanner } from './assistant-turn-components.tsx'
export const loadDevReflectionCard = import.meta.env.DEV
  ? () => import('./dev-reflection-card.tsx').then(mod => ({ default: mod.DevReflectionCard }))
  : null
export const loadDevReflectionsApi = import.meta.env.DEV
  ? () => import('./dev-reflections-api.ts')
  : null
export { type AssistantMessageEnter, type AssistantOngoingIndicator, type AssistantReasoningDisplay, type AssistantSoundCueMode, setReasoningDisplayPreference, setShowLiveThinkingPreference, updateAssistantUxPreferences, useAssistantUxPreferences, useEffectiveReasoningDisplay } from './assistant-ux-storage.ts'
export const loadClinicianAssistantSidebar = () => import('./clinician-assistant-sidebar.tsx').then(mod => ({ default: mod.ClinicianAssistantSidebar }))
export { ContextInspectorOverlay } from './context-inspector-overlay.tsx'
export { GenerativeWidgetCard } from './generative-widget.tsx'
export { formatToolDisplayName } from './tool-display-labels.ts'
export { composeOutgoingAgentMessage, useClinicianChatController, type ClinicianChatController, type ClinicianChatNewSessionScope, type FocusedArtifactContext, type PendingBranchEdit, type ReadyArtifactBlock, type UseClinicianChatControllerOptions } from './use-clinician-chat-controller.ts'
