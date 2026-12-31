import type {
  ChannelConsent,
  PatientChannelScope,
  PrevisitTrialIssueResponse,
  PrevisitTrialProfile,
} from '@clinmesh/contracts/patient-channel'
import type {
  DutyRosterCommandResponse, DutyRosterEntry, ListDutyRosterQuery, ListDutyRosterResponse,
  RevokeDutyRosterInput, SetDutyRosterInput,
} from '@clinmesh/contracts/duty-roster'
import type { SessionContext, WorldMode } from '@clinmesh/contracts/his'
import type {
  CareTeamAssignment,
  CareTeamSubjectKind,
  ListCareTeamAssignmentsQuery,
  ListCareTeamAssignmentsResponse,
  TransferCareTeamInput,
  TransferCareTeamResponse,
} from '@clinmesh/contracts/care-team'
import type { ContractModuleId, DemoProfileId } from '@clinmesh/contracts/runtime-assembly'
import type {
  CreateStaffAccountInput,
  CreateStaffAccountResponse,
  StaffAccountListResponse,
  StaffActivationCompleteInput,
  StaffActivationCompleteResponse,
} from '@clinmesh/contracts/staff-accounts'
import type {
  LaunchContextExchangeRequest,
  LaunchDisplayMode,
  LaunchRoleSelectionCandidate,
  LaunchRoleSelectionResponse,
  LaunchSignatureMode,
  LaunchableRoleCode,
} from '@clinmesh/contracts/launch'
import type { PatientEncounterFeedPayload } from '@clinmesh/contracts/narrow-ports'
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
import {
  createPortToken,
  type ActorContext,
  type CommandResponse,
  type SyncTransactionResult,
  type AutoProposalVerifierPort,
  type DelegatedSessionVerifierPort,
  type FhirAccessPredicatePort,
  type PatientSqlColumnRefs,
  type RepositoryContext,
  type SqlPredicate,
  type SubjectSqlColumnRefs,
  type SystemActorScope,
} from '../../kernel/index.ts'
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
  BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
  DIAGNOSTIC_SYSTEM_PRINCIPALS,
  SYSTEM_BACKGROUND_ACTOR_ID,
  WORKSPACE_SYSTEM_PRINCIPALS,
  type DiagnosticSystemActorId,
  type SystemPrincipalDefinition,
  type WorkspaceSystemActorId,
} from './domain/system-principals.ts'
import type {
  LaunchAllowedAlgorithm,
  LaunchAsymmetricAlgorithm,
  LaunchConfig,
  LaunchHmacSecretEntry,
  LaunchPublicKeyEntry,
} from './infra/launch-ticket-verifier.ts'

export type AgentCapabilityContext = z.infer<typeof agentCapabilityContextSchema>
export type AgentCapabilityGrant = z.infer<typeof agentCapabilityGrantSchema>
export type AgentCapabilityGrantList = z.infer<typeof agentCapabilityGrantListSchema>
export type AgentCapabilityGrantView = z.infer<typeof agentCapabilityGrantViewSchema>
export type AgentClient = z.infer<typeof agentClientSchema>
export type AgentClientList = z.infer<typeof agentClientListSchema>
export type RevokedAgentCapabilityGrant = z.infer<typeof revokedAgentCapabilityGrantSchema>

export {
  BACKGROUND_SYSTEM_PRINCIPAL,
  BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
  DEFAULT_DEMO_PASSWORD,
  DIAGNOSTIC_SYSTEM_PRINCIPALS,
  IdentityError,
  SYSTEM_BACKGROUND_ACTOR_ID,
  WORKSPACE_SYSTEM_PRINCIPALS,
  syntheticAccounts,
  type DiagnosticSystemActorId,
  type IdentityErrorCode,
  type LaunchAllowedAlgorithm,
  type LaunchAsymmetricAlgorithm,
  type LaunchConfig,
  type LaunchContextExchangeRequest,
  type LaunchDisplayMode,
  type LaunchHmacSecretEntry,
  type LaunchPublicKeyEntry,
  type LaunchRoleSelectionCandidate,
  type LaunchRoleSelectionResponse,
  type LaunchSignatureMode,
  type LaunchableRoleCode,
  type SyntheticAccountDefinition,
  type SyntheticAccountEmail,
  type SystemPrincipalDefinition,
  type WorkspaceSystemActorId,
}

