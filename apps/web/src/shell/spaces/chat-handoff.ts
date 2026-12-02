import { create } from 'zustand'

export interface ChatHandoffArtifact {
  artifactId: string
  versionId: string
  title: string
}

export interface ChatHandoffOpenArtifact {
  artifactId: string
  url: string
  viewUrl?: string | null
  title: string
  artifactType: string
}

export interface ChatHandoffScope {
  encounterId: string | null
  caseId: string | null
  patientId: string | null
}

export interface ChatHandoffPayload {
  draft: string | null
  sessionId: string | null
  presentationEnabled: boolean | null
  customInstructions: string | null
  scope: ChatHandoffScope | null
  focusedArtifact: ChatHandoffArtifact | null
  openArtifactTarget: ChatHandoffOpenArtifact | null
}

interface ChatHandoffState {
  pendingDraft: string | null
  targetSessionId: string | null
  presentationEnabled: boolean | null
  customInstructions: string | null
  scope: ChatHandoffScope | null
  focusedArtifact: ChatHandoffArtifact | null
  openArtifactTarget: ChatHandoffOpenArtifact | null
  setHandoff: (input: {
    draft?: string | null
    sessionId?: string | null
    presentationEnabled?: boolean | null
    customInstructions?: string | null
    scope?: ChatHandoffScope | null
    focusedArtifact?: ChatHandoffArtifact | null
    openArtifactTarget?: ChatHandoffOpenArtifact | null
  }) => void
  consumeHandoff: () => ChatHandoffPayload
}

export const useChatHandoffStore = create<ChatHandoffState>((set, get) => ({
  pendingDraft: null,
  targetSessionId: null,
  presentationEnabled: null,
  customInstructions: null,
  scope: null,
  focusedArtifact: null,
  openArtifactTarget: null,
  setHandoff: ({
    draft = null,
    sessionId = null,
    presentationEnabled = null,
    customInstructions = null,
    scope = null,
    focusedArtifact = null,
    openArtifactTarget = null,
  }) =>
    set({
      pendingDraft: draft,
      targetSessionId: sessionId,
      presentationEnabled,
      customInstructions,
      scope,
      focusedArtifact,
      openArtifactTarget,
    }),
  consumeHandoff: () => {
    const current = get()
    set({
      pendingDraft: null,
      targetSessionId: null,
      presentationEnabled: null,
      customInstructions: null,
      scope: null,
      focusedArtifact: null,
      openArtifactTarget: null,
    })
    return {
      draft: current.pendingDraft,
      sessionId: current.targetSessionId,
      presentationEnabled: current.presentationEnabled,
      customInstructions: current.customInstructions,
      scope: current.scope,
      focusedArtifact: current.focusedArtifact,
      openArtifactTarget: current.openArtifactTarget,
    }
  },
}))
