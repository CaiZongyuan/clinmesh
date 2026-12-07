import type {
  AgentApplicationsToolBridgePort,
  AgentClinicalDataToolBridgePort,
  AgentComputeToolBridgePort,
  AgentDataStudioToolBridgePort,
  AgentAutomationToolBridgePort,
  AgentLakehouseToolBridgePort,
  AgentMirageToolBridgePort,
  AgentOutputScorerRouterPort,
  AgentResearchStudioToolBridgePort,
  AgentRetrievalToolBridgePort,
  AgentRuntimePort,
  AgentSessionsRouterPort,
  ArtifactsRouterPort,
  ConsultationDialoguePort,
  ModelUsageRouterPort,
  OpenArtifactRouterPort,
  OperationClient,
} from '../ports.ts'

export interface AgentRuntimeServiceOptions {
  readonly agentSessions: AgentSessionsRouterPort
  readonly artifacts?: ArtifactsRouterPort | undefined
  readonly openArtifact?: OpenArtifactRouterPort | undefined
  readonly modelUsage?: ModelUsageRouterPort | undefined
  readonly consultationDialogue?: ConsultationDialoguePort | undefined
  readonly agentOutputScorer?: AgentOutputScorerRouterPort | undefined
}

export class AgentRuntimeService implements AgentRuntimePort {
  readonly agentSessions: AgentSessionsRouterPort
  readonly artifacts?: ArtifactsRouterPort | undefined
  readonly openArtifact?: OpenArtifactRouterPort | undefined
  readonly modelUsage?: ModelUsageRouterPort | undefined
  readonly consultationDialogue?: ConsultationDialoguePort | undefined
  readonly agentOutputScorer?: AgentOutputScorerRouterPort | undefined

  constructor(options: AgentRuntimeServiceOptions) {
    this.agentSessions = options.agentSessions
    this.artifacts = options.artifacts
    this.openArtifact = options.openArtifact
    this.modelUsage = options.modelUsage
    this.consultationDialogue = options.consultationDialogue
    this.agentOutputScorer = options.agentOutputScorer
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

  attachApplicationsBridge(bridge: AgentApplicationsToolBridgePort | undefined): void {
    this.agentSessions.attachApplicationsBridge?.(bridge)
  }

  attachDataStudioBridge(bridge: AgentDataStudioToolBridgePort | undefined): void {
    this.agentSessions.attachDataStudioBridge?.(bridge)
  }

  attachResearchStudioBridge(bridge: AgentResearchStudioToolBridgePort | undefined): void {
    this.agentSessions.attachResearchStudioBridge?.(bridge)
  }

  attachRetrievalBridge(bridge: AgentRetrievalToolBridgePort | undefined): void {
    this.agentSessions.attachRetrievalBridge?.(bridge)
  }

  attachAutomationBridge(bridge: AgentAutomationToolBridgePort | undefined): void {
    this.agentSessions.attachAutomationBridge?.(bridge)
  }

  attachComputeBridge(bridge: AgentComputeToolBridgePort | undefined): void {
    this.agentSessions.attachComputeBridge?.(bridge)
  }

  attachClinicalDataBridge(bridge: AgentClinicalDataToolBridgePort | undefined): void {
    this.agentSessions.attachClinicalDataBridge?.(bridge)
  }

  async close(): Promise<void> {
    try {
      await this.consultationDialogue?.close()
    } finally {
      await this.agentSessions.close()
    }
  }
}