export interface OutpatientLaunchDirectIntakeInput {
  readonly actor: ActorContext
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
  readonly sourceSystem: string
  readonly patientId?: string | undefined
  readonly encounterId?: string | undefined
  readonly departmentId?: string | undefined
  readonly intent?: string | undefined
  readonly encounterSnapshot?: PatientEncounterFeedPayload | undefined
  readonly encounterFeedStatus?: 'found' | 'not-found' | 'unconnected' | 'unknown' | undefined
  readonly idempotencyKey: string
}

export interface OutpatientLaunchDirectIntakeResult {
  readonly caseId?: string | undefined
  readonly encounterId?: string | undefined
  readonly patientId?: string | undefined
  readonly redirectPath?: string | undefined
}

export interface OutpatientLaunchDirectIntakePort {
  ensureOutpatientLaunchCase(
    input: OutpatientLaunchDirectIntakeInput,
  ): Promise<OutpatientLaunchDirectIntakeResult | undefined>
}

export const OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT = createPortToken<OutpatientLaunchDirectIntakePort>(
  'identity.outpatient-launch-direct-intake',
  {
    owner: 'identity',
    description: 'Optional consumer-defined reverse port invoked only for outpatient-doctor launches to bridge patient-encounter-feed and outpatient.case.direct-intake',
  },
)

export interface LaunchContextExchangeInput {
  readonly request: LaunchContextExchangeRequest
  readonly headers: Headers
  readonly requestUrl: string
}

export type LaunchContextExchangeResult =
  | {
      readonly kind: 'redirect'
      readonly location: string
      readonly setCookie: string
      readonly cspFrameAncestors: string
      readonly displayMode: LaunchDisplayMode
      readonly practitionerRoleId: string
      readonly roleCode: LaunchableRoleCode
    }
  | {
      readonly kind: 'role-selection-required'
      readonly cspFrameAncestors: string
      readonly body: LaunchRoleSelectionResponse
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
  readonly systemScope?: SystemActorScope | undefined
  readonly workspaceId: string
}

export interface CreateAgentGrantInput {
  agentClientId: string
  operationIds: string[]
  practitionerRoleId: string
  proposeOperationIds?: string[] | undefined
  purpose?: AgentCapabilityGrantPurpose
  ttlSeconds: number
}

export interface ResolveSessionContextOptions {
  /** 为 `true` 时，缺失 `X-ClinMesh-Practitioner-Role` 返回 400 `PRACTITIONER_ROLE_REQUIRED`。 */
  readonly requirePractitionerRoleHeader?: boolean | undefined
  /** 为 `true` 时，忽略请求头并返回会话中保存的默认执业岗位（仅用于更新默认岗位后的回读）。 */
  readonly ignorePractitionerRoleHeader?: boolean | undefined
}

