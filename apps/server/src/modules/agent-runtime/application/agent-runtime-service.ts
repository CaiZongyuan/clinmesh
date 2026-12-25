import type {
  AgentCollaborationCanvasBridgePort,
  AgentLakehouseToolBridgePort,
  AgentMirageToolBridgePort,
  AgentOutputScorerRouterPort,
  AgentRuntimePort,
  AgentSessionsRouterPort,
  AmbientTriggerPort,
  AmbientVoiceReaderPort,
  ArtifactsRouterPort,
  ConsultationDialoguePort,
  ModelUsageMeterPort,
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
  readonly modelUsageMeter?: ModelUsageMeterPort | undefined
  readonly consultationDialogue?: ConsultationDialoguePort | undefined
  readonly agentOutputScorer?: AgentOutputScorerRouterPort | undefined
  readonly visibleCaseReader?: VisibleCaseReader | undefined
  readonly ambientTrigger?: AmbientTriggerPort | undefined
}

export class AgentRuntimeService implements AgentRuntimePort {
  readonly agentSessions: AgentSessionsRouterPort
  readonly artifacts?: ArtifactsRouterPort | undefined
  #openArtifact: OpenArtifactRouterPort | undefined
  readonly modelUsage?: ModelUsageRouterPort | undefined
  readonly modelUsageMeter?: ModelUsageMeterPort | undefined
  readonly consultationDialogue?: ConsultationDialoguePort | undefined
  readonly agentOutputScorer?: AgentOutputScorerRouterPort | undefined
  readonly visibleCaseReader?: VisibleCaseReader | undefined
  readonly ambientTrigger?: AmbientTriggerPort | undefined

  constructor(options: AgentRuntimeServiceOptions) {
    this.agentSessions = options.agentSessions
    this.artifacts = options.artifacts
    this.#openArtifact = options.openArtifact
    this.modelUsage = options.modelUsage
    this.modelUsageMeter = options.modelUsageMeter
    this.consultationDialogue = options.consultationDialogue
    this.agentOutputScorer = options.agentOutputScorer
    this.visibleCaseReader = options.visibleCaseReader
    this.ambientTrigger = options.ambientTrigger
  }

  get openArtifact(): OpenArtifactRouterPort | undefined {
    return this.#openArtifact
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

  async attachCollaborationCanvasBridge(bridge: AgentCollaborationCanvasBridgePort | undefined): Promise<void> {
    this.#openArtifact = bridge?.service
    await this.agentSessions.attachCollaborationCanvasBridge?.(bridge)
  }

  attachAmbientVoiceReader(reader: AmbientVoiceReaderPort | undefined): void {
    this.ambientTrigger?.attachAmbientVoiceReader?.(reader)
  }

  async close(): Promise<void> {
    this.ambientTrigger?.stopAll()
    try {
      await this.consultationDialogue?.close()
    } finally {
      await this.agentSessions.close()
    }
  }
}
