import type { SessionContext } from '@clinmesh/contracts/his'
import type {
  agentCapabilityContextSchema,
  agentCapabilityGrantListSchema,
  agentCapabilityGrantSchema,
  agentCapabilityGrantViewSchema,
  agentClientListSchema,
  agentClientSchema,
  revokedAgentCapabilityGrantSchema,
} from '@clinmesh/contracts/agent'
import type {
  PatientChannelScope,
  PatientChannelScopeKind,
  PatientSession,
  PrevisitTrialIssueResponse,
  PrevisitTrialProfileId,
} from '@clinmesh/contracts/patient-channel'
import type { IssueEntryResponse } from '@clinmesh/contracts/patient-channel-issue'
import type { z } from 'zod'
import { createPortToken, type ActorContext } from '../../kernel/index.ts'
import {
  IdentityError,
  previewChiefPhysicianAccount,
  previewChiefPhysicianRoles,
  syntheticAccounts,
  type IdentityErrorCode,
  type PreviewChiefPhysicianRole,
  type SyntheticAccountDefinition,
} from './domain/accounts.ts'

export type AgentCapabilityContext = z.infer<typeof agentCapabilityContextSchema>
export type AgentCapabilityGrant = z.infer<typeof agentCapabilityGrantSchema>
export type AgentCapabilityGrantList = z.infer<typeof agentCapabilityGrantListSchema>
export type AgentCapabilityGrantView = z.infer<typeof agentCapabilityGrantViewSchema>
export type AgentClient = z.infer<typeof agentClientSchema>
export type AgentClientList = z.infer<typeof agentClientListSchema>
export type RevokedAgentCapabilityGrant = z.infer<typeof revokedAgentCapabilityGrantSchema>

export {
  IdentityError,
  previewChiefPhysicianAccount,
  previewChiefPhysicianRoles,
  syntheticAccounts,
  type IdentityErrorCode,
  type PreviewChiefPhysicianRole,
  type SyntheticAccountDefinition,
}

export type ResolvedSessionContext = Omit<SessionContext, 'actor'> & { actor: ActorContext }

export interface SeedSyntheticAccountsInput {
  password: string
  workspaceId: string
}

export interface CreateAgentGrantInput {
  agentClientId: string
  operationIds: string[]
  practitionerRoleId: string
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
  resolveAgentCapabilityContext(headers: Headers): Promise<AgentCapabilityContext>
  seedSyntheticAccounts(input: SeedSyntheticAccountsInput): Promise<void>
  selectRole(headers: Headers, practitionerRoleId: string): Promise<ResolvedSessionContext>
  resolveSessionContext(headers: Headers): Promise<ResolvedSessionContext>
}

export interface PatientChannelTarget {
  readonly workspaceId: string
  readonly epoch: string
  readonly scopeKind: PatientChannelScopeKind
  readonly scopeId: string
}

export interface PatientChannelResolvedSubject {
  readonly patientId: string
  readonly departmentId: string
  readonly visitDate: string
  readonly canIssue: boolean
}

export type PatientChannelResolver = (
  target: PatientChannelTarget,
  issuer?: ActorContext,
) => PatientChannelResolvedSubject | undefined

export interface PatientChannelTrialMeta {
  readonly slotNumber: number
  readonly activeCount: number
  readonly maxSlots: number
  readonly profile: PrevisitTrialProfileId
  readonly departmentNameZh: string
  readonly departmentNameEn: string
}

export interface PatientChannelSession {
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
  readonly patientId: string
  readonly scopeKind: PatientChannelScopeKind
  readonly scopeId: string
  readonly sessionId: string
  readonly expiresAt: string
  readonly departmentId: string
  readonly visitDate: string
  readonly now: string
  readonly trial?: PatientChannelTrialMeta | undefined
}

export interface PatientChannelExchangeResult {
  readonly cookie: string
  readonly cookieName?: string | undefined
  readonly pageId: string
  readonly data: PatientSession
}

export function createPatientChannelAuditActor(scope: {
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
}): ActorContext {
  return {
    actorId: 'system:patient-channel',
    workspaceId: scope.workspaceId,
    epoch: scope.epoch,
    scenarioRunId: scope.scenarioRunId,
    roleCode: 'administrator',
    practitionerId: 'system-patient-channel',
    practitionerRoleId: 'system-patient-channel',
    organizationId: 'organization-clinmesh',
    locationId: 'location-patient-channel',
  }
}

export interface PatientChannelPort {
  registerResolver(kind: PatientChannelScopeKind, resolve: PatientChannelResolver): void
  unregisterResolver(kind: PatientChannelScopeKind): void
  issue(actor: ActorContext, input: PatientChannelScope, idempotencyKey: string): IssueEntryResponse
  exchange(entryToken: string, source: string): PatientChannelExchangeResult
  authenticate(cookie: string, pageId: string, usage?: 'write'): PatientChannelSession
  issueTrial?(input: {
    readonly profile?: PrevisitTrialProfileId | undefined
    readonly source: string
  }): PrevisitTrialIssueResponse
  authenticateCookieHeader?(cookieHeader: string, pageId: string, usage?: 'write'): PatientChannelSession
  onTrialSessionEvicted?(listener: (sessionId: string) => void): () => void
  clearTrialSessions?(): void
}

export const IDENTITY_PORT = createPortToken<IdentityPort>('identity.service', {
  owner: 'identity',
  description: 'Authentication, session context, RBAC, and Agent Capability Grants',
})

export const PATIENT_CHANNEL_PORT = createPortToken<PatientChannelPort>('identity.patient-channel', {
  owner: 'identity',
  description: 'One-time QR entry issuance, exchange, and isolated patient channel sessions',
})