export interface StoredAssistantIdentityBinding {
  readonly workspaceId: string
  readonly actorId: string
  readonly practitionerRoleId: string
  readonly practitionerId: string
  readonly roleCode: string
  readonly organizationId: string
  readonly locationId: string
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
  resolveActorContext(
    headers: Headers,
    operationId: string,
    options?: Pick<ResolveSessionContextOptions, 'requirePractitionerRoleHeader'>,
  ): Promise<ActorContext>
  resolveRequestActor(headers: Headers, method: string, pathname: string): Promise<ActorContext>
  resolveReceiptActor(
    headers: Headers,
    method: string,
    pathname: string,
    targetOperationId: string,
  ): Promise<ActorContext>
  resolveAdministratorActor(headers: Headers, method: string, pathname: string): Promise<ActorContext>
  resolveSystemActor(input: ResolveSystemActorInput): ActorContext
  /** Only an unavailable workspace principal returns undefined. Authorization errors still propagate. */
  tryResolveSystemActor(input: ResolveSystemActorInput): ActorContext | undefined
  resolveAgentCapabilityContext(headers: Headers): Promise<AgentCapabilityContext>
  provisionDiagnosticSystemActors(input: ProvisionDiagnosticSystemActorsInput): void
  provisionWorkspaceSystemActors?(input: ProvisionWorkspaceSystemActorsInput): void
  seedSyntheticAccounts(input: SeedSyntheticAccountsInput): Promise<void>
  selectRole(headers: Headers, practitionerRoleId: string): Promise<ResolvedSessionContext>
  resolveSessionContext(
    headers: Headers,
    options?: ResolveSessionContextOptions,
  ): Promise<ResolvedSessionContext>
  resolveDelegatedSessionBinding?(
    headers: Headers,
    options?: ResolveSessionContextOptions,
  ): Promise<{ readonly authSessionId: string; readonly session: ResolvedSessionContext }>
  consultationGrant?(context: ActorContext, encounterId: string): string | null | undefined
  changeConsultationGrant?(context: ActorContext, encounterId: string, enabled: boolean, idempotencyKey: string): void
  hasStoredAssistantBinding?(input: StoredAssistantIdentityBinding): boolean
  verifyDelegatedSession?(input: {
    readonly actorId: string
    readonly delegatedSessionId: string
    readonly delegatingActorId: string
    readonly epoch: string
    readonly practitionerRoleId: string
    readonly workspaceId: string
  }): boolean
  setBootedModules?(modules: readonly ContractModuleId[]): void
  setDemoProfile?(demoProfile: DemoProfileId): void
  responsibleDoctor(scope: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>, roleId: string, previousActor: string | null): ActorContext | undefined
  activeStaffRoles(workspaceId: string, actorId: string): readonly {
    practitionerId: string; practitionerRoleId: string; roleCode: string; organizationId: string
  }[]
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
  getLaunchSignatureMode(): LaunchSignatureMode
  getLaunchFrameAncestors?(): readonly string[]
  exchangeLaunchContext(input: LaunchContextExchangeInput): Promise<LaunchContextExchangeResult>
  purgeExpiredLaunchTickets?(): number
  resolveActorDisplayName?(actorId: string): string | undefined
  resolveSeededRoleActor?(
    scope: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>,
    roleCode: 'administrator' | 'outpatient-doctor' | 'registrar' | 'pharmacist' | 'ward-nurse' | 'inpatient-doctor',
  ): ActorContext | undefined
  attachAutoProposalVerifier?(verifier: AutoProposalVerifierPort): void
  attachDelegatedSessionVerifier?(verifier: DelegatedSessionVerifierPort | undefined): void
  hasActiveGrantProposeOperation?(
    scope: RepositoryContext,
    grantId: string,
    operationId: string,
  ): boolean
  listBootstrapAccounts?(): readonly {
    readonly roleCode: string
    readonly name: string
    readonly practitionerId: string
  }[]
}

export interface DutyRosterLookupInput {
  readonly workspaceId: string
  readonly epoch: string
  readonly organizationId: string
  readonly at: string
}

export interface DutyRosterPort {
  triageRoles(input: DutyRosterLookupInput): readonly string[]
  findBackup(input: DutyRosterLookupInput): DutyRosterEntry | undefined
  listOnDuty(input: DutyRosterLookupInput): readonly DutyRosterEntry[]
}

export interface DutyRosterServicePort extends DutyRosterPort {
  list(actor: ActorContext, query: ListDutyRosterQuery): ListDutyRosterResponse
  set(actor: ActorContext, input: SetDutyRosterInput, idempotencyKey: string): DutyRosterCommandResponse
  revoke(actor: ActorContext, input: RevokeDutyRosterInput, idempotencyKey: string): DutyRosterCommandResponse
}

