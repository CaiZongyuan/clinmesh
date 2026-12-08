import type {
  OpenArtifactConfig,
  OpenArtifactListResponse,
  OpenArtifactOpenResponse,
  OpenArtifactSseEvent,
  OpenArtifactStatusResponse,
  OpenArtifactSummary,
  OpenArtifactWakeAnswer,
  OpenArtifactWakeDeliverParams,
  UpdateOpenArtifactConfigRequest,
  UpdateOpenArtifactMetadataRequest,
} from '@clinmesh/contracts/open-artifact'
import { createPortToken } from '../../kernel/index.ts'
import type {
  AgentCollaborationCanvasBridgePort,
  OpenArtifactOwnerScope,
  OpenArtifactRouterPort,
  OpenArtifactToolPort,
} from '../agent-runtime/ports.ts'
import { OpenArtifactServiceError } from '../agent-runtime/ports.ts'

export {
  OpenArtifactServiceError,
  type AgentCollaborationCanvasBridgePort,
  type OpenArtifactOwnerScope,
  type OpenArtifactRouterPort,
  type OpenArtifactToolPort,
}

export interface CollaborationCanvasPort extends OpenArtifactRouterPort {
  getConfig(): OpenArtifactConfig
  getDefaultConfig(): OpenArtifactConfig
  getWorkspaceDir(): string
  isEnabled(): boolean
  getEmbedOrigins(): string[]
  applyConfig(patch: UpdateOpenArtifactConfigRequest): OpenArtifactConfig
  resetConfig(): OpenArtifactConfig
  startDaemon(): Promise<OpenArtifactStatusResponse>
  stopDaemon(): Promise<OpenArtifactStatusResponse>
  restartDaemon(): Promise<OpenArtifactStatusResponse>
  setWakeHandler(handler: (params: OpenArtifactWakeDeliverParams) => OpenArtifactWakeAnswer | Promise<OpenArtifactWakeAnswer>): void
  attachSession(sessionId: string, title?: string, status?: 'idle' | 'running' | 'waiting' | 'error'): Promise<void>
  setSessionStatus(sessionId: string, status: 'idle' | 'running' | 'waiting' | 'error'): Promise<void>
  detachSession(sessionId: string): Promise<void>
  registerTrustedRootForTest(rootDir: string, owner: OpenArtifactOwnerScope): void
  close(): void
}

export type CollaborationCanvasServiceStatus = OpenArtifactStatusResponse
export type CollaborationCanvasListResponse = OpenArtifactListResponse
export type CollaborationCanvasOpenResponse = OpenArtifactOpenResponse
export type CollaborationCanvasSummary = OpenArtifactSummary
export type CollaborationCanvasSseEvent = OpenArtifactSseEvent
export type CollaborationCanvasConfigPatch = UpdateOpenArtifactConfigRequest
export type CollaborationCanvasMetadataPatch = UpdateOpenArtifactMetadataRequest

export const COLLABORATION_CANVAS_PORT = createPortToken<CollaborationCanvasPort>('collaboration-canvas.port', {
  owner: 'collaboration-canvas',
  description: 'Optional L4 Open Artifact collaborative canvas daemon, routes, and assistant tools plugin',
})
