import type { SessionContext, WorldMode } from '@clinmesh/contracts/his'
import type { ContractModuleId } from '@clinmesh/contracts/runtime-assembly'
import type {
  CreateStaffAccountInput,
  CreateStaffAccountResponse,
  StaffAccountListResponse,
  StaffActivationCompleteInput,
  StaffActivationCompleteResponse,
} from '@clinmesh/contracts/staff-accounts'
import type {
  AgentCapabilityGrantPurpose,
  agentCapabilityContextSchema,
  agentCapabilityGrantListSchema,
  agentCapabilityGrantSchema,
  agentCapabilityGrantViewSchema,
  agentClientListSchema,
  agentClientSchema,
  revokedAgentCapabilityGrantSchema,
} from '@clinmesh/contracts/agent'
import type { z } from 'zod'
import { createPortToken, type ActorContext } from '../../kernel/index.ts'
import {
  DEFAULT_DEMO_PASSWORD,
  IdentityError,
  syntheticAccounts,
  type IdentityErrorCode,
  type SyntheticAccountDefinition,
  type SyntheticAccountEmail,
} from './domain/accounts.ts'
import {
  BACKGROUND_SYSTEM_PRINCIPAL,
  DIAGNOSTIC_SYSTEM_PRINCIPALS,
  SYSTEM_BACKGROUND_ACTOR_ID,
  WORKSPACE_SYSTEM_PRINCIPALS,
  type DiagnosticSystemActorId,
  type SystemPrincipalDefinition,
  type WorkspaceSystemActorId,
} from './domain/system-principals.ts'

export type AgentCapabilityContext = z.infer<typeof agentCapabilityContextSchema>
export type AgentCapabilityGrant = z.infer<typeof agentCapabilityGrantSchema>
export type AgentCapabilityGrantList = z.infer<typeof agentCapabilityGrantListSchema>
export type AgentCapabilityGrantView = z.infer<typeof agentCapabilityGrantViewSchema>
export type AgentClient = z.infer<typeof agentClientSchema>
export type AgentClientList = z.infer<typeof agentClientListSchema>
export type RevokedAgentCapabilityGrant = z.infer<typeof revokedAgentCapabilityGrantSchema>

export {
  BACKGROUND_SYSTEM_PRINCIPAL,
  DEFAULT_DEMO_PASSWORD,
  DIAGNOSTIC_SYSTEM_PRINCIPALS,
  IdentityError,
  SYSTEM_BACKGROUND_ACTOR_ID,
  WORKSPACE_SYSTEM_PRINCIPALS,
  syntheticAccounts,
  type DiagnosticSystemActorId,
  type IdentityErrorCode,
  type SyntheticAccountDefinition,
  type SyntheticAccountEmail,
  type SystemPrincipalDefinition,
  type WorkspaceSystemActorId,
}

export type ResolvedSessionContext = Omit<SessionContext, 'actor' | 'worldMode'> & {
  actor: ActorContext
  worldMode: WorldMode
}

export interface SeedSyntheticAccountsInput {
  password: string
  workspaceId: string
}

export interface ProvisionDiagnosticSystemActorsInput {
  readonly createdAt?: string
  readonly workspaceId: string
}

export type ProvisionWorkspaceSystemActorsInput = ProvisionDiagnosticSystemActorsInput

export interface ResolveSystemActorInput {
  readonly actorId: string
  readonly epoch: string
  readonly operation: string
  readonly resource: string
  readonly scenarioRunId: string
  readonly workspaceId: string
}

export interface CreateAgentGrantInput {
  agentClientId: string
  operationIds: string[]
  practitionerRoleId: string
  purpose?: AgentCapabilityGrantPurpose
  ttlSeconds: number
}

export interface IdentityPort {
  handle(request: Request): Promise<Response>
  assertTrustedMutation(headers: Headers): void
  doctorTaskContextStatus(context: ActorContext): 'active' | 'inactive' | 'superseded'
  modelTaskContextStatus(context: ActorContext, operations?: readonly string[]): 'active' | 'inactive' | 'superseded'
  createAgentClient(headers: Headers, input: { name: string }, idempotencyKey: string): Promise<AgentClient>
  listAgentClients(headers: Headers): Promise<AgentClientList>
  getAgentClient(headers: Headers, agentClientId: string): Promise<AgentClient>
  disableAgentClient(headers: Headers, agentClientId: string, idempotencyKey: string): Promise<AgentClient>
  createAgentGrant(headers: Headers, input: CreateAgentGrantInput, idempotencyKey: string): Promise<AgentCapabilityGrant>
  listAgentGrants(headers: Headers): Promise<AgentCapabilityGrantList>
  getAgentGrant(headers: Headers, grantId: string): Promise<AgentCapabilityGrantView>
  revokeAgentGrant(headers: Headers, grantId: string, idempotencyKey: string): Promise<RevokedAgentCapabilityGrant>
  resolveActorContext(headers: Headers, operationId: string): Promise<ActorContext>
  resolveRequestActor(headers: Headers, method: string, pathname: string): Promise<ActorContext>
  resolveReceiptActor(
    headers: Headers,
    method: string,
    pathname: string,
    targetOperationId: string,
  ): Promise<ActorContext>
  resolveAdministratorActor(headers: Headers, method: string, pathname: string): Promise<ActorContext>
  resolveSystemActor(input: ResolveSystemActorInput): ActorContext
  resolveAgentCapabilityContext(headers: Headers): Promise<AgentCapabilityContext>
  provisionDiagnosticSystemActors(input: ProvisionDiagnosticSystemActorsInput): void
  provisionWorkspaceSystemActors?(input: ProvisionWorkspaceSystemActorsInput): void
  seedSyntheticAccounts(input: SeedSyntheticAccountsInput): Promise<void>
  selectRole(headers: Headers, practitionerRoleId: string): Promise<ResolvedSessionContext>
  resolveSessionContext(headers: Headers): Promise<ResolvedSessionContext>
  setBootedModules?(modules: readonly ContractModuleId[]): void
  listStaffAccounts(headers: Headers): Promise<StaffAccountListResponse>
  createStaffAccount(
    headers: Headers,
    input: CreateStaffAccountInput,
    idempotencyKey: string,
    actor?: ActorContext,
  ): Promise<CreateStaffAccountResponse>
  completeStaffActivation(
    headers: Headers,
    input: StaffActivationCompleteInput,
  ): Promise<StaffActivationCompleteResponse>
  hasActiveAdministrator(workspaceId: string): boolean
  listBootstrapAccounts?(): readonly {
    readonly roleCode: string
    readonly name: string
    readonly practitionerId: string
  }[]
}

export const IDENTITY_PORT = createPortToken<IdentityPort>('identity.service', {
  owner: 'identity',
  description: 'Authentication, session context, RBAC, and Agent Capability Grants',
})