export type PatientChannelTarget = PatientChannelScope & { workspaceId: string; epoch: string }
export type PatientChannelResolver = (target: PatientChannelTarget, issuer?: ActorContext) => {
  patientId: string
  canIssue: boolean
  visitDate?: string
  visitEnded?: boolean
  revisit?: boolean
  canReplaceOwn?: boolean
} | undefined

export interface PatientChannelTrialMetadata {
  readonly slotNumber: number
  readonly activeCount: number
  readonly maxSlots: number
  readonly profile: PrevisitTrialProfile
  readonly departmentId: string
  readonly departmentCode: string
  readonly departmentNameZh: string
  readonly departmentNameEn: string
  readonly visitDate: string
  readonly createdAt: string
  readonly lastActiveAt: string
}

export interface PatientChannelTrialSessionSummary {
  readonly sessionId: string
  readonly scopeId: string
  readonly patientId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
  readonly slotNumber: number
  readonly maxSlots: number
  readonly profile: PrevisitTrialProfile
  readonly departmentId: string
  readonly departmentCode: string
  readonly departmentNameZh: string
  readonly departmentNameEn: string
  readonly visitDate: string
  readonly createdAt: string
  readonly lastActiveAt: string
  readonly expiresAt: string
  readonly writeCount: number
  readonly uploadCount: number
}

export interface PatientChannelTrialIssueResult {
  readonly cookie: string
  readonly cookieName: string
  readonly pageId: string
  readonly secure: boolean
  readonly data: PrevisitTrialIssueResponse
}

export interface TrialDocumentRequest {
  readonly method: string
  readonly pathname: string
  readonly request: Request
  readonly session: PatientChannelSession
}

export type TrialDocumentHandler = (input: TrialDocumentRequest) => Promise<Response> | Response

export type PatientChannelBinding = PatientChannelTarget & { patientId: string }
export type PatientChannelSession = PatientChannelBinding & {
  sessionId: string
  verified: boolean
  expiresAt: string
  revisit?: boolean
  canReplaceOwn?: boolean
  trial?: PatientChannelTrialMetadata | undefined
}
export type ChannelPatient = Pick<PatientChannelBinding, 'workspaceId' | 'epoch' | 'patientId'>
export type ChannelConsentChange = { expectedVersion: number } & (
  | { status: 'consented'; basis: string }
  | { status: 'pending' }
)
export type FollowupChannelOperation =
  | 'longitudinal.followup.read'
  | 'longitudinal.followup.consent'
  | 'longitudinal.followup.reply'
  | 'longitudinal.followup.handoff'
  | 'longitudinal.followup.withdraw-plan'

