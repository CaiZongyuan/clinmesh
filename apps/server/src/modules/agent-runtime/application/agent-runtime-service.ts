import type {
  AgentLakehouseToolBridgePort,
  AgentMirageToolBridgePort,
  AgentOutputScorerRouterPort,
  AgentRuntimePort,
  AgentSessionsRouterPort,
  ArtifactsRouterPort,
  ConsultationDialoguePort,
  ModelUsageRouterPort,
  OpenArtifactRouterPort,
  OperationClient,
  VisibleCaseReader,
} from '../ports.ts'

export interface AgentRuntimeServiceOptions {
  readonly agentSessions: AgentSessionsRouterPort
  readonly artifacts?: ArtifactsRouterPort | undefined
  readonly openArtifact?: OpenArtifactRouterPort | undefined
  readonly modelUsage?: ModelUsageRouterPort | undefined
  readonly consultationDialogue?: ConsultationDialoguePort | undefined
  readonly agentOutputScorer?: AgentOutputScorerRouterPort | undefined
  readonly visibleCaseReader?: VisibleCaseReader | undefined
}

export class AgentRuntimeService implements AgentRuntimePort {
  readonly agentSessions: AgentSessionsRouterPort
  readonly artifacts?: ArtifactsRouterPort | undefined
  readonly openArtifact?: OpenArtifactRouterPort | undefined
  readonly modelUsage?: ModelUsageRouterPort | undefined
  readonly consultationDialogue?: ConsultationDialoguePort | undefined
  readonly agentOutputScorer?: AgentOutputScorerRouterPort | undefined
  readonly visibleCaseReader?: VisibleCaseReader | undefined

  constructor(options: AgentRuntimeServiceOptions) {
    this.agentSessions = options.agentSessions
    this.artifacts = options.artifacts
    this.openArtifact = options.openArtifact
    this.modelUsage = options.modelUsage
    this.consultationDialogue = options.consultationDialogue
    this.agentOutputScorer = options.agentOutputScorer
    this.visibleCaseReader = options.visibleCaseReader
  }

  attachOperationClient(client: OperationClient): void {
    this.agentSessions.attachHttpDispatcher(client)
  }

  attachMirageBridge(bridge: AgentMirageToolBridgePort | undefined): void {
    this.agentSessions.attachMirageBridge?.(bridge)
  }

  attachLakehouseBridge(bridge: AgentLakehouseToolBridgePort | undefined): void {
    this.agentSessions.attachLakehouseBridge?.(bridge)
  }

  async close(): Promise<void> {
    try {
      await this.consultationDialogue?.close()
    } finally {
      await this.agentSessions.close()
    }
  }
}
