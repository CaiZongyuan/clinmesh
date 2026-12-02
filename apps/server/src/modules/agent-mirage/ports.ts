import { createPortToken, type ActorContext } from '../../kernel/index.ts'
import type { OperationClient } from '../agent-runtime/ports.ts'
import {
  AgentMirageError,
  type AgentMirageErrorStatus,
  type AgentMirageExecRequest,
} from './domain/schemas.ts'

export {
  AgentMirageError,
  type AgentMirageErrorStatus,
  type AgentMirageExecRequest,
}

export interface AgentMirageStatusResponse {
  readonly enabled: true
  readonly mounts: readonly string[]
  readonly hidePatterns: readonly string[]
  readonly virtualCli: 'clinmesh'
  readonly lakehouseAttached: boolean
  readonly operationClientAttached: boolean
}

export interface AgentMiragePolicyDecisionView {
  readonly kind: 'deny' | 'pending' | 'failed'
  readonly reason: string
  readonly policy: string
  readonly askId: string | null
}

export interface AgentMirageExecResponse {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
  readonly decision: AgentMiragePolicyDecisionView | null
}

export interface AgentMirageExecInput {
  readonly actor: ActorContext
  readonly headers: Headers
  readonly request: AgentMirageExecRequest
}

export interface AgentMiragePort {
  getStatus(): AgentMirageStatusResponse
  exec(input: AgentMirageExecInput): Promise<AgentMirageExecResponse>
  attachOperationClient(client: OperationClient): void
  close(): void
}

export const AGENT_MIRAGE_PORT = createPortToken<AgentMiragePort>('agent-mirage.service', {
  owner: 'agent-mirage',
  description: 'Optional L4 Mirage read-only VFS projection and controlled virtual clinmesh CLI adapter',
})