export interface PatientChannelPort {
  issue(actor: ActorContext, input: PatientChannelScope, idempotencyKey: string): CommandResponse<{ sessionId: string; expiresAt: string }> & { entryToken?: string; entryPath?: string }
  withDocumentUpload<T>(cookie: string, page: string, execute: (actor: ActorContext, session: PatientChannelSession) => SyncTransactionResult<T>): T
  revokeRoleplay(target: PatientChannelTarget): void
  withRoleplayAnswer<T>(cookie: string, page: string, execute: (actor: ActorContext, session: PatientChannelSession, consume: () => void) => SyncTransactionResult<T>): T
  withClosureResult<T>(cookie: string, operation: 'longitudinal.result.read' | 'longitudinal.result.confirm', execute: (actor: ActorContext, session: PatientChannelSession) => SyncTransactionResult<T>): T
  withFollowup<T>(cookie: string, operation: FollowupChannelOperation, execute: (actor: ActorContext, session: PatientChannelSession) => SyncTransactionResult<T>): T
  withSimulatedPrevisit(actor: ActorContext, binding: PatientChannelBinding,
    execute: (raw: ActorContext, recorder: ActorContext, uploader: ActorContext, session: PatientChannelSession) => void, resumeSessionId?: string): void
  withPrevisitAnswer<T>(cookie: string, page: string, execute: (raw: ActorContext, recorder: ActorContext, session: PatientChannelSession) => SyncTransactionResult<T>): T
  withPrevisitIntake<T>(cookie: string, expected: PatientChannelSession, execute: (actor: ActorContext) => SyncTransactionResult<T>): T
  activeEntrySessionId(target: PatientChannelBinding): string | undefined
  consentState(patient: ChannelPatient): ChannelConsent & { version: number }
  changeConsent(patient: ChannelPatient, change: ChannelConsentChange): void
  closeForDeath(patient: ChannelPatient): void
  assertAutomaticOutbound(patient: ChannelPatient): void
  authenticate(cookie: string, expected?: PatientChannelBinding | string, usage?: 'write' | 'upload'): PatientChannelSession
  authenticateCookieHeader(cookieHeader: string, pageId?: string, usage?: 'write' | 'upload'): PatientChannelSession
  isTrialSession(sessionId: string): boolean
  issueTrial(input: { readonly profile?: PrevisitTrialProfile | undefined; readonly source: string }): PatientChannelTrialIssueResult
  listTrialSessions(): readonly PatientChannelTrialSessionSummary[]
  onTrialSessionEvicted(listener: (sessionId: string) => void): () => void
  clearTrialSessions(): void
  registerTrialDocumentHandler(handler: TrialDocumentHandler): () => void
  revokePatient(target: Pick<PatientChannelBinding, 'workspaceId' | 'epoch' | 'patientId'>): void

  registerResolver(kind: PatientChannelScope['scopeKind'] | 'closure-result', resolve: PatientChannelResolver): void
}

export const PATIENT_CHANNEL_PORT = createPortToken<PatientChannelPort>('identity.patient-channel', {
  owner: 'identity', description: '单人单事会话校验与领域对象解析',
})

export const DUTY_ROSTER_PORT = createPortToken<DutyRosterPort>('identity.duty-roster', {
  owner: 'identity',
  description: 'Read-only department backup lookup and active on-duty roster at business time',
})

export const IDENTITY_PORT = createPortToken<IdentityPort>('identity.service', {
  owner: 'identity',
  description: 'Authentication, session context, RBAC, and Agent Capability Grants',
})

export interface RecordOutpatientUnitPoolInput {
  readonly caseId: string
  readonly patientId: string
  readonly departmentId: string
  readonly sourceKind: 'registration' | 'direct-intake' | 'external-sync'
  readonly sourceReference: string
  readonly assignedAt: string
}

export interface ClaimOutpatientAttendingInput {
  readonly caseId: string
  readonly patientId: string
  readonly departmentId: string
  readonly practitionerRoleId: string
  readonly sourceKind?: 'outpatient-claim' | 'direct-intake' | 'external-sync'
  readonly sourceReference: string
  readonly assignedAt: string
}

export interface CompleteOutpatientAttendingInput {
  readonly caseId: string
  readonly endedAt: string
}

export interface RecordInpatientAdmissionPoolInput {
  readonly admissionId: string
  readonly patientId: string
  readonly organizationId: string
  readonly wardId: string
  readonly sourceReference: string
  readonly assignedAt: string
}

export interface RecordInpatientWardTransferInput {
  readonly admissionId: string
  readonly patientId: string
  readonly previousOrganizationId: string
  readonly previousWardId: string
  readonly targetOrganizationId: string
  readonly targetWardId: string
  readonly transferId: string
  readonly transferredAt: string
}

export type RecordLongitudinalAttendingInput =
  | {
      readonly subjectKind: 'diagnostic-closure'
      readonly subjectId: string
      readonly patientId: string
      readonly organizationId: string
      readonly practitionerRoleId: string
      readonly sourceKind: 'diagnostic-closure-open' | 'orphan-claim'
      readonly sourceReference?: string | null | undefined
    }
  | {
      readonly subjectKind: 'care-plan'
      readonly subjectId: string
      readonly patientId: string
      readonly organizationId: string
      readonly practitionerRoleId: string
      readonly sourceKind: 'care-plan-activation'
      readonly sourceReference?: string | null | undefined
    }

