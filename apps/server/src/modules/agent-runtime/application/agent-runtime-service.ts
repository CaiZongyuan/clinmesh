import type {
  AgentLakehouseToolBridgePort,
  AgentMirageToolBridgePort,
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
}

export class AgentRuntimeService implements AgentRuntimePort {
  readonly agentSessions: AgentSessionsRouterPort
  readonly artifacts?: ArtifactsRouterPort | undefined
  readonly openArtifact?: OpenArtifactRouterPort | undefined
  readonly modelUsage?: ModelUsageRouterPort | undefined
  readonly consultationDialogue?: ConsultationDialoguePort | undefined

  constructor(options: AgentRuntimeServiceOptions) {
    this.agentSessions = options.agentSessions
    this.artifacts = options.artifacts
    this.openArtifact = options.openArtifact
    this.modelUsage = options.modelUsage
    this.consultationDialogue = options.consultationDialogue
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