export type RecordFollowupNurseInput =
  | {
      readonly subjectKind: 'care-plan'
      readonly subjectId: string
      readonly patientId: string
      readonly organizationId: string
      readonly practitionerRoleId: string
      readonly sourceKind: 'care-plan-activation' | 'followup-claim'
      readonly sourceReference?: string | null | undefined
    }
  | {
      readonly subjectKind: 'diagnostic-closure' | 'patient'
      readonly subjectId: string
      readonly patientId: string
      readonly organizationId: string
      readonly practitionerRoleId: string
      readonly sourceKind: 'followup-claim'
      readonly sourceReference?: string | null | undefined
    }

export type RecordLongitudinalUnitPoolInput =
  | {
      readonly subjectKind: 'diagnostic-closure'
      readonly subjectId: string
      readonly patientId: string
      readonly organizationId: string
      readonly sourceKind: 'diagnostic-closure-open' | 'escalation-pool'
      readonly sourceReference?: string | null | undefined
    }
  | {
      readonly subjectKind: 'care-plan'
      readonly subjectId: string
      readonly patientId: string
      readonly organizationId: string
      readonly sourceKind: 'care-plan-activation' | 'escalation-pool'
      readonly sourceReference?: string | null | undefined
    }
  | {
      readonly subjectKind: 'patient'
      readonly subjectId: string
      readonly patientId: string
      readonly organizationId: string
      readonly sourceKind: 'escalation-pool'
      readonly sourceReference?: string | null | undefined
    }

export interface RecordBackupDoctorTakeoverInput {
  readonly subjectKind: 'diagnostic-closure' | 'care-plan' | 'patient'
  readonly subjectId: string
  readonly patientId: string
  readonly organizationId: string
  readonly practitionerRoleId: string
  readonly sourceReference?: string | null | undefined
}

export interface RestoreLongitudinalAttendingInput {
  readonly subjectKind: 'diagnostic-closure' | 'care-plan'
  readonly subjectId: string
}

export interface CloseLongitudinalSubjectInput {
  readonly subjectKind: 'diagnostic-closure' | 'care-plan'
  readonly subjectId: string
}

export interface CloseLongitudinalSubjectResult {
  readonly completedAttendings: readonly CareTeamAssignment[]
  readonly endedAssignments: readonly CareTeamAssignment[]
}

export interface CareTeamWritePort {
  recordOutpatientUnitPool(
    context: ActorContext,
    input: RecordOutpatientUnitPoolInput,
  ): CareTeamAssignment
  claimOutpatientAttending(
    context: ActorContext,
    input: ClaimOutpatientAttendingInput,
  ): CareTeamAssignment
  completeOutpatientAttending(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    input: CompleteOutpatientAttendingInput,
  ): CareTeamAssignment | undefined
  recordInpatientAdmissionPool(
    context: ActorContext,
    input: RecordInpatientAdmissionPoolInput,
  ): CareTeamAssignment
  recordInpatientWardTransfer(
    context: ActorContext,
    input: RecordInpatientWardTransferInput,
  ): {
    readonly previousPool: CareTeamAssignment | undefined
    readonly activePool: CareTeamAssignment
  }
  recordLongitudinalAttending(
    context: ActorContext,
    input: RecordLongitudinalAttendingInput,
  ): CareTeamAssignment
  recordFollowupNurse(
    context: ActorContext,
    input: RecordFollowupNurseInput,
  ): CareTeamAssignment
  recordLongitudinalUnitPool(
    context: ActorContext,
    input: RecordLongitudinalUnitPoolInput,
  ): CareTeamAssignment
  recordBackupDoctorTakeover(
    context: ActorContext,
    input: RecordBackupDoctorTakeoverInput,
  ): CareTeamAssignment
  restoreLongitudinalAttending(
    context: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>,
    input: RestoreLongitudinalAttendingInput,
  ): CareTeamAssignment | undefined
  closeLongitudinalSubject(
    context: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>,
    input: CloseLongitudinalSubjectInput,
  ): CloseLongitudinalSubjectResult
}

export const CARE_TEAM_WRITE_PORT = createPortToken<CareTeamWritePort>('identity.care-team-write', {
  owner: 'identity',
  description: 'Synchronous in-transaction write port for outpatient, inpatient, and longitudinal care_team_assignment projection maintenance',
})

export interface CareTeamTransferBlockerInput {
  readonly workspaceId: string
  readonly epoch: string
  readonly patientId: string
  readonly subjectKind: CareTeamSubjectKind
  readonly subjectId: string
  readonly assignmentId: string
  readonly fromPractitionerRoleId: string
  readonly targetPractitionerRoleId: string
  readonly actor: ActorContext
}

export interface CareTeamTransferBlockReason {
  readonly code: string
  readonly message: string
  readonly status?: 403 | 409 | 422
}

/**
 * 转交前置阻塞守卫扩展点：默认空操作；高层模块（如待签批变更）在 link 阶段注入执行中守卫（如 409 CHANGESET_EXECUTING）。
 */
export type CareTeamTransferBlocker = (
  input: CareTeamTransferBlockerInput,
) => CareTeamTransferBlockReason | void

export interface CareTeamServicePort extends CareTeamWritePort {
  assertPlanRole(actor: ActorContext, roleId: string, code: 'outpatient-doctor' | 'followup-nurse', organizationId: string): void
  activeClosureBackup(actor: ActorContext, closureId: string): string | undefined
  findOutpatientCaseId(scope: Pick<ActorContext, 'workspaceId' | 'epoch'>, assignmentId: string): string | undefined
  listAssignments(
    actor: ActorContext,
    query: ListCareTeamAssignmentsQuery,
  ): ListCareTeamAssignmentsResponse
  transferOutpatientAttending(input: {
    readonly actor: ActorContext
    readonly idempotencyKey: string
    readonly transfer: TransferCareTeamInput
  }): TransferCareTeamResponse
  registerTransferBlocker(blocker: CareTeamTransferBlocker): () => void
}

export const CARE_TEAM_SERVICE_PORT = createPortToken<CareTeamServicePort>('identity.care-team', {
  owner: 'identity',
  description: 'Care team projection query, outpatient attending transfer command, and transfer blocker extension point',
})

export interface OutpatientCareTeamResponsibilitySyncInput {
  readonly workspaceId: string
  readonly epoch: string
  readonly caseId: string
  readonly fromPractitionerRoleId: string
  readonly toPractitionerRoleId: string
  readonly assignedAt: string
}

export interface OutpatientCareTeamResponsibilityPort {
  syncTransferredResponsibility(input: OutpatientCareTeamResponsibilitySyncInput): void
}

export const OUTPATIENT_CARE_TEAM_RESPONSIBILITY_PORT =
  createPortToken<OutpatientCareTeamResponsibilityPort>(
    'identity.outpatient-care-team-responsibility',
    {
      owner: 'identity',
      description: 'Optional reverse port registered by outpatient to synchronously update outpatient_case_responsibility inside care-team.transfer transactions',
    },
  )

export interface SubjectAccessDecision {
  readonly canRead: boolean
  readonly canWrite: boolean
  /** 门诊单元池待接诊病例允许认领（开始首诊／首条对话），但未认领前不授予常规写权限。 */
  readonly canClaim: boolean
  /** 是否处于交班只读期且当前无生效写权限。 */
  readonly handoffReadonly: boolean
  readonly readonlyUntil?: string | undefined
  readonly source:
    | 'personal-responsibility'
    | 'unit-pool'
    | 'task-linked'
    | 'system-scope'
    | 'denied'
}

export interface PatientAccessDecision {
  readonly canRead: boolean
  readonly canWrite: boolean
  readonly source:
    | 'personal-responsibility'
    | 'unit-pool'
    | 'registrar-identity'
    | 'task-linked'
    | 'system-scope'
    | 'denied'
}

export interface AdminTaskScope {
  readonly kind: 'report-correction'
  readonly requestKind?: 'laboratory' | 'imaging' | 'pathology' | 'examination' | undefined
  readonly requestId?: string | undefined
  readonly diagnosticReportId?: string | undefined
}

export interface AccessTaskContributor {
  readonly id: string
  readonly ownerModuleId: string
  readonly roles: ReadonlySet<string>
  evaluateSubject?(
    actor: ActorContext,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly patientId?: string | undefined
      readonly currentBusinessTime: string
      readonly currentBusinessTimeUtc: string
    },
  ): { readonly canRead: boolean; readonly canWrite: boolean } | undefined
  evaluateAdminTask?(
    actor: ActorContext,
    task: AdminTaskScope,
  ): boolean
  buildSubjectPredicate?(
    actor: ActorContext,
    refs: SubjectSqlColumnRefs,
    context: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly mode: 'read' | 'write'
      readonly currentBusinessTime: string
      readonly currentBusinessTimeUtc: string
    },
  ): SqlPredicate | undefined
  buildPatientPredicate?(
    actor: ActorContext,
    refs: PatientSqlColumnRefs,
    context: {
      readonly currentBusinessTime: string
      readonly currentBusinessTimeUtc: string
    },
  ): SqlPredicate | undefined
}

export interface AccessJudgmentPort extends FhirAccessPredicatePort {
  evaluateSubjectAccess(
    actor: ActorContext,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
  ): SubjectAccessDecision
  assertSubjectRead(
    actor: ActorContext,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
  ): SubjectAccessDecision
  assertSubjectWrite(
    actor: ActorContext,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
  ): SubjectAccessDecision
  assertSubjectClaimOrWrite(
    actor: ActorContext,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
  ): SubjectAccessDecision
  assertOutpatientClaimOrWrite(
    actor: ActorContext,
    input: {
      readonly caseId: string
      readonly patientId?: string | undefined
    },
  ): SubjectAccessDecision
  evaluatePatientAccess(
    actor: ActorContext,
    patientId: string,
    options?: { readonly includeRegistrarHospitalWide?: boolean | undefined },
  ): PatientAccessDecision
  assertPatientRead(
    actor: ActorContext,
    patientId: string,
    options?: { readonly includeRegistrarHospitalWide?: boolean | undefined },
  ): PatientAccessDecision
  assertPatientWrite(
    actor: ActorContext,
    patientId: string,
  ): PatientAccessDecision
  assertAdminTaskAllowed(actor: ActorContext, task: AdminTaskScope): void
  buildOutpatientQueueAccessPredicate(
    actor: ActorContext,
    refs: {
      readonly workspaceIdExpr: string
      readonly epochExpr: string
      readonly caseIdExpr: string
      readonly patientIdExpr: string
      readonly statusExpr: string
    },
  ): SqlPredicate
  buildOutpatientCompletedAccessPredicate(
    actor: ActorContext,
    refs: {
      readonly workspaceIdExpr: string
      readonly epochExpr: string
      readonly caseIdExpr: string
      readonly patientIdExpr: string
    },
    options?: {
      readonly completedFrom?: string | undefined
      readonly completedTo?: string | undefined
    },
  ): {
    readonly predicate: SqlPredicate
    readonly completedAtExpr: string
  }
  registerTaskContributor(contributor: AccessTaskContributor): () => void
}

export const ACCESS_JUDGMENT_PORT = createPortToken<AccessJudgmentPort>('identity.access-judgment', {
  owner: 'identity',
  description: 'Unified clinical access judgment port (personal responsibility, unit pool, module task contributors, SQL pushdown predicates)',
})
