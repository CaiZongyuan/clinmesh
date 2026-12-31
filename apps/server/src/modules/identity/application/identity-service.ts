import { z } from 'zod'
import { BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID } from '../domain/system-principals.ts'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { hashPassword } from 'better-auth/crypto'
import type { RoleCode } from '@clinmesh/contracts/his'
import {
  isDemoProfileCapabilityDisabled,
  resolveDemoProfile,
  type ContractModuleId,
  type DemoProfileCapabilityKey,
  type DemoProfileId,
} from '@clinmesh/contracts/runtime-assembly'
import {
  launchRoleSelectionResponseSchema,
  type LaunchSignatureMode,
} from '@clinmesh/contracts/launch'
import type {
  PatientEncounterFeedPayload,
  PatientEncounterFeedPort,
  StaffIdentityPort,
  StaffIdentityQueryInput,
  StaffIdentityRecord,
} from '@clinmesh/contracts/narrow-ports'
import {
  isBuiltinAssistantFixedRuleOperation,
} from '@clinmesh/contracts/agent-capabilities'
import {
  isHumanOnlyNoAgentGrantOperation,
  isTier2ProposableOperation,
  matchHisOperation,
  type HisOperationDefinition,
  type HisOperationWorld,
} from '@clinmesh/contracts/his-operations'
import {
  createStaffAccountInputSchema,
  createStaffAccountResponseDataSchema,
  isInpatientWardRequiredRole,
  staffAccountListResponseSchema,
  staffActivationCompleteInputSchema,
  staffActivationCompleteResponseSchema,
  type CreateStaffAccountInput,
  type CreateStaffAccountResponse,
  type StaffAccountListResponse,
  type StaffAccountRoleBinding,
  type StaffAccountSummary,
  type StaffActivationCompleteInput,
  type StaffActivationCompleteResponse,
  type StaffDepartmentOption,
  type StaffWardOption,
} from '@clinmesh/contracts/staff-accounts'
import {
  agentCapabilityContextSchema,
  agentCapabilityGrantListSchema,
  agentCapabilityGrantSchema,
  agentCapabilityGrantViewSchema,
  agentClientListSchema,
  agentClientSchema,
  revokedAgentCapabilityGrantSchema,
} from '@clinmesh/contracts/agent'
import {
  FhirRepository,
  WorkspaceContextError,
  WorkspaceRepository,
  assertDemoProfileCapabilityAllowed,
  getInProcessDelegatedSessionRequest,
  getInProcessProposalDispatchContext,
  readFromDatabaseFileReadOnly,
  type ActorContext,
  type AutoProposalVerifierPort,
  type ClinMeshDatabase,
  type CommandExecutor,
  type DelegatedSessionVerifierPort,
  type DeploymentPolicyGuard,
  type InProcessProposalDispatchContext,
  type ReadonlySqliteDriver,
  type RepositoryContext,
  type VerifiedDelegatedSession,
} from '../../../kernel/index.ts'
import {
  DEFAULT_DEMO_PASSWORD,
  DOCTOR_TASK_CONTEXT_OPERATIONS,
  IdentityError,
  STAFF_ACTIVATION_TTL_MS,
  assertOperationGatewayPolicy,
  assertValidStaffPassword,
  computeOperationCatalogHash,
  evaluateAgentGrantStatus,
  generateStaffActivationCode,
  getOperationCatalogIndex,
  hashAgentToken,
  hashStaffActivationCode,
  isAgentGrantOperationIdentityAllowed,
  parseBearerAgentToken,
  syntheticAccounts,
} from '../domain/accounts.ts'
import { assertChannelScope, assertSystemPrincipalOperationAllowed, isSimulationSystemActor } from '../domain/system-principals.ts'
import {
  extractRequestPractitionerRoleId,
  requiresPractitionerRoleHeader,
} from '../domain/request-practitioner-role.ts'
import { getBoundHttpRequestMeta } from './request-meta.ts'
import {
  assertLaunchPatientEncounterConsistent,
  buildLaunchWorkbenchRedirectUrl,
  matchLaunchPractitionerRoles,
  normalizeLaunchTicketContext,
  resolveLaunchTransportPolicy,
  serializeLaunchSessionCookie,
  type LaunchCandidateRole,
  type LaunchPatientIdentityView,
  type LaunchTransportPolicy,
  type NonAdminLaunchCandidateRole,
} from '../domain/launch-context.ts'
import {
  createBetterAuth,
  type BetterAuthPasswordHasher,
} from '../infra/better-auth-adapter.ts'
import {
  IdentityRepository,
  hasActiveAdministratorOnDriver,
  type ActiveAgentTokenRow,
  type AgentClientRow,
  type AgentGrantBaseRow,
} from '../infra/identity-repository.ts'
import {
  LaunchTicketVerifier,
  type LaunchConfig,
} from '../infra/launch-ticket-verifier.ts'
import {
  BETTER_AUTH_CREDENTIAL_PROVIDER_ID,
  BETTER_AUTH_LOCAL_CREDENTIAL_ISSUER,
  DEFAULT_DEMO_ACCOUNT_SCRYPT_HASHES,
} from '../infra/prehashed-demo-accounts.ts'
import { createInternalStaffIdentityProvider } from './staff-identity-port.ts'
import type {
  CreateAgentGrantInput,
  IdentityPort,
  LaunchContextExchangeInput,
  LaunchContextExchangeResult,
  OutpatientLaunchDirectIntakePort,
  ProvisionDiagnosticSystemActorsInput,
  ResolveSessionContextOptions,
  ResolveSystemActorInput,
  ResolvedSessionContext,
  SeedSyntheticAccountsInput,
} from '../ports.ts'

/**
 * 可复用的工作区初始化原语：幂等预置全部工作区系统主体（`actor-lis-system`、
 * `actor-ris-system`、`actor-pathology-system`、`actor-system-background`，`kind = 'system'`）
 * 以及内置临床助手主体（`actor-clinician-assistant`，`kind = 'agent'`）。
 * 由沙箱演示安装与真实世界空库初始化共同复用。
 */
export function provisionWorkspaceSystemActors(
  database: ClinMeshDatabase,
  input: ProvisionDiagnosticSystemActorsInput,
  options: { readonly now?: () => Date; readonly workspaces?: WorkspaceRepository } = {},
): void {
  const workspaces = options.workspaces ?? new WorkspaceRepository(database)
  const createdAt = input.createdAt
    ?? workspaces.getWorkspaceState(input.workspaceId)?.createdAt
    ?? (options.now ?? (() => new Date()))().toISOString()
  new IdentityRepository(database).ensureWorkspaceSystemActors({
    createdAt,
    workspaceId: input.workspaceId,
  })
}

/**
 * Compatibility alias for `provisionWorkspaceSystemActors` that provisions all
 * active workspace system principals (diagnostic + `actor-system-background`).
 */
export function provisionWorkspaceDiagnosticSystemActors(
  database: ClinMeshDatabase,
  input: ProvisionDiagnosticSystemActorsInput,
  options: { readonly now?: () => Date; readonly workspaces?: WorkspaceRepository } = {},
): void {
  provisionWorkspaceSystemActors(database, input, options)
}

export function hasActiveWorkspaceAdministrator(
  database: ClinMeshDatabase,
  workspaceId: string,
): boolean {
  return new IdentityRepository(database).hasActiveAdministrator(workspaceId)
}

/**
 * 在既有只读驱动快照上校验指定真实工作区是否存在至少一名已激活人类管理员（供单次快照预检复用）。
 */
export function hasActiveWorkspaceAdministratorOnDriver(
  driver: ReadonlySqliteDriver,
  workspaceId: string,
): boolean {
  return hasActiveAdministratorOnDriver(driver, workspaceId)
}

/**
 * 零写入只读启动前预检：不打开可写连接、不建 WAL/SHM 旁路文件，校验既有库文件内
 * 指定真实工作区是否存在至少一名已激活人类管理员。
 */
export function hasActiveWorkspaceAdministratorInFileReadOnly(
  databasePath: string,
  workspaceId: string,
): boolean {
  return readFromDatabaseFileReadOnly(
    databasePath,
    driver => hasActiveWorkspaceAdministratorOnDriver(driver, workspaceId),
  )
}

export function countIdentityUsers(database: ClinMeshDatabase): number {
  return new IdentityRepository(database).countUsers()
}

export interface ProvisionInitialAdministratorAccountInput {
  readonly createdAtIso: string
  readonly displayName: string
  readonly email: string
  readonly locationId: string
  readonly nowMs: number
  readonly organizationId: string
  readonly passwordHash: string
  readonly practitionerId: string
  readonly practitionerRoleId: string
  readonly workspaceId: string
}

export interface ProvisionedInitialAdministrator {
  readonly userId: string
  readonly actorId: string
  readonly membershipId: string
  readonly practitionerId: string
  readonly practitionerRoleId: string
  readonly email: string
  readonly displayName: string
}

/**
 * 为真实世界初始化原子落库首位人类管理员账号与岗位绑定。
 * 调用方须先通过 Better Auth 密码哈希器生成 `passwordHash`，绝不向数据库写入明文密码。
 */
export function provisionInitialAdministratorAccount(
  database: ClinMeshDatabase,
  input: ProvisionInitialAdministratorAccountInput,
): ProvisionedInitialAdministrator {
  const repository = new IdentityRepository(database)
  const normalizedEmail = input.email.trim().toLowerCase()
  const userId = randomUUID()
  const accountRowId = randomUUID()
  const actorId = `actor-admin-${randomUUID()}`
  const membershipId = `membership-admin-${randomUUID()}`
  repository.createInitialAdministratorAccount({
    accountRowId,
    actorId,
    createdAtIso: input.createdAtIso,
    displayName: input.displayName.trim(),
    email: normalizedEmail,
    locationId: input.locationId,
    membershipId,
    nowMs: input.nowMs,
    organizationId: input.organizationId,
    passwordHash: input.passwordHash,
    practitionerId: input.practitionerId,
    practitionerRoleId: input.practitionerRoleId,
    userId,
    workspaceId: input.workspaceId,
  })
  return {
    userId,
    actorId,
    membershipId,
    practitionerId: input.practitionerId,
    practitionerRoleId: input.practitionerRoleId,
    email: normalizedEmail,
    displayName: input.displayName.trim(),
  }
}

export interface IdentityServiceOptions {
  authBaseUrl: string
  authSecret: string
  commands: CommandExecutor
  deploymentPolicy?: DeploymentPolicyGuard | undefined
  /** Optional test-only world override; when omitted, world mode is read from `workspace.world_mode`. */
  currentWorld?: HisOperationWorld
  fhir?: FhirRepository
  workspaces?: WorkspaceRepository
  now?: () => Date
  /** Test-only operation catalog override for unit-testing world/identity policy rules. */
  operations?: readonly HisOperationDefinition[]
  /** Test-only password hasher override; omitted in production and auth-security tests to preserve standard scrypt. */
  passwordHasher?: BetterAuthPasswordHasher
  /** Optional clinical-room launch ticket verification & embed security config. */
  launch?: LaunchConfig
  /** Optional direct-intake hook invoked only when an outpatient-doctor launches with patient/encounter context. */
  outpatientLaunchDirectIntake?: OutpatientLaunchDirectIntakePort
  /** Optional delegated session verifier port (test fixture in W3-8, built-in assistant in W3-9). */
  delegatedSessionVerifier?: DelegatedSessionVerifierPort | undefined
  trustedOrigins: string[]
}

export interface LaunchPortResolver {
  readonly getStaffIdentityPort: () => StaffIdentityPort | undefined
  readonly getPatientEncounterFeedPort: () => PatientEncounterFeedPort | undefined
  readonly getOutpatientDirectIntakePort: () => OutpatientLaunchDirectIntakePort | undefined
}

interface ResolvedRoleEntry {
  readonly actorId: string
  readonly epoch: string
  readonly locationId: string
  readonly locationName: string | null
  readonly membershipId: string
  readonly organizationId: string
  readonly practitionerId: string
  readonly practitionerName: string
  readonly practitionerRoleId: string
  readonly roleCode: RoleCode
  readonly scenarioRunId: string
  readonly worldMode: HisOperationWorld
  readonly workspaceId: string
}

function parseResourceJson(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined
  const parsed: unknown = JSON.parse(raw)
  return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
}

function extractPractitionerName(resource: Record<string, unknown> | undefined): string | undefined {
  if (resource === undefined || !Array.isArray(resource.name)) return undefined
  const first = resource.name[0] as { text?: unknown } | undefined
  return typeof first?.text === 'string' && first.text.length > 0 ? first.text : undefined
}

function extractLocationName(resource: Record<string, unknown> | undefined): string | null {
  if (resource === undefined) return null
  return typeof resource.name === 'string' && resource.name.length > 0 ? resource.name : null
}

function extractOrganizationReferenceId(reference: unknown): string | undefined {
  if (typeof reference !== 'object' || reference === null || !('reference' in reference)) return undefined
  const value = (reference as { reference?: unknown }).reference
  if (typeof value !== 'string') return undefined
  const match = /^Organization\/([A-Za-z0-9.-]{1,64})$/.exec(value)
  return match?.[1]
}

function extractPatientReferenceId(reference: unknown): string | undefined {
  if (typeof reference !== 'object' || reference === null || !('reference' in reference)) return undefined
  const value = (reference as { reference?: unknown }).reference
  if (typeof value !== 'string') return undefined
  const match = /^Patient\/([A-Za-z0-9.-]{1,64})$/.exec(value)
  return match?.[1]
}

function extractLocationPhysicalTypeCodes(resource: Record<string, unknown>): string[] {
  const form = resource.form
  if (typeof form !== 'object' || form === null || !('coding' in form)) return []
  const coding = (form as { coding?: unknown }).coding
  if (!Array.isArray(coding)) return []
  const codes: string[] = []
  for (const item of coding) {
    if (typeof item === 'object' && item !== null && 'code' in item) {
      const code = (item as { code?: unknown }).code
      if (typeof code === 'string' && code.length > 0) codes.push(code)
    }
  }
  return codes
}

function defaultDepartmentWorkspaceLocationId(departmentId: string): string {
  const hash = createHash('sha256').update(departmentId).digest('hex').slice(0, 16)
  return `loc-org-${hash}`
}

export class IdentityService implements IdentityPort {
  readonly auth: ReturnType<typeof createBetterAuth>
  #bootedModules: readonly ContractModuleId[] | undefined = undefined
  #demoProfile: DemoProfileId = 'full-hospital'
  readonly #authBaseUrl: string
  readonly #catalogHash: string
  readonly #commands: CommandExecutor
  readonly #deploymentPolicy: DeploymentPolicyGuard | undefined
  readonly #currentWorldOverride: HisOperationWorld | undefined
  readonly #directOutpatientLaunchIntake: OutpatientLaunchDirectIntakePort | undefined
  readonly #fhir: FhirRepository
  readonly #hasCustomPasswordHasher: boolean
  readonly #launchVerifier: LaunchTicketVerifier
  readonly #now: () => Date
  readonly #operations: readonly HisOperationDefinition[] | undefined
  readonly #operationsById: ReadonlyMap<string, HisOperationDefinition>
  readonly #passwordHasher: BetterAuthPasswordHasher | undefined
  readonly #repository: IdentityRepository
  readonly #trustedOrigins: Set<string>
  readonly #defaultDelegatedSessionVerifier: DelegatedSessionVerifierPort
  readonly #workspaces: WorkspaceRepository
  #autoProposalVerifier: AutoProposalVerifierPort | undefined
  #delegatedSessionVerifier: DelegatedSessionVerifierPort | undefined
  #launchPortResolver: LaunchPortResolver | undefined

  constructor(database: ClinMeshDatabase, options: IdentityServiceOptions) {
    this.#authBaseUrl = options.authBaseUrl
    this.#repository = new IdentityRepository(database)
    this.#workspaces = options.workspaces ?? new WorkspaceRepository(database)
    this.#fhir = options.fhir ?? new FhirRepository(database, options.now === undefined ? {} : { now: options.now })
    this.#commands = options.commands
    this.#deploymentPolicy = options.deploymentPolicy
    this.#currentWorldOverride = options.currentWorld
    this.#directOutpatientLaunchIntake = options.outpatientLaunchDirectIntake
    this.#defaultDelegatedSessionVerifier = this.#createBuiltinDelegatedSessionVerifier()
    this.#delegatedSessionVerifier = options.delegatedSessionVerifier ?? this.#defaultDelegatedSessionVerifier
    this.#hasCustomPasswordHasher = options.passwordHasher !== undefined
    this.#passwordHasher = options.passwordHasher
    this.#launchVerifier = new LaunchTicketVerifier({
      authSecret: options.authSecret,
      ...(options.launch === undefined ? {} : { launch: options.launch }),
    })
    this.#operations = options.operations
    this.#operationsById = getOperationCatalogIndex(options.operations).byId
    this.#catalogHash = computeOperationCatalogHash(options.operations)
    this.#now = options.now ?? (() => new Date())
    this.#trustedOrigins = new Set(options.trustedOrigins)
    this.auth = createBetterAuth(database, {
      authBaseUrl: options.authBaseUrl,
      authSecret: options.authSecret,
      ...(options.passwordHasher === undefined ? {} : { passwordHasher: options.passwordHasher }),
      trustedOrigins: options.trustedOrigins,
    })
  }

  attachLaunchPorts(resolver: LaunchPortResolver): void {
    this.#launchPortResolver = resolver
  }

  attachAutoProposalVerifier(verifier: AutoProposalVerifierPort): void {
    this.#autoProposalVerifier = verifier
  }

  attachDelegatedSessionVerifier(verifier: DelegatedSessionVerifierPort | undefined): void {
    this.#delegatedSessionVerifier = verifier ?? this.#defaultDelegatedSessionVerifier
  }

  consultationGrant(context: ActorContext, encounterId: string) {
    const workspace = this.#workspaces.getWorkspaceState(context.workspaceId)
    if (!workspace || this.#resolveWorldMode(workspace.worldMode) !== 'sandbox'
      || context.roleCode !== 'outpatient-doctor' || !context.practitionerRoleId
      || this.modelTaskContextStatus(context) !== 'active') return undefined
    return this.#repository.consultationGrant(context, encounterId, workspace.policyVersion,
      this.#catalogHash, this.#now().toISOString()) ?? null
  }

  changeConsultationGrant(context: ActorContext, encounterId: string, enabled: boolean, idempotencyKey: string) {
    const practitionerRoleId = context.practitionerRoleId
    if ((context.actorKind ?? 'human') !== 'human' || !practitionerRoleId || context.delegatingActorId) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '仅医生本人可更改代问授权')
    }
    this.#commands.execute({
      context, idempotencyKey, expectedVersions: {}, input: { encounterId, enabled },
      operation: enabled ? 'consultation.assistant.grant' : 'consultation.assistant.revoke',
      dataSchema: z.object({ grantId: z.uuid().nullable() }),
    }, () => {
      const current = this.consultationGrant(context, encounterId)
      const workspace = this.#workspaces.getWorkspaceState(context.workspaceId)
      if (current === undefined || !workspace) throw new IdentityError('ROLE_NOT_ALLOWED', '无法更改代问授权')
      if (!!current === enabled) return { data: { grantId: current }, effects: [] }
      const createdAt = this.#now().toISOString()
      const grantId = current ?? randomUUID()
      if (enabled) {
        let agentClientId = this.#repository.assistantClientId(context.workspaceId)
        if (!agentClientId) {
          agentClientId = randomUUID()
          this.#repository.insertAgentClient({ agentClientId, workspaceId: context.workspaceId,
            actorId: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID, name: '内置临床助手', createdAt, createdByActorId: context.actorId })
        }
        // 内置授权只随就诊有效，不签发可供外部客户端使用的令牌。
        this.#repository.insertAgentGrant({
          agentClientId, grantId, createdAt, createdByActorId: context.actorId, practitionerRoleId,
          workspaceId: context.workspaceId, epoch: context.epoch, scenarioRunId: context.scenarioRunId,
          consultationEncounterId: encounterId, operationIds: ['encounter.consultation.ask'], purpose: 'assist',
          catalogHash: this.#catalogHash, policyVersion: workspace.policyVersion,
          tokenHash: randomBytes(32).toString('hex'), expiresAt: '9999-12-31T23:59:59.999Z',
        })
      } else {
        this.#repository.revokeAgentGrant(context.workspaceId, context.epoch, grantId, createdAt)
      }
      return { data: { grantId }, effects: [{ kind: enabled ? 'created' : 'updated',
        reference: `AgentGrant/${grantId}`, versionId: enabled ? '1' : '2' }] }
    })
  }

  hasStoredAssistantBinding(input: Parameters<IdentityRepository['hasStoredAssistantBinding']>[0]): boolean {
    return this.#repository.hasStoredAssistantBinding(input)
  }

  verifyDelegatedSession(input: {
    readonly actorId: string
    readonly delegatedSessionId: string
    readonly delegatingActorId: string
    readonly epoch: string
    readonly practitionerRoleId: string
    readonly workspaceId: string
  }): boolean {
    return this.#delegatedSessionVerifier?.verifySession(input) === true
  }

  hasActiveGrantProposeOperation(
    scope: RepositoryContext,
    grantId: string,
    operationId: string,
  ): boolean {
    return this.#repository.hasAgentGrantOperation(
      scope.workspaceId,
      scope.epoch,
      grantId,
      operationId,
      'propose',
    )
  }

  announceLaunchStartupStatus(): void {
    this.#launchVerifier.announceStartupStatus()
  }

  getLaunchSignatureMode(): LaunchSignatureMode {
    return this.#launchVerifier.mode
  }

  getLaunchFrameAncestors(): readonly string[] {
    return this.#launchVerifier.allowedFrameAncestors
  }

  purgeExpiredLaunchTickets(): number {
    const cutoffIso = new Date(
      this.#now().getTime() - this.#launchVerifier.clockToleranceSeconds * 1_000,
    ).toISOString()
    return this.#repository.purgeExpiredLaunchTicketJtis(cutoffIso)
  }

  doctorTaskContextStatus(context: ActorContext): 'active' | 'inactive' | 'superseded' {
    return this.#doctorTaskContextStatus(context, DOCTOR_TASK_CONTEXT_OPERATIONS)
  }

  modelTaskContextStatus(
    context: ActorContext,
    operations: readonly string[] = [],
  ): 'active' | 'inactive' | 'superseded' {
    return this.#doctorTaskContextStatus(context, operations, false)
  }

  #doctorTaskContextStatus(
    context: ActorContext,
    operations: readonly string[],
    doctorOnly = true,
  ): 'active' | 'inactive' | 'superseded' {
    try {
      this.#workspaces.assertCurrent(context, context.scenarioRunId)
    } catch (error) {
      if (error instanceof WorkspaceContextError) return 'superseded'
      throw error
    }
    try {
      this.#workspaces.assertActive(context, context.scenarioRunId)
    } catch (error) {
      if (error instanceof WorkspaceContextError) return 'inactive'
      throw error
    }
    if (doctorOnly && context.roleCode !== 'outpatient-doctor') return 'inactive'
    const workspace = this.#workspaces.getWorkspaceState(context.workspaceId)
    if (workspace === undefined) return 'inactive'
    const currentWorld = this.#resolveWorldMode(workspace.worldMode)
    const nowIso = this.#now().toISOString()

    if (context.actorKind === 'agent') {
      if (
        context.delegatedSessionId !== undefined
        && context.delegatedSessionId !== null
        && context.delegatingActorId !== undefined
        && context.delegatingActorId !== null
      ) {
        if (
          this.#delegatedSessionVerifier === undefined
          || !this.#delegatedSessionVerifier.verifySession({
            actorId: context.actorId,
            delegatedSessionId: context.delegatedSessionId,
            delegatingActorId: context.delegatingActorId,
            epoch: context.epoch,
            practitionerRoleId: context.practitionerRoleId ?? '',
            workspaceId: context.workspaceId,
          })
        ) {
          return 'inactive'
        }
        if (context.autoProposalId !== undefined) {
          const verified = this.#autoProposalVerifier?.isAutoProposalAuthorizedForBackground({
            actorId: context.actorId,
            delegatedSessionId: context.delegatedSessionId,
            epoch: context.epoch,
            operations,
            proposalId: context.autoProposalId,
            workspaceId: context.workspaceId,
          })
          if (!verified?.ok || verified.operationId === undefined) return 'inactive'
          const op = this.#operationsById.get(verified.operationId)
          if (op === undefined) return 'inactive'
          if (!op.worlds.includes(currentWorld) || !op.roles.includes(context.roleCode as RoleCode)) {
            return 'inactive'
          }
          return 'active'
        }
        if (operations.length === 0) return 'active'
        return operations.some((operationId) => {
          const op = this.#operationsById.get(operationId)
          return op !== undefined
            && !isHumanOnlyNoAgentGrantOperation(op.id)
            && op.identities.includes('agent')
            && isBuiltinAssistantFixedRuleOperation(op)
            && op.worlds.includes(currentWorld)
            && op.roles.includes(context.roleCode as RoleCode)
        })
          ? 'active'
          : 'inactive'
      }

      if (context.agentGrantId !== undefined && context.autoProposalId !== undefined) {
        const verified = this.#autoProposalVerifier?.isAutoProposalAuthorizedForBackground({
          actorId: context.actorId,
          agentGrantId: context.agentGrantId,
          epoch: context.epoch,
          operations,
          proposalId: context.autoProposalId,
          workspaceId: context.workspaceId,
        })
        if (!verified?.ok || verified.operationId === undefined) return 'inactive'
        const op = this.#operationsById.get(verified.operationId)
        if (op === undefined) return 'inactive'
        if (!op.worlds.includes(currentWorld) || !op.roles.includes(context.roleCode as RoleCode)) {
          return 'inactive'
        }
        const grantActive = this.#repository.isAgentGrantActiveForProposeOperation({
          actorId: context.actorId,
          catalogHash: this.#catalogHash,
          epoch: context.epoch,
          grantId: context.agentGrantId,
          nowIso,
          operationId: verified.operationId,
          practitionerRoleId: context.practitionerRoleId ?? '',
          roleCode: context.roleCode,
          scenarioRunId: context.scenarioRunId,
          workspaceId: context.workspaceId,
          workspacePolicyVersion: workspace.policyVersion,
        })
        return grantActive ? 'active' : 'inactive'
      }
    }

    const authorized = this.#repository.isActorContextAuthorized({
      catalogHash: this.#catalogHash,
      context,
      currentWorld,
      nowIso,
      operations,
      ...(this.#operations === undefined ? {} : { operationsCatalog: this.#operations }),
      workspacePolicyVersion: workspace.policyVersion,
    })
    return authorized ? 'active' : 'inactive'
  }

  handle(request: Request): Promise<Response> {
    return this.auth.handler(request)
  }

  assertTrustedMutation(headers: Headers): void {
    if (getInProcessProposalDispatchContext(headers) !== undefined) return
    if (parseBearerAgentToken(headers.get('authorization')) !== undefined && headers.get('cookie') === null) return
    if (headers.get('cookie') === null && this.#delegatedSessionVerifier?.resolveFromHeaders(headers) !== undefined) {
      return
    }
    const origin = headers.get('origin')
    if (origin === null || !this.#trustedOrigins.has(origin)) {
      throw new IdentityError('CSRF_REJECTED', 'The request origin is not trusted')
    }
  }

  async createAgentClient(headers: Headers, input: { name: string }, idempotencyKey: string) {
    const session = await this.#administratorSession(headers)
    return this.#commands.execute({
      context: session.actor,
      dataSchema: agentClientSchema,
      expectedVersions: {},
      idempotencyKey,
      input,
      operation: 'agent-client.create',
    }, () => {
      const agentClientId = randomUUID()
      const actorId = `agent-${randomUUID()}`
      const createdAt = this.#now().toISOString()
      this.#repository.insertAgentClient({
        actorId,
        agentClientId,
        createdAt,
        createdByActorId: session.actor.actorId,
        name: input.name,
        workspaceId: session.actor.workspaceId,
      })
      return {
        data: { actorId, agentClientId, createdAt, name: input.name, status: 'active' as const },
        effects: [{ kind: 'created' as const, reference: `AgentClient/${agentClientId}`, versionId: '1' }],
      }
    }).data
  }

  async listAgentClients(headers: Headers) {
    const session = await this.#administratorSession(headers, false)
    const rows = this.#repository.listAgentClients(session.actor.workspaceId)
    return agentClientListSchema.parse({ items: rows.map(row => this.#agentClient(row)) })
  }

  async getAgentClient(headers: Headers, agentClientId: string) {
    const session = await this.#administratorSession(headers, false)
    const row = this.#repository.getAgentClient(session.actor.workspaceId, agentClientId)
    if (row === undefined) {
      throw new IdentityError('AGENT_CLIENT_NOT_FOUND', 'The Agent Client was not found')
    }
    return this.#agentClient(row)
  }

  async disableAgentClient(headers: Headers, agentClientId: string, idempotencyKey: string) {
    const session = await this.#administratorSession(headers)
    return this.#commands.execute({
      context: session.actor,
      dataSchema: agentClientSchema,
      expectedVersions: {},
      idempotencyKey,
      input: { agentClientId },
      operation: 'agent-client.disable',
    }, () => {
      const row = this.#repository.disableAgentClient(session.actor.workspaceId, agentClientId)
      if (row === undefined) {
        throw new IdentityError('AGENT_CLIENT_NOT_FOUND', 'The Agent Client was not found')
      }
      return {
        data: this.#agentClient(row),
        effects: [{ kind: 'updated' as const, reference: `AgentClient/${agentClientId}`, versionId: '2' }],
      }
    }).data
  }

  async createAgentGrant(headers: Headers, input: CreateAgentGrantInput, idempotencyKey: string) {
    const session = await this.#administratorSession(headers)
    this.#deploymentPolicy?.assertAllowed('external-agent-grants')
    const clientStatus = this.#repository.getAgentClientStatus(session.actor.workspaceId, input.agentClientId)
    if (clientStatus === undefined) {
      throw new IdentityError('AGENT_CLIENT_NOT_FOUND', 'The Agent Client was not found')
    }
    if (clientStatus !== 'active') {
      throw new IdentityError('AGENT_CLIENT_NOT_FOUND', 'The Agent Client is not active')
    }
    const role = session.availableRoles.find(item => item.id === input.practitionerRoleId)
    if (role === undefined) {
      throw new IdentityError('ROLE_NOT_ALLOWED', 'The Practitioner Role is not granted to this administrator')
    }
    const workspace = this.#workspaces.getWorkspaceState(session.actor.workspaceId)
    if (workspace === undefined) {
      throw new IdentityError('AUTHENTICATION_REQUIRED', 'Workspace state is unavailable')
    }
    const currentWorld = this.#resolveWorldMode(workspace.worldMode)
    const purpose = input.purpose ?? 'assist'
    if (purpose === 'evaluation' && currentWorld !== 'sandbox') {
      throw new IdentityError(
        'EVALUATION_GRANT_NOT_ALLOWED',
        'Evaluation Agent Grants are only allowed in the sandbox world',
      )
    }
    const requestedOperations = [...new Set(input.operationIds)]
    const operationIds = [...new Set([
      ...requestedOperations,
      ...(requestedOperations.some(operationId => this.#requireOperation(operationId).mode !== 'query')
        ? ['command.receipt.get']
        : []),
    ])].toSorted()
    const proposeOperationIds = [...new Set(input.proposeOperationIds ?? [])].toSorted()
    const invokeOperationSet = new Set(operationIds)
    for (const operationId of operationIds) {
      const operation = this.#requireOperation(operationId)
      if (!operation.worlds.includes(currentWorld)) {
        throw new IdentityError(
          'OPERATION_WORLD_NOT_ALLOWED',
          `Operation ${operationId} is not available in the ${currentWorld} world`,
        )
      }
      if (!isAgentGrantOperationIdentityAllowed(operation, purpose, currentWorld)) {
        throw new IdentityError(
          'OPERATION_IDENTITY_NOT_ALLOWED',
          `Operation ${operationId} is not allowed for ${purpose} Agent Grants`,
        )
      }
      if (!operation.roles.includes(role.code)) {
        throw new IdentityError(
          'OPERATION_NOT_ALLOWED',
          `Operation ${operationId} is not available to Practitioner Role ${role.code}`,
        )
      }
    }
    for (const operationId of proposeOperationIds) {
      if (invokeOperationSet.has(operationId)) {
        throw new IdentityError(
          'OPERATION_NOT_ALLOWED',
          `Operation ${operationId} cannot appear in both invoke and propose lists`,
        )
      }
      const operation = this.#requireOperation(operationId)
      if (!isTier2ProposableOperation(operation)) {
        throw new IdentityError(
          'OPERATION_NOT_PROPOSABLE',
          `Operation ${operationId} cannot be granted as propose-only`,
        )
      }
      if (!operation.worlds.includes(currentWorld)) {
        throw new IdentityError(
          'OPERATION_WORLD_NOT_ALLOWED',
          `Operation ${operationId} is not available in the ${currentWorld} world`,
        )
      }
      if (!operation.roles.includes(role.code)) {
        throw new IdentityError(
          'OPERATION_NOT_ALLOWED',
          `Operation ${operationId} is not available to Practitioner Role ${role.code}`,
        )
      }
    }
    return this.#commands.execute({
      context: session.actor,
      dataSchema: agentCapabilityGrantSchema,
      expectedVersions: {},
      idempotencyKey,
      input: {
        ...input,
        operationIds,
        ...(proposeOperationIds.length === 0 ? {} : { proposeOperationIds }),
        purpose,
      },
      operation: 'agent-grant.create',
      replay: 'reject',
      storedResponse: response => ({
        ...response,
        data: {
          agentClientId: response.data.agentClientId,
          expiresAt: response.data.expiresAt,
          grantId: response.data.grantId,
          operationIds: response.data.operationIds,
          practitionerRoleId: response.data.practitionerRoleId,
          ...(response.data.proposeOperationIds === undefined
            ? {}
            : { proposeOperationIds: response.data.proposeOperationIds }),
          purpose: response.data.purpose,
        },
      }),
    }, () => {
      const token = `cma_${randomBytes(20).toString('hex')}`
      const grantId = randomUUID()
      const createdAt = this.#now().toISOString()
      const expiresAt = new Date(this.#now().getTime() + input.ttlSeconds * 1_000).toISOString()
      this.#repository.insertAgentGrant({
        agentClientId: input.agentClientId,
        catalogHash: this.#catalogHash,
        createdAt,
        createdByActorId: session.actor.actorId,
        epoch: session.actor.epoch,
        expiresAt,
        grantId,
        operationIds,
        policyVersion: workspace.policyVersion,
        practitionerRoleId: input.practitionerRoleId,
        proposeOperationIds,
        purpose,
        scenarioRunId: session.actor.scenarioRunId,
        tokenHash: hashAgentToken(token),
        workspaceId: session.actor.workspaceId,
      })
      return {
        data: {
          agentClientId: input.agentClientId,
          expiresAt,
          grantId,
          operationIds,
          practitionerRoleId: input.practitionerRoleId,
          ...(proposeOperationIds.length === 0 ? {} : { proposeOperationIds }),
          purpose,
          token,
        },
        effects: [{ kind: 'created' as const, reference: `AgentGrant/${grantId}`, versionId: '1' }],
      }
    }).data
  }

  async listAgentGrants(headers: Headers) {
    const session = await this.#administratorSession(headers, false)
    const rows = this.#repository.listAgentGrants(session.actor.workspaceId)
    return agentCapabilityGrantListSchema.parse({ items: rows.map(row => this.#agentGrant(row)) })
  }

  async getAgentGrant(headers: Headers, grantId: string) {
    const session = await this.#administratorSession(headers, false)
    const row = this.#repository.getAgentGrant(session.actor.workspaceId, grantId)
    if (row === undefined) {
      throw new IdentityError('AGENT_GRANT_NOT_FOUND', 'The Agent Capability Grant was not found')
    }
    return this.#agentGrant(row)
  }

  async resolveActorContext(
    headers: Headers,
    requestedOperation: string,
    options?: Pick<ResolveSessionContextOptions, 'requirePractitionerRoleHeader'>,
  ): Promise<ActorContext> {
    const operationId = requestedOperation === 'evidence.document.original' ? 'evidence.document.list' : requestedOperation
    const dispatch = getInProcessProposalDispatchContext(headers)
    if (dispatch !== undefined) {
      return this.#resolveInProcessProposalActor(dispatch, operationId)
    }
    const token = parseBearerAgentToken(headers.get('authorization'))
    if (token === undefined) {
      const delegated = this.#delegatedSessionVerifier?.resolveFromHeaders(headers)
      if (delegated !== undefined) {
        return this.#resolveDelegatedSessionActor(delegated, operationId)
      }
      const boundMeta = getBoundHttpRequestMeta(headers)
      const catalogOp = this.#operationsById.get(operationId)
      const requireHeader = options?.requirePractitionerRoleHeader
        ?? (boundMeta !== undefined
          ? requiresPractitionerRoleHeader(boundMeta.method, boundMeta.pathname)
          : (catalogOp !== undefined && requiresPractitionerRoleHeader(catalogOp.http.method, catalogOp.http.path)))
      const session = await this.resolveSessionContext(headers, {
        requirePractitionerRoleHeader: requireHeader,
      })
      this.#assertHumanOperationAllowed(session.actor, operationId, {
        auditDeniedRead: true,
        auditOperation: requestedOperation,
        currentWorld: session.worldMode,
      })
      return session.actor
    }
    const { row, worldMode } = this.#resolveValidatedAgentToken(token)
    this.#assertAgentOperationAllowed(row, operationId, worldMode)
    return this.#agentActorContext(row)
  }

  async resolveRequestActor(
    headers: Headers,
    method: string,
    pathname: string,
  ): Promise<ActorContext> {
    const operation = matchHisOperation(method, pathname)
    const dispatch = getInProcessProposalDispatchContext(headers)
    if (dispatch !== undefined) {
      if (operation === undefined) {
        throw new IdentityError('OPERATION_NOT_ALLOWED', 'The dispatched request is not a recognized HIS operation')
      }
      return this.#resolveInProcessProposalActor(dispatch, operation.id)
    }
    if (parseBearerAgentToken(headers.get('authorization')) === undefined) {
      const delegated = this.#delegatedSessionVerifier?.resolveFromHeaders(headers)
      if (delegated !== undefined) {
        if (operation === undefined) {
          throw new IdentityError('OPERATION_NOT_ALLOWED', 'The request is not an allowed delegated Agent operation')
        }
        return this.#resolveDelegatedSessionActor(delegated, operation.id)
      }
      const requireHeader = requiresPractitionerRoleHeader(method, pathname)
      if (operation === undefined) {
        return (await this.resolveSessionContext(headers, {
          requirePractitionerRoleHeader: requireHeader,
        })).actor
      }
      return this.resolveActorContext(headers, operation.id, {
        requirePractitionerRoleHeader: requireHeader,
      })
    }
    if (operation === undefined) {
      throw new IdentityError('OPERATION_NOT_ALLOWED', 'The request is not an allowed Agent operation')
    }
    return this.resolveActorContext(headers, operation.id)
  }

  async resolveReceiptActor(
    headers: Headers,
    method: string,
    pathname: string,
    targetOperationId: string,
  ): Promise<ActorContext> {
    const token = parseBearerAgentToken(headers.get('authorization'))
    const canonicalTargetOperationId = targetOperationId === 'synthetic-case.authored-pack.prepare'
      ? 'admin.authored-case-pack.prepare'
      : targetOperationId
    if (token === undefined) {
      const delegated = this.#delegatedSessionVerifier?.resolveFromHeaders(headers)
      if (delegated !== undefined) {
        const requestOperation = matchHisOperation(method, pathname)
        if (requestOperation === undefined) {
          throw new IdentityError('OPERATION_NOT_ALLOWED', 'The request is not an allowed delegated Agent operation')
        }
        const workspace = this.#workspaces.getWorkspaceState(delegated.workspaceId)
        if (workspace === undefined) {
          throw new IdentityError('AGENT_TOKEN_INVALID', 'The delegated session workspace is unavailable')
        }
        const worldMode = this.#resolveWorldMode(workspace.worldMode)
        if (
          !this.#delegatedSessionVerifier!.verifySession({
            actorId: delegated.actorId,
            delegatedSessionId: delegated.delegatedSessionId,
            delegatingActorId: delegated.delegatingActorId,
            epoch: delegated.epoch,
            practitionerRoleId: delegated.practitionerRoleId,
            workspaceId: delegated.workspaceId,
          })
        ) {
          throw new IdentityError('AGENT_TOKEN_INVALID', 'The delegated session is no longer valid')
        }
        const resolvedRequestOp = this.#requireOperation(requestOperation.id)
        const targetOperation = this.#requireOperation(canonicalTargetOperationId)
        if (!resolvedRequestOp.worlds.includes(worldMode)) {
          throw new IdentityError(
            'OPERATION_WORLD_NOT_ALLOWED',
            `Operation ${resolvedRequestOp.id} is not available in the ${worldMode} world`,
          )
        }
        if (!targetOperation.worlds.includes(worldMode)) {
          throw new IdentityError(
            'OPERATION_WORLD_NOT_ALLOWED',
            `Operation ${targetOperation.id} is not available in the ${worldMode} world`,
          )
        }
        if (!targetOperation.roles.includes(delegated.roleCode)) {
          throw new IdentityError(
            'ROLE_NOT_ALLOWED',
            `Operation ${targetOperation.id} is not available to Practitioner Role ${delegated.roleCode}`,
          )
        }
        const allowedDirectly = !isHumanOnlyNoAgentGrantOperation(targetOperation.id)
          && targetOperation.identities.includes('agent')
          && isBuiltinAssistantFixedRuleOperation(targetOperation)
        const allowedByAutoProposal = this.#autoProposalVerifier?.hasActiveOrExecutedAutoProposal({
          actorId: delegated.actorId,
          delegatedSessionId: delegated.delegatedSessionId,
          epoch: delegated.epoch,
          operationId: targetOperation.id,
          workspaceId: delegated.workspaceId,
        }) === true
        if (!allowedDirectly && !allowedByAutoProposal) {
          throw new IdentityError(
            !isHumanOnlyNoAgentGrantOperation(targetOperation.id) && targetOperation.identities.includes('agent')
              ? 'OPERATION_NOT_ALLOWED'
              : 'OPERATION_IDENTITY_NOT_ALLOWED',
            `Operation ${targetOperation.id} is not allowed for this delegated session`,
          )
        }
        return this.#delegatedActorContext(delegated)
      }
      const requireHeader = requiresPractitionerRoleHeader(method, pathname)
      const session = await this.resolveSessionContext(headers, {
        requirePractitionerRoleHeader: requireHeader,
      })
      const requestOperation = matchHisOperation(method, pathname)
      if (requestOperation !== undefined) {
        this.#assertHumanOperationAllowed(session.actor, requestOperation.id, {
          auditDeniedRead: true,
          currentWorld: session.worldMode,
        })
      }
      if (canonicalTargetOperationId === 'same-visit-report.view') {
        if (session.actor.roleCode !== 'outpatient-doctor') {
          throw new IdentityError(
            'ROLE_NOT_ALLOWED',
            `Operation ${canonicalTargetOperationId} is not available to Practitioner Role ${session.actor.roleCode}`,
          )
        }
        return session.actor
      }
      this.#assertHumanOperationAllowed(session.actor, canonicalTargetOperationId, {
        auditDeniedRead: false,
        currentWorld: session.worldMode,
      })
      return session.actor
    }
    const requestOperation = matchHisOperation(method, pathname)
    if (requestOperation === undefined) {
      throw new IdentityError('OPERATION_NOT_ALLOWED', 'The request is not an allowed Agent operation')
    }
    const { row, worldMode } = this.#resolveValidatedAgentToken(token)
    const resolvedRequestOperation = this.#requireOperation(requestOperation.id)
    if (!resolvedRequestOperation.worlds.includes(worldMode)) {
      throw new IdentityError(
        'OPERATION_WORLD_NOT_ALLOWED',
        `Operation ${resolvedRequestOperation.id} is not available in the ${worldMode} world`,
      )
    }
    const targetOperation = this.#requireOperation(canonicalTargetOperationId)
    if (!targetOperation.worlds.includes(worldMode)) {
      throw new IdentityError(
        'OPERATION_WORLD_NOT_ALLOWED',
        `Operation ${targetOperation.id} is not available in the ${worldMode} world`,
      )
    }
    this.#assertAgentOperationAllowed(row, resolvedRequestOperation.id, worldMode)
    try {
      this.#assertAgentOperationAllowed(row, targetOperation.id, worldMode)
    } catch (error) {
      const allowedByAutoProposal = targetOperation.worlds.includes(worldMode)
        && targetOperation.roles.includes(row.role_code)
        && this.#repository.hasAgentGrantOperation(
          row.workspace_id,
          row.epoch,
          row.grant_id,
          targetOperation.id,
          'propose',
        )
        && this.#autoProposalVerifier?.hasActiveOrExecutedAutoProposal({
          actorId: row.actor_id,
          agentGrantId: row.grant_id,
          epoch: row.epoch,
          operationId: targetOperation.id,
          workspaceId: row.workspace_id,
        }) === true
      if (!allowedByAutoProposal) throw error
    }
    return this.#agentActorContext(row)
  }

  async resolveAdministratorActor(
    headers: Headers,
    method: string,
    pathname: string,
  ): Promise<ActorContext> {
    const actor = await this.resolveRequestActor(headers, method, pathname)
    if (actor.roleCode !== 'administrator') {
      throw new IdentityError('ROLE_NOT_ALLOWED', 'An administrator role is required')
    }
    return actor
  }

  resolveSystemActor(input: ResolveSystemActorInput): ActorContext {
    const actor = this.tryResolveSystemActor(input)
    if (!actor) {
      throw new IdentityError(
        'SYSTEM_ACTOR_NOT_ACTIVE',
        `System actor ${input.actorId} is not active in workspace ${input.workspaceId}`,
      )
    }
    return actor
  }

  tryResolveSystemActor(input: ResolveSystemActorInput): ActorContext | undefined {
    const actorRow = this.#repository.findWorkspaceActor(input.workspaceId, input.actorId)
    if (actorRow === undefined || actorRow.kind !== 'system' || actorRow.status !== 'active') return undefined
    if (isSimulationSystemActor(input.actorId) && (
      this.#currentWorldOverride === 'live' || this.#workspaces.getWorkspaceState(input.workspaceId)?.worldMode !== 'sandbox'
    )) return undefined
    const definition = assertSystemPrincipalOperationAllowed({
      actorId: input.actorId,
      operation: input.operation,
      resource: input.resource,
    })
    assertChannelScope(input, input.operation)
    const organizationId = this.#resolveSystemActorOrganizationId(
      { workspaceId: input.workspaceId, epoch: input.epoch },
      definition.organizationId,
    )
    return {
      actorId: definition.actorId,
      actorKind: 'system',
      epoch: input.epoch,
      ...(organizationId === undefined ? {} : { organizationId }),
      roleCode: definition.roleCode,
      scenarioRunId: input.scenarioRunId,
      ...(input.systemScope === undefined ? {} : { systemScope: input.systemScope }),
      workspaceId: input.workspaceId,
    }
  }

  #resolveSystemActorOrganizationId(
    context: RepositoryContext,
    fallbackOrganizationId: string,
  ): string | undefined {
    if (this.#fhir.exists(context, 'Organization', fallbackOrganizationId)) {
      return fallbackOrganizationId
    }
    const organizations = this.#fhir.listActiveByType(context, 'Organization')
    const rootOrg = organizations.find(resource => (
      resource.active !== false && resource.partOf === undefined
    )) ?? organizations.find(resource => resource.active !== false)
    if (rootOrg !== undefined) {
      return rootOrg.id
    }
    const worldMode = this.#currentWorldOverride
      ?? this.#workspaces.getWorkspaceState(context.workspaceId)?.worldMode
      ?? 'sandbox'
    return worldMode === 'sandbox' ? fallbackOrganizationId : undefined
  }

  provisionWorkspaceSystemActors(input: ProvisionDiagnosticSystemActorsInput): void {
    const createdAt = input.createdAt
      ?? this.#workspaces.getWorkspaceState(input.workspaceId)?.createdAt
      ?? this.#now().toISOString()
    this.#repository.ensureWorkspaceSystemActors({
      createdAt,
      workspaceId: input.workspaceId,
    })
  }

  provisionDiagnosticSystemActors(input: ProvisionDiagnosticSystemActorsInput): void {
    this.provisionWorkspaceSystemActors(input)
  }

  async resolveAgentCapabilityContext(headers: Headers) {
    const token = parseBearerAgentToken(headers.get('authorization'))
    if (token === undefined) {
      throw new IdentityError('AGENT_TOKEN_INVALID', 'A valid Agent Capability Grant is required')
    }
    const { row, worldMode } = this.#resolveValidatedAgentToken(token)
    const operationIds = this.#repository.listAgentGrantOperationIds(
      row.workspace_id,
      row.epoch,
      row.grant_id,
    )
    const proposeOperationIds = this.#repository.listAgentGrantProposeOperationIds(
      row.workspace_id,
      row.epoch,
      row.grant_id,
    )
    return agentCapabilityContextSchema.parse({
      actor: {
        actorId: row.actor_id,
        epoch: row.epoch,
        locationId: row.location_id,
        organizationId: row.organization_id,
        practitionerId: row.practitioner_id,
        practitionerRoleId: row.practitioner_role_id,
        roleCode: row.role_code,
        scenarioRunId: row.scenario_run_id,
        workspaceId: row.workspace_id,
      },
      agent: {
        agentClientId: row.agent_client_id,
        name: row.client_name,
      },
      grant: {
        expiresAt: row.expires_at,
        grantId: row.grant_id,
        operationIds,
        policyVersion: row.policy_version,
        ...(proposeOperationIds.length === 0 ? {} : { proposeOperationIds }),
        purpose: row.purpose,
      },
      purpose: row.purpose,
      worldMode,
    })
  }

  async revokeAgentGrant(headers: Headers, grantId: string, idempotencyKey: string) {
    const session = await this.#administratorSession(headers)
    return this.#commands.execute({
      context: session.actor,
      dataSchema: revokedAgentCapabilityGrantSchema,
      expectedVersions: {},
      idempotencyKey,
      input: { grantId },
      operation: 'agent-grant.revoke',
    }, () => {
      const revokedAt = this.#now().toISOString()
      const updated = this.#repository.revokeAgentGrant(
        session.actor.workspaceId,
        session.actor.epoch,
        grantId,
        revokedAt,
      )
      if (!updated) {
        throw new IdentityError('AGENT_TOKEN_INVALID', 'The Agent Capability Grant is not active')
      }
      return {
        data: { grantId, revokedAt, status: 'revoked' as const },
        effects: [{ kind: 'updated' as const, reference: `AgentGrant/${grantId}`, versionId: '2' }],
      }
    }).data
  }

  async seedSyntheticAccounts(input: SeedSyntheticAccountsInput): Promise<void> {
    const supportedRoleCodes = this.#repository.listSupportedRoleCodes()
    const accountsToSeed = supportedRoleCodes === undefined
      ? syntheticAccounts
      : syntheticAccounts.filter(account => supportedRoleCodes.has(account.roleCode))
    const userIdsByEmail = new Map<string, string>()
    const missingAccounts: Array<(typeof syntheticAccounts)[number]> = []
    for (const account of accountsToSeed) {
      const existingUserId = this.#repository.findUserIdByEmail(account.email)
      if (existingUserId === undefined) missingAccounts.push(account)
      else userIdsByEmail.set(account.email, existingUserId)
    }

    if (missingAccounts.length > 0) {
      let seededWithPrehash = false
      let attemptedPrehash = false
      const workspace = this.#workspaces.getWorkspaceState(input.workspaceId)
      const workspaceWorldMode = workspace === undefined
        ? undefined
        : this.#resolveWorldMode(workspace.worldMode)
      if (
        workspaceWorldMode === 'sandbox'
        && !this.#hasCustomPasswordHasher
        && input.password === DEFAULT_DEMO_PASSWORD
        && missingAccounts.length === accountsToSeed.length
        && this.#repository.countUsers() === 0
      ) {
        attemptedPrehash = true
        const prehashedEntries = accountsToSeed.map(account => ({
          accountRowId: randomUUID(),
          email: account.email.toLowerCase(),
          name: account.name,
          passwordHash: DEFAULT_DEMO_ACCOUNT_SCRYPT_HASHES[account.email],
          userId: randomUUID(),
        }))
        seededWithPrehash = this.#repository.seedPrehashedSyntheticAccounts({
          accounts: prehashedEntries,
          issuer: BETTER_AUTH_LOCAL_CREDENTIAL_ISSUER,
          nowMs: Math.trunc(this.#now().getTime()),
          providerId: BETTER_AUTH_CREDENTIAL_PROVIDER_ID,
        })
        if (seededWithPrehash) {
          for (const entry of prehashedEntries) {
            userIdsByEmail.set(entry.email, entry.userId)
          }
        }
      }

      if (!seededWithPrehash) {
        let accountsToSignUp = missingAccounts
        if (attemptedPrehash) {
          accountsToSignUp = []
          for (const account of accountsToSeed) {
            const existingUserId = this.#repository.findUserIdByEmail(account.email)
            if (existingUserId === undefined) accountsToSignUp.push(account)
            else userIdsByEmail.set(account.email, existingUserId)
          }
        }
        if (accountsToSignUp.length > 0) {
          // Run sign-ups concurrently so Node's libuv threadpool parallelizes independent salted scrypt hashes.
          // Use Better Auth's server-side API instead of HTTP `auth.handler` so NODE_ENV=production HTTP rate
          // limiting on `/sign-up/email` does not reject internal sandbox seeding after the 3rd demo account.
          await Promise.all(accountsToSignUp.map(async (account) => {
            try {
              await this.auth.api.signUpEmail({
                body: {
                  email: account.email,
                  name: account.name,
                  password: input.password,
                },
              })
            } catch (error) {
              throw new Error(`Synthetic account seed failed for ${account.roleCode}`, { cause: error })
            }
          }))
          for (const account of accountsToSignUp) {
            const userId = this.#repository.findUserIdByEmail(account.email)
            if (userId !== undefined) userIdsByEmail.set(account.email, userId)
          }
        }
      }
    }

    const createdAt = this.#now().toISOString()
    const nowMs = Math.trunc(this.#now().getTime())
    const workspaceState = this.#workspaces.getWorkspaceState(input.workspaceId)
    if (workspaceState !== undefined && this.#resolveWorldMode(workspaceState.worldMode) === 'sandbox') {
      for (const account of accountsToSeed) {
        const userId = userIdsByEmail.get(account.email)
        if (userId !== undefined) {
          this.#repository.updateUserNameIfMatches(userId, `合成${account.name}`, account.name, nowMs)
        }
      }
    }
    this.#repository.upsertSeededRolesAndMemberships({
      accounts: accountsToSeed.map((account) => {
        const userId = userIdsByEmail.get(account.email)
        if (userId === undefined) throw new Error(`Synthetic account was not persisted for ${account.roleCode}`)
        return {
          actorId: account.actorId,
          createdAt,
          locationId: ['inpatient-doctor', 'ward-nurse'].includes(account.roleCode)
            ? 'ward-general'
            : `location-${account.roleCode}`,
          membershipId: `membership-${account.roleCode}`,
          organizationId: ['inpatient-doctor', 'ward-nurse'].includes(account.roleCode)
            ? 'organization-inpatient-medicine'
            : 'organization-clinmesh',
          practitionerId: account.practitionerId,
          roleCode: account.roleCode,
          roleId: `practitioner-role-${account.roleCode}`,
          userId,
        }
      }),
      workspaceId: input.workspaceId,
    })
    this.provisionDiagnosticSystemActors({ workspaceId: input.workspaceId })
  }

  async selectRole(headers: Headers, practitionerRoleId: string): Promise<ResolvedSessionContext> {
    this.assertTrustedMutation(headers)
    const authSession = await this.auth.api.getSession({ headers })
    if (authSession === null) {
      throw new IdentityError('AUTHENTICATION_REQUIRED', 'A valid session is required')
    }
    this.#resolveHumanSessionContextForAuthSession(authSession, headers, {
      requirePractitionerRoleHeader: true,
    })
    const candidates = this.#repository.listMembershipRolesForUser(authSession.user.id, practitionerRoleId)
    let matchedMembershipId: string | undefined
    let matchedRoleCode: RoleCode | undefined
    for (const candidate of candidates) {
      const workspace = this.#workspaces.getWorkspaceState(candidate.workspace_id)
      if (workspace?.activeEpoch === null || workspace === undefined) continue
      const currentRole = this.#fhir.tryRead(
        { workspaceId: candidate.workspace_id, epoch: workspace.activeEpoch },
        'PractitionerRole',
        candidate.practitioner_role_id,
      )
      if (currentRole !== undefined) {
        matchedMembershipId = candidate.membership_id
        matchedRoleCode = candidate.role_code
        break
      }
    }
    if (matchedMembershipId === undefined) {
      throw new IdentityError('ROLE_NOT_ALLOWED', 'The Practitioner Role is not granted to this account')
    }
    const blockedCapability = this.#disabledRoleCapability(matchedRoleCode)
    if (blockedCapability !== undefined) {
      assertDemoProfileCapabilityAllowed(this.#demoProfile, blockedCapability, `role:${matchedRoleCode}`)
    }
    this.#repository.upsertAuthSessionContext(
      authSession.session.id,
      matchedMembershipId,
      practitionerRoleId,
      new Date().toISOString(),
    )
    return this.#resolveHumanSessionContextForAuthSession(authSession, headers, {
      ignorePractitionerRoleHeader: true,
      requirePractitionerRoleHeader: false,
    })
  }

  async resolveSessionContext(
    headers: Headers,
    options?: ResolveSessionContextOptions,
  ): Promise<ResolvedSessionContext> {
    const authSession = await this.auth.api.getSession({ headers })
    if (authSession === null) {
      throw new IdentityError('AUTHENTICATION_REQUIRED', 'A valid session is required')
    }
    return this.#resolveHumanSessionContextForAuthSession(authSession, headers, options)
  }

  async resolveDelegatedSessionBinding(
    headers: Headers,
    options?: ResolveSessionContextOptions,
  ): Promise<{ readonly authSessionId: string; readonly session: ResolvedSessionContext }> {
    const authSession = await this.auth.api.getSession({ headers })
    if (authSession === null) {
      throw new IdentityError('AUTHENTICATION_REQUIRED', 'A valid session is required')
    }
    return {
      authSessionId: authSession.session.id,
      session: this.#resolveHumanSessionContextForAuthSession(authSession, headers, options),
    }
  }

  #resolveHumanSessionContextForAuthSession(
    authSession: NonNullable<Awaited<ReturnType<typeof this.auth.api.getSession>>>,
    headers: Headers,
    options?: ResolveSessionContextOptions,
  ): ResolvedSessionContext {
    const boundMeta = getBoundHttpRequestMeta(headers)
    const requireHeader = options?.requirePractitionerRoleHeader
      ?? (boundMeta !== undefined && requiresPractitionerRoleHeader(boundMeta.method, boundMeta.pathname))
    const requestedRoleId = options?.ignorePractitionerRoleHeader === true
      ? undefined
      : extractRequestPractitionerRoleId(headers)

    if (requestedRoleId === undefined && requireHeader) {
      throw new IdentityError(
        'PRACTITIONER_ROLE_REQUIRED',
        'Write requests must include the X-ClinMesh-Practitioner-Role header',
      )
    }

    const rawRoles = this.#repository.listMembershipRolesForSession(authSession.user.id, authSession.session.id)
    const rowsByWorkspace = new Map<string, typeof rawRoles>()
    for (const row of rawRoles) {
      const group = rowsByWorkspace.get(row.workspace_id)
      if (group === undefined) rowsByWorkspace.set(row.workspace_id, [row])
      else group.push(row)
    }

    const roles: Array<ResolvedRoleEntry & { readonly isSelected: boolean }> = []
    for (const [workspaceId, workspaceRows] of rowsByWorkspace.entries()) {
      const resolved = this.#workspaces.resolveWorkspaceRoleResources(workspaceId, {
        locationIds: workspaceRows.map(row => row.location_id),
        practitionerIds: workspaceRows.map(row => row.practitioner_id),
        practitionerRoleIds: workspaceRows.map(row => row.practitioner_role_id),
      })
      if (resolved === undefined) continue
      for (const row of workspaceRows) {
        if (!resolved.resources.has(`PractitionerRole/${row.practitioner_role_id}`)) continue
        const practitioner = parseResourceJson(resolved.resources.get(`Practitioner/${row.practitioner_id}`))
        const practitionerName = extractPractitionerName(practitioner)
        if (practitionerName === undefined) continue
        const location = parseResourceJson(resolved.resources.get(`Location/${row.location_id}`))
        roles.push({
          actorId: row.actor_id,
          epoch: resolved.epoch,
          isSelected: row.is_selected === 1,
          locationId: row.location_id,
          locationName: extractLocationName(location),
          membershipId: row.membership_id,
          organizationId: row.organization_id,
          practitionerId: row.practitioner_id,
          practitionerName,
          practitionerRoleId: row.practitioner_role_id,
          roleCode: row.role_code,
          scenarioRunId: resolved.scenarioRunId,
          worldMode: resolved.worldMode,
          workspaceId: row.workspace_id,
        })
      }
    }

    const defaultRole = roles.find(role => role.isSelected) ?? roles[0]
    if (defaultRole === undefined) {
      throw new IdentityError('ROLE_NOT_ALLOWED', 'The account has no active Workspace role')
    }

    const workspaceRoles = roles.filter(role => role.workspaceId === defaultRole.workspaceId)
    let selectedRole = defaultRole
    if (requestedRoleId !== undefined) {
      const matchedRequestedRole = workspaceRoles.find(role => role.practitionerRoleId === requestedRoleId)
      if (matchedRequestedRole === undefined) {
        throw new IdentityError(
          'ROLE_NOT_ALLOWED',
          'The requested Practitioner Role is not granted or active for this account',
        )
      }
      selectedRole = matchedRequestedRole
    }

    return {
      actor: {
        actorId: selectedRole.actorId,
        actorKind: 'human',
        epoch: selectedRole.epoch,
        locationId: selectedRole.locationId,
        organizationId: selectedRole.organizationId,
        practitionerId: selectedRole.practitionerId,
        practitionerRoleId: selectedRole.practitionerRoleId,
        roleCode: selectedRole.roleCode,
        scenarioRunId: selectedRole.scenarioRunId,
        workspaceId: selectedRole.workspaceId,
      },
      availableRoles: workspaceRoles
        .filter(role => role.practitionerRoleId === selectedRole.practitionerRoleId
          || this.#disabledRoleCapability(role.roleCode) === undefined)
        .toSorted((left, right) => left.practitionerRoleId.localeCompare(right.practitionerRoleId))
        .map(role => ({
          code: role.roleCode,
          id: role.practitionerRoleId,
          locationId: role.locationId,
          ...(role.locationName === null ? {} : { locationName: role.locationName }),
          organizationId: role.organizationId,
          practitionerId: role.practitionerId,
          practitionerName: role.practitionerName,
        })),
      demoProfile: this.#demoProfile,
      ...(this.#bootedModules === undefined ? {} : { enabledModules: [...this.#bootedModules] }),
      user: {
        email: authSession.user.email,
        id: authSession.user.id,
        name: authSession.user.name,
      },
      worldMode: this.#resolveWorldMode(selectedRole.worldMode),
    }
  }

  setBootedModules(modules: readonly ContractModuleId[]): void {
    this.#bootedModules = [...modules]
  }

  setDemoProfile(demoProfile: DemoProfileId): void {
    this.#demoProfile = resolveDemoProfile(demoProfile)
  }

  #disabledRoleCapability(roleCode: RoleCode | undefined): DemoProfileCapabilityKey | undefined {
    if (roleCode === undefined) return undefined
    if (roleCode === 'followup-nurse' && isDemoProfileCapabilityDisabled(this.#demoProfile, 'followup-nurse')) {
      return 'followup-nurse'
    }
    if (
      (roleCode === 'inpatient-doctor' || roleCode === 'ward-nurse' || roleCode === 'medical-records' || roleCode === 'medical-insurance')
      && isDemoProfileCapabilityDisabled(this.#demoProfile, 'inpatient')
    ) {
      return 'inpatient'
    }
    return undefined
  }

  hasActiveAdministrator(workspaceId: string): boolean {
    return this.#repository.hasActiveAdministrator(workspaceId)
  }

  responsibleDoctor(scope: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>, roleId: string, previousActor: string | null) {
    const prior = previousActor ? this.#repository.listActiveMembershipRolesForActor(scope.workspaceId, previousActor)
      .find(row => row.practitioner_role_id === roleId && row.role_code === 'outpatient-doctor') : undefined
    const row = prior ?? this.#repository.activeDoctorForRole(scope.workspaceId, roleId)
    if (!row) return
    const actor: ActorContext = {
      workspaceId: scope.workspaceId, epoch: scope.epoch, scenarioRunId: scope.scenarioRunId,
      actorId: row.actor_id, actorKind: 'human', roleCode: row.role_code,
      practitionerId: row.practitioner_id, practitionerRoleId: roleId,
      organizationId: row.organization_id, locationId: row.location_id,
    }
    return this.doctorTaskContextStatus(actor) === 'active' ? actor : undefined
  }

  activeStaffRoles(workspaceId: string, actorId: string) {
    return this.#repository.listActiveMembershipRolesForActor(workspaceId, actorId).map(row => ({
      practitionerId: row.practitioner_id, practitionerRoleId: row.practitioner_role_id,
      organizationId: row.organization_id, roleCode: row.role_code,
    }))
  }

  async listStaffAccounts(headers: Headers): Promise<StaffAccountListResponse> {
    const actor = await this.resolveActorContext(headers, 'identity.staff-account.list')
    const catalog = this.#loadWorkspaceOrganizationsAndLocations({
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
    })
    const { rows, pendingActivationByUserId } = this.#repository.listWorkspaceStaffAccountRows(
      actor.workspaceId,
      Math.trunc(this.#now().getTime()),
    )

    const grouped = new Map<string, {
      userId: string
      actorId: string
      practitionerId: string
      email: string
      displayName: string
      activated: boolean
      pendingActivationExpiresAt?: string
      status: 'active' | 'suspended'
      createdAt: string
      roles: StaffAccountRoleBinding[]
    }>()

    for (const row of rows) {
      if (row.is_delegated_admin_grant === 1) continue
      const department = catalog.organizationsById.get(row.organization_id)
      const ward = catalog.wardsById.get(row.location_id)
      const location = catalog.locationsById.get(row.location_id)
      const isHospitalWide = department !== undefined
        ? department.isHospitalRoot
        : row.organization_id === catalog.hospitalOrganizationId
      const roleBinding: StaffAccountRoleBinding = {
        practitionerRoleId: row.practitioner_role_id,
        roleCode: row.role_code,
        departmentId: row.organization_id,
        ...(department === undefined ? {} : { departmentName: department.name }),
        isHospitalWide,
        ...(ward === undefined ? {} : { wardId: ward.id, wardName: ward.name }),
        locationId: row.location_id,
        ...(location === undefined ? {} : { locationName: location.name }),
      }
      const existing = grouped.get(row.user_id)
      if (existing === undefined) {
        const activated = row.has_password === 1
        const pendingExpiresAt = activated ? undefined : pendingActivationByUserId.get(row.user_id)
        grouped.set(row.user_id, {
          userId: row.user_id,
          actorId: row.actor_id,
          practitionerId: row.practitioner_id,
          email: row.email,
          displayName: row.user_name,
          activated,
          ...(pendingExpiresAt === undefined ? {} : { pendingActivationExpiresAt: pendingExpiresAt }),
          status: row.membership_status,
          createdAt: row.membership_created_at,
          roles: [roleBinding],
        })
      } else {
        existing.roles.push(roleBinding)
      }
    }

    const items: StaffAccountSummary[] = [...grouped.values()]
    return staffAccountListResponseSchema.parse({
      hospitalOrganizationId: catalog.hospitalOrganizationId,
      departments: catalog.departments,
      wards: catalog.wards,
      items,
    })
  }

  async createStaffAccount(
    headers: Headers,
    rawInput: CreateStaffAccountInput,
    idempotencyKey: string,
    resolvedActor?: ActorContext,
  ): Promise<CreateStaffAccountResponse> {
    this.assertTrustedMutation(headers)
    const actor = resolvedActor ?? await this.resolveActorContext(headers, 'identity.staff-account.create')
    if (actor.actorKind !== 'human') {
      throw new IdentityError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        '创建职工账号仅允许人类管理员执行，禁止任何 Agent 调用',
      )
    }
    if (actor.roleCode !== 'administrator') {
      throw new IdentityError('ROLE_NOT_ALLOWED', '创建职工账号需要 administrator 岗位')
    }
    const input = createStaffAccountInputSchema.parse(rawInput)

    const repoCtx = { workspaceId: actor.workspaceId, epoch: actor.epoch }
    const catalog = this.#loadWorkspaceOrganizationsAndLocations(repoCtx)
    const resolvedAssignments = input.roleAssignments.map((assignment) => {
      const department = catalog.organizationsById.get(assignment.departmentId)
      if (department === undefined) {
        throw new IdentityError(
          'STAFF_DEPARTMENT_NOT_FOUND',
          `未找到所属科室或机构 ${assignment.departmentId}`,
        )
      }
      if (isInpatientWardRequiredRole(assignment.roleCode) && assignment.wardId === undefined) {
        throw new IdentityError(
          'STAFF_WARD_REQUIRED',
          `岗位 ${assignment.roleCode} 必须选定所属病区`,
        )
      }
      let ward: StaffWardOption | undefined
      let locationId: string
      let locationName: string
      let needsCreateWorkspaceLocation = false
      if (assignment.wardId !== undefined) {
        ward = catalog.wardsById.get(assignment.wardId)
        if (ward === undefined) {
          throw new IdentityError(
            'STAFF_WARD_NOT_FOUND',
            `未找到所属病区 ${assignment.wardId}`,
          )
        }
        if (
          !department.isHospitalRoot
          && ward.departmentId !== null
          && ward.departmentId !== department.id
        ) {
          throw new IdentityError(
            'STAFF_WARD_DEPARTMENT_MISMATCH',
            `病区 ${ward.name}（${ward.id}）不属于所选科室 ${department.name}（${department.id}）`,
          )
        }
        locationId = ward.id
        locationName = ward.name
      } else {
        const existingWorkspaceLocation = catalog.workspaceLocationByOrgId.get(department.id)
        if (existingWorkspaceLocation !== undefined) {
          locationId = existingWorkspaceLocation.id
          locationName = existingWorkspaceLocation.name
        } else {
          locationId = defaultDepartmentWorkspaceLocationId(department.id)
          locationName = `${department.name}工作区`
          needsCreateWorkspaceLocation = true
        }
      }
      return {
        department,
        locationId,
        locationName,
        needsCreateWorkspaceLocation,
        roleCode: assignment.roleCode,
        ward,
      }
    })

    return this.#commands.execute({
      context: actor,
      dataSchema: createStaffAccountResponseDataSchema,
      expectedVersions: {},
      idempotencyKey,
      input,
      operation: 'identity.staff-account.create',
      replay: 'reject',
      // 严禁将明文一次性激活码写入 command_receipt。
      storedResponse: response => ({
        ...response,
        data: {
          userId: response.data.userId,
          actorId: response.data.actorId,
          practitionerId: response.data.practitionerId,
          email: response.data.email,
          displayName: response.data.displayName,
          activationExpiresAt: response.data.activationExpiresAt,
          roles: response.data.roles,
        },
      }),
    }, (transaction) => {
      if (this.#repository.findUserIdByEmail(input.email) !== undefined) {
        throw new IdentityError('STAFF_EMAIL_ALREADY_EXISTS', `邮箱 ${input.email} 已被现有账号占用`)
      }
      const now = this.#now()
      const nowMs = Math.trunc(now.getTime())
      const createdAtIso = now.toISOString()
      const activationExpiresAtMs = nowMs + STAFF_ACTIVATION_TTL_MS
      const activationExpiresAt = new Date(activationExpiresAtMs).toISOString()
      const activationCode = generateStaffActivationCode()
      const activationCodeHash = hashStaffActivationCode(activationCode)

      const userId = randomUUID()
      const accountRowId = randomUUID()
      const verificationId = randomUUID()
      const actorId = `actor-staff-${randomUUID()}`
      const membershipId = `membership-staff-${randomUUID()}`
      const practitionerId = `practitioner-${randomUUID()}`

      const createdLocationIds = new Set<string>()
      const effects: Array<{ kind: 'created'; reference: string; versionId: string }> = []

      for (const assignment of resolvedAssignments) {
        if (
          assignment.needsCreateWorkspaceLocation
          && !createdLocationIds.has(assignment.locationId)
          && !transaction.fhir.exists(repoCtx, 'Location', assignment.locationId)
        ) {
          transaction.fhir.create(repoCtx, {
            resourceType: 'Location',
            id: assignment.locationId,
            status: 'active',
            name: assignment.locationName,
            managingOrganization: { reference: `Organization/${assignment.department.id}` },
          })
          createdLocationIds.add(assignment.locationId)
          effects.push({
            kind: 'created',
            reference: `Location/${assignment.locationId}`,
            versionId: '1',
          })
        }
      }

      transaction.fhir.create(repoCtx, {
        resourceType: 'Practitioner',
        id: practitionerId,
        active: true,
        name: [{ text: input.displayName }],
      })
      effects.push({
        kind: 'created',
        reference: `Practitioner/${practitionerId}`,
        versionId: '1',
      })

      const createdRoles: Array<{
        readonly practitionerRoleId: string
        readonly roleCode: RoleCode
        readonly organizationId: string
        readonly locationId: string
        readonly binding: StaffAccountRoleBinding
      }> = resolvedAssignments.map((assignment) => {
        const practitionerRoleId = `pr-${randomUUID()}`
        transaction.fhir.create(repoCtx, {
          resourceType: 'PractitionerRole',
          id: practitionerRoleId,
          active: true,
          practitioner: { reference: `Practitioner/${practitionerId}` },
          organization: { reference: `Organization/${assignment.department.id}` },
          code: [{ text: assignment.roleCode }],
          location: [{ reference: `Location/${assignment.locationId}` }],
        })
        effects.push({
          kind: 'created',
          reference: `PractitionerRole/${practitionerRoleId}`,
          versionId: '1',
        })
        return {
          practitionerRoleId,
          roleCode: assignment.roleCode,
          organizationId: assignment.department.id,
          locationId: assignment.locationId,
          binding: {
            practitionerRoleId,
            roleCode: assignment.roleCode,
            departmentId: assignment.department.id,
            departmentName: assignment.department.name,
            isHospitalWide: assignment.department.isHospitalRoot,
            ...(assignment.ward === undefined ? {} : {
              wardId: assignment.ward.id,
              wardName: assignment.ward.name,
            }),
            locationId: assignment.locationId,
            locationName: assignment.locationName,
          },
        }
      })

      this.#repository.createStaffAccountWithActivation({
        accountRowId,
        activationCodeHash,
        activationExpiresAtMs,
        actorId,
        createdAtIso,
        displayName: input.displayName,
        email: input.email,
        membershipId,
        nowMs,
        practitionerId,
        roles: createdRoles.map(role => ({
          locationId: role.locationId,
          organizationId: role.organizationId,
          practitionerRoleId: role.practitionerRoleId,
          roleCode: role.roleCode,
        })),
        userId,
        verificationId,
        workspaceId: actor.workspaceId,
      })

      return {
        data: {
          userId,
          actorId,
          practitionerId,
          email: input.email,
          displayName: input.displayName,
          activationCode,
          activationExpiresAt,
          roles: createdRoles.map(role => role.binding),
        },
        effects,
      }
    })
  }

  async completeStaffActivation(
    headers: Headers,
    rawInput: StaffActivationCompleteInput,
  ): Promise<StaffActivationCompleteResponse> {
    this.assertTrustedMutation(headers)
    const input = staffActivationCompleteInputSchema.parse(rawInput)
    // 先校验密码长度再核销激活码，避免用户输入过短密码白白消耗一次性激活码。
    assertValidStaffPassword(input.password)

    const codeHash = hashStaffActivationCode(input.activationCode)
    const nowMs = Math.trunc(this.#now().getTime())
    const previewRecord = this.#repository.findStaffActivationRecord(codeHash)
    if (previewRecord === undefined) {
      throw new IdentityError('ACTIVATION_CODE_INVALID', '激活码无效或已被使用')
    }
    if (previewRecord.expiresAtMs <= nowMs) {
      throw new IdentityError('ACTIVATION_CODE_EXPIRED', '激活码已过期，请联系管理员重新签发')
    }

    const passwordHash = this.#passwordHasher !== undefined
      ? await this.#passwordHasher.hash(input.password)
      : await hashPassword(input.password)

    const redeemed = this.#repository.redeemStaffActivationAtomically({
      codeHash,
      nowMs: Math.trunc(this.#now().getTime()),
      passwordHash,
    })
    if (redeemed.status === 'invalid') {
      throw new IdentityError('ACTIVATION_CODE_INVALID', '激活码无效或已被使用')
    }
    if (redeemed.status === 'expired') {
      throw new IdentityError('ACTIVATION_CODE_EXPIRED', '激活码已过期，请联系管理员重新签发')
    }
    return staffActivationCompleteResponseSchema.parse({
      activated: true,
      email: redeemed.email,
      displayName: redeemed.displayName,
      workspaceId: redeemed.workspaceId,
      roles: redeemed.roles,
    })
  }

  #loadWorkspaceOrganizationsAndLocations(repoCtx: {
    readonly workspaceId: string
    readonly epoch: string
  }): {
    readonly hospitalOrganizationId: string | null
    readonly organizationsById: ReadonlyMap<string, StaffDepartmentOption>
    readonly departments: readonly StaffDepartmentOption[]
    readonly wardsById: ReadonlyMap<string, StaffWardOption>
    readonly wards: readonly StaffWardOption[]
    readonly locationsById: ReadonlyMap<string, { readonly id: string; readonly name: string }>
    readonly workspaceLocationByOrgId: ReadonlyMap<string, { readonly id: string; readonly name: string }>
  } {
    const organizationsById = new Map<string, StaffDepartmentOption>()
    let hospitalOrganizationId: string | null = null

    for (const resource of this.#fhir.listActiveByType(repoCtx, 'Organization')) {
      const record = resource as Record<string, unknown>
      if (record.active === false) continue
      const id = resource.id
      const name = typeof record.name === 'string' && record.name.trim().length > 0
        ? record.name.trim()
        : id
      const parentOrganizationId = extractOrganizationReferenceId(record.partOf)
      const isHospitalRoot = parentOrganizationId === undefined
      if (isHospitalRoot && hospitalOrganizationId === null) {
        hospitalOrganizationId = id
      }
      organizationsById.set(id, {
        id,
        name,
        isHospitalRoot,
        ...(parentOrganizationId === undefined ? {} : { parentOrganizationId }),
      })
    }

    const departments = [...organizationsById.values()].toSorted((left, right) => {
      if (left.isHospitalRoot !== right.isHospitalRoot) return left.isHospitalRoot ? -1 : 1
      return left.name.localeCompare(right.name, 'zh-CN') || left.id.localeCompare(right.id)
    })

    const wardsById = new Map<string, StaffWardOption>()
    const locationsById = new Map<string, { readonly id: string; readonly name: string }>()
    const workspaceLocationByOrgId = new Map<string, { readonly id: string; readonly name: string }>()

    for (const resource of this.#fhir.listActiveByType(repoCtx, 'Location')) {
      const record = resource as Record<string, unknown>
      if (record.status === 'inactive') continue
      const id = resource.id
      const name = typeof record.name === 'string' && record.name.trim().length > 0
        ? record.name.trim()
        : id
      locationsById.set(id, { id, name })

      const physicalCodes = extractLocationPhysicalTypeCodes(record)
      const managingOrgId = extractOrganizationReferenceId(record.managingOrganization) ?? null
      if (physicalCodes.includes('wa')) {
        const department = managingOrgId === null ? undefined : organizationsById.get(managingOrgId)
        wardsById.set(id, {
          id,
          name,
          departmentId: managingOrgId,
          ...(department === undefined ? {} : { departmentName: department.name }),
        })
      } else if (!physicalCodes.includes('ro') && !physicalCodes.includes('bd') && managingOrgId !== null) {
        if (!workspaceLocationByOrgId.has(managingOrgId)) {
          workspaceLocationByOrgId.set(managingOrgId, { id, name })
        }
      }
    }

    const wards = [...wardsById.values()].toSorted((left, right) => (
      left.name.localeCompare(right.name, 'zh-CN') || left.id.localeCompare(right.id)
    ))

    return {
      hospitalOrganizationId,
      organizationsById,
      departments,
      wardsById,
      wards,
      locationsById,
      workspaceLocationByOrgId,
    }
  }

  async exchangeLaunchContext(input: LaunchContextExchangeInput): Promise<LaunchContextExchangeResult> {
    if (this.#launchVerifier.mode === 'disabled') {
      throw new IdentityError('LAUNCH_DISABLED', 'Clinical room launch context exchange is not enabled')
    }

    const nowMs = this.#now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    const purgeBeforeIso = new Date(
      nowMs - this.#launchVerifier.clockToleranceSeconds * 1_000,
    ).toISOString()

    if ('selectionToken' in input.request) {
      return this.#completeLaunchRoleSelection({
        headers: input.headers,
        nowIso,
        nowMs,
        purgeBeforeIso,
        request: input.request,
        requestUrl: input.requestUrl,
      })
    }

    if (input.request.displayMode === 'embed') {
      resolveLaunchTransportPolicy({
        allowedFrameAncestors: this.#launchVerifier.allowedFrameAncestors,
        authBaseUrl: this.#authBaseUrl,
        displayMode: 'embed',
        headers: input.headers,
        requestUrl: input.requestUrl,
        trustProxy: this.#launchVerifier.trustProxy,
      })
    }

    const verifiedTicket = await this.#launchVerifier.verifyLaunchTicket(input.request.ticket, nowMs)
    const normalized = normalizeLaunchTicketContext(verifiedTicket.payload)

    if (
      input.request.displayMode !== undefined
      && normalized.displayMode !== undefined
      && input.request.displayMode !== normalized.displayMode
    ) {
      throw new IdentityError(
        'LAUNCH_TICKET_INVALID',
        'Launch displayMode does not match the displayMode bound inside the signed ticket',
      )
    }

    const displayMode = input.request.displayMode ?? normalized.displayMode ?? 'new-tab'
    const transportPolicy = resolveLaunchTransportPolicy({
      allowedFrameAncestors: this.#launchVerifier.allowedFrameAncestors,
      authBaseUrl: this.#authBaseUrl,
      displayMode,
      headers: input.headers,
      requestUrl: input.requestUrl,
      trustProxy: this.#launchVerifier.trustProxy,
    })

    const consumed = this.#repository.consumeLaunchTicketJti({
      consumedAtIso: nowIso,
      expiresAtIso: new Date(normalized.exp * 1_000).toISOString(),
      issuer: normalized.issuer,
      jti: normalized.jti,
      purgeBeforeIso,
    })
    if (!consumed) {
      throw new IdentityError('LAUNCH_TICKET_REPLAYED', 'Launch ticket jti has already been consumed')
    }

    const workspace = this.#resolveLaunchWorkspace(normalized.workspaceId)
    const staff = await this.#resolveStaffViaPort({
      epoch: workspace.activeEpoch,
      normalized,
      workspaceId: workspace.workspaceId,
    })

    const membership = this.#repository.findActiveUserMembershipByActorId(
      workspace.workspaceId,
      staff.actorId,
    )
    if (membership === undefined) {
      throw new IdentityError(
        'LAUNCH_STAFF_NOT_FOUND',
        'Matched staff member does not have an active workspace membership',
      )
    }

    const candidates = this.#resolveAuthorizedLaunchCandidates(workspace.workspaceId, staff)
    const longitudinalCareEnabled = this.#bootedModules === undefined || this.#bootedModules.includes('longitudinal-care')
    const matchResult = matchLaunchPractitionerRoles({
      candidates,
      ...(normalized.departmentId === undefined ? {} : { departmentId: normalized.departmentId }),
      ...(normalized.intent === undefined ? {} : { intent: normalized.intent }),
      longitudinalCareEnabled,
      ...(input.request.selectedPractitionerRoleId === undefined
        ? {}
        : { selectedPractitionerRoleId: input.request.selectedPractitionerRoleId }),
      ...(normalized.wardId === undefined ? {} : { wardId: normalized.wardId }),
    })

    // 对全部岗位统一在返回岗位选择或签发会话之前校验患者与就诊归属一致性，避免任一岗位携带冲突上下文进入工作台。
    const preResolvedEncounterContext = await this.#resolveAndValidateLaunchPatientEncounterContext({
      epoch: workspace.activeEpoch,
      ...(normalized.encounterId === undefined ? {} : { encounterId: normalized.encounterId }),
      ...(normalized.patientId === undefined ? {} : { patientId: normalized.patientId }),
      sourceSystem: normalized.sourceSystem,
      workspaceId: workspace.workspaceId,
    })

    if (matchResult.kind === 'selection-required') {
      const issuedSelection = await this.#launchVerifier.issueRoleSelectionToken({
        actorId: staff.actorId,
        allowedPractitionerRoleIds: matchResult.candidates.map(candidate => candidate.practitionerRoleId),
        ...(transportPolicy.ancestorOrigin === undefined ? {} : { ancestorOrigin: transportPolicy.ancestorOrigin }),
        ...(normalized.departmentId === undefined ? {} : { departmentId: normalized.departmentId }),
        displayMode,
        ...(normalized.encounterId === undefined ? {} : { encounterId: normalized.encounterId }),
        ...(normalized.intent === undefined ? {} : { intent: normalized.intent }),
        nowMs,
        originTicketIssuer: normalized.issuer,
        originTicketJti: normalized.jti,
        ...(normalized.patientId === undefined ? {} : { patientId: normalized.patientId }),
        sourceSystem: normalized.sourceSystem,
        userId: membership.user_id,
        ...(normalized.wardId === undefined ? {} : { wardId: normalized.wardId }),
        workspaceId: workspace.workspaceId,
      })

      return {
        body: launchRoleSelectionResponseSchema.parse({
          candidates: matchResult.candidates.map(candidate => ({
            departmentId: candidate.departmentId,
            ...(candidate.locationName === undefined ? {} : { locationName: candidate.locationName }),
            practitionerId: candidate.practitionerId,
            practitionerName: candidate.practitionerName,
            practitionerRoleId: candidate.practitionerRoleId,
            roleCode: candidate.roleCode,
            wardId: candidate.wardId,
          })),
          displayMode,
          expiresAt: issuedSelection.expiresAtIso,
          selectionToken: issuedSelection.token,
          status: 'role-selection-required',
        }),
        cspFrameAncestors: transportPolicy.cspFrameAncestors,
        kind: 'role-selection-required',
      }
    }

    return this.#completeLaunchWithSelectedRole({
      ...(normalized.departmentId === undefined ? {} : { departmentId: normalized.departmentId }),
      ...(normalized.encounterId === undefined ? {} : { encounterId: normalized.encounterId }),
      ...(normalized.intent === undefined ? {} : { intent: normalized.intent }),
      nowIso,
      originTicketIssuer: normalized.issuer,
      originTicketJti: normalized.jti,
      ...(normalized.patientId === undefined ? {} : { patientId: normalized.patientId }),
      preResolvedEncounterContext,
      selectedRole: matchResult.role,
      sourceSystem: normalized.sourceSystem,
      transportPolicy,
      userId: membership.user_id,
    })
  }

  async #completeLaunchRoleSelection(input: {
    readonly request: {
      readonly selectionToken: string
      readonly selectedPractitionerRoleId: string
      readonly displayMode?: 'new-tab' | 'embed' | undefined
    }
    readonly headers: Headers
    readonly requestUrl: string
    readonly nowMs: number
    readonly nowIso: string
    readonly purgeBeforeIso: string
  }): Promise<LaunchContextExchangeResult> {
    const verifiedSelection = await this.#launchVerifier.verifyRoleSelectionToken(
      input.request.selectionToken,
      input.nowMs,
    )
    if (
      input.request.displayMode !== undefined
      && input.request.displayMode !== verifiedSelection.displayMode
    ) {
      throw new IdentityError(
        'LAUNCH_ROLE_SELECTION_INVALID',
        'Role selection displayMode does not match the original launch request',
      )
    }

    if (
      verifiedSelection.displayMode === 'embed'
      && (
        verifiedSelection.ancestorOrigin === undefined
        || !this.#launchVerifier.allowedFrameAncestors.includes(verifiedSelection.ancestorOrigin)
      )
    ) {
      throw new IdentityError(
        'LAUNCH_FRAME_ANCESTOR_NOT_ALLOWED',
        'Embedding origin bound to role selection is not permitted by the configured frame-ancestors whitelist',
      )
    }

    const selfTrustedOrigins = this.#collectSelfTrustedOrigins()
    const transportPolicy = resolveLaunchTransportPolicy({
      additionalAllowedRequestOrigins: selfTrustedOrigins,
      allowedFrameAncestors: this.#launchVerifier.allowedFrameAncestors,
      authBaseUrl: this.#authBaseUrl,
      displayMode: verifiedSelection.displayMode,
      headers: input.headers,
      includeSelfInFrameAncestors: true,
      requestUrl: input.requestUrl,
      trustProxy: this.#launchVerifier.trustProxy,
    })

    const membership = this.#repository.findActiveUserMembershipByActorId(
      verifiedSelection.workspaceId,
      verifiedSelection.sub,
    )
    if (membership === undefined || membership.user_id !== verifiedSelection.userId) {
      throw new IdentityError(
        'LAUNCH_STAFF_NOT_FOUND',
        'Staff membership is no longer active for role selection completion',
      )
    }

    const activeCandidates = this.#resolveActorDbCandidates(
      verifiedSelection.workspaceId,
      verifiedSelection.sub,
    )
    const selectedFromAll = activeCandidates.find(
      candidate => candidate.practitionerRoleId === input.request.selectedPractitionerRoleId,
    )
    if (selectedFromAll?.roleCode === 'administrator') {
      throw new IdentityError(
        'LAUNCH_ADMIN_AUTO_SELECT_FORBIDDEN',
        'Administrator role cannot be selected via clinical room launch',
      )
    }
    if (!verifiedSelection.allowedPractitionerRoleIds.includes(input.request.selectedPractitionerRoleId)) {
      throw new IdentityError(
        'LAUNCH_ROLE_SELECTION_INVALID',
        `Practitioner role "${input.request.selectedPractitionerRoleId}" was not offered in this launch selection`,
      )
    }
    const allowedSet = new Set(verifiedSelection.allowedPractitionerRoleIds)
    const narrowedCandidates = activeCandidates.filter(
      candidate => allowedSet.has(candidate.practitionerRoleId),
    )
    const longitudinalCareEnabled = this.#bootedModules === undefined || this.#bootedModules.includes('longitudinal-care')
    const matchResult = matchLaunchPractitionerRoles({
      candidates: narrowedCandidates,
      longitudinalCareEnabled,
      selectedPractitionerRoleId: input.request.selectedPractitionerRoleId,
    })
    if (matchResult.kind !== 'selected') {
      throw new IdentityError('LAUNCH_ROLE_SELECTION_INVALID', 'Selected Practitioner Role is invalid')
    }

    const consumed = this.#repository.consumeLaunchTicketJti({
      consumedAtIso: input.nowIso,
      expiresAtIso: new Date(verifiedSelection.exp * 1_000).toISOString(),
      issuer: verifiedSelection.iss,
      jti: verifiedSelection.jti,
      purgeBeforeIso: input.purgeBeforeIso,
    })
    if (!consumed) {
      throw new IdentityError('LAUNCH_TICKET_REPLAYED', 'Launch role selection token has already been used')
    }

    return this.#completeLaunchWithSelectedRole({
      ...(verifiedSelection.departmentId === undefined ? {} : { departmentId: verifiedSelection.departmentId }),
      ...(verifiedSelection.encounterId === undefined ? {} : { encounterId: verifiedSelection.encounterId }),
      ...(verifiedSelection.intent === undefined ? {} : { intent: verifiedSelection.intent }),
      nowIso: input.nowIso,
      originTicketIssuer: verifiedSelection.originTicketIssuer,
      originTicketJti: verifiedSelection.originTicketJti,
      ...(verifiedSelection.patientId === undefined ? {} : { patientId: verifiedSelection.patientId }),
      selectedRole: matchResult.role,
      sourceSystem: verifiedSelection.sourceSystem,
      transportPolicy,
      userId: membership.user_id,
    })
  }

  #resolveLaunchWorkspace(requestedWorkspaceId?: string): {
    readonly workspaceId: string
    readonly activeEpoch: string
  } {
    const targetWorkspaceId = requestedWorkspaceId
      ?? this.#launchVerifier.defaultWorkspaceId
      ?? (() => {
        const allWorkspaces = this.#workspaces.listWorkspaceWorldModes()
        if (allWorkspaces.length === 1) return allWorkspaces[0]!.workspaceId
        if (allWorkspaces.some(entry => entry.workspaceId === 'workspace-demo')) {
          return 'workspace-demo'
        }
        return undefined
      })()

    if (targetWorkspaceId === undefined) {
      throw new IdentityError(
        'LAUNCH_STAFF_NOT_FOUND',
        'Target workspace could not be determined for clinical launch',
      )
    }

    const workspace = this.#workspaces.getWorkspaceState(targetWorkspaceId)
    if (workspace === undefined || workspace.activeEpoch === null) {
      throw new IdentityError(
        'LAUNCH_STAFF_NOT_FOUND',
        `Target workspace "${targetWorkspaceId}" has no active epoch`,
      )
    }

    return {
      activeEpoch: workspace.activeEpoch,
      workspaceId: workspace.workspaceId,
    }
  }

  async #resolveStaffViaPort(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly normalized: ReturnType<typeof normalizeLaunchTicketContext>
  }): Promise<StaffIdentityRecord> {
    const staffPort = this.#launchPortResolver?.getStaffIdentityPort()
      ?? createInternalStaffIdentityProvider({ repository: this.#repository, now: this.#now })

    const { normalized } = input
    const hasExplicitIdentifier = normalized.externalStaffId !== undefined
      || normalized.actorId !== undefined
      || normalized.practitionerId !== undefined
      || normalized.email !== undefined

    const primaryQuery: StaffIdentityQueryInput = {
      epoch: input.epoch,
      sourceSystem: normalized.sourceSystem,
      workspaceId: input.workspaceId,
      ...(normalized.externalStaffId === undefined ? {} : { externalStaffId: normalized.externalStaffId }),
      ...(normalized.actorId === undefined ? {} : { actorId: normalized.actorId }),
      ...(normalized.practitionerId === undefined ? {} : { practitionerId: normalized.practitionerId }),
      ...(normalized.email === undefined ? {} : { email: normalized.email }),
      ...(hasExplicitIdentifier ? {} : { externalStaffId: normalized.subject }),
    }

    let result = await staffPort.resolveStaffIdentity(primaryQuery)
    if (
      result.status === 'ready'
      && !result.data.matched
      && normalized.practitionerId !== undefined
      && normalized.externalStaffId === undefined
      && normalized.actorId === undefined
      && normalized.email === undefined
    ) {
      result = await staffPort.resolveStaffIdentity({
        epoch: input.epoch,
        externalStaffId: normalized.subject,
        sourceSystem: normalized.sourceSystem,
        workspaceId: input.workspaceId,
      })
    }

    if (result.status !== 'ready') {
      throw new IdentityError(
        'LAUNCH_STAFF_UNAVAILABLE',
        `staff-identity port is unavailable (${result.status})`,
      )
    }

    if (!result.data.matched || result.data.staff === null || !result.data.staff.active) {
      throw new IdentityError(
        'LAUNCH_STAFF_NOT_FOUND',
        'No active staff member matched the launch ticket identity',
      )
    }

    return result.data.staff
  }

  #resolveActorDbCandidates(
    workspaceId: string,
    actorId: string,
  ): LaunchCandidateRole[] {
    const dbRoles = this.#repository.listActiveMembershipRolesForActor(workspaceId, actorId)
    if (dbRoles.length === 0) return []
    const resolved = this.#workspaces.resolveWorkspaceRoleResources(workspaceId, {
      locationIds: dbRoles.map(row => row.location_id),
      practitionerIds: dbRoles.map(row => row.practitioner_id),
      practitionerRoleIds: dbRoles.map(row => row.practitioner_role_id),
    })
    if (resolved === undefined) return []
    const worldMode = this.#resolveWorldMode(resolved.worldMode)

    const candidates: LaunchCandidateRole[] = []
    for (const row of dbRoles) {
      if (!resolved.resources.has(`PractitionerRole/${row.practitioner_role_id}`)) continue
      const practitioner = parseResourceJson(resolved.resources.get(`Practitioner/${row.practitioner_id}`))
      const practitionerName = extractPractitionerName(practitioner)
      if (practitionerName === undefined) continue
      const location = parseResourceJson(resolved.resources.get(`Location/${row.location_id}`))
      const locationName = extractLocationName(location)
      candidates.push({
        actorId: row.actor_id,
        departmentId: row.organization_id,
        epoch: resolved.epoch,
        ...(locationName === null ? {} : { locationName }),
        membershipId: row.membership_id,
        practitionerId: row.practitioner_id,
        practitionerName,
        practitionerRoleId: row.practitioner_role_id,
        roleCode: row.role_code,
        scenarioRunId: resolved.scenarioRunId,
        wardId: row.location_id,
        worldMode,
        workspaceId: row.workspace_id,
      })
    }
    return candidates
  }

  #resolveAuthorizedLaunchCandidates(
    workspaceId: string,
    staff: StaffIdentityRecord,
  ): LaunchCandidateRole[] {
    const dbCandidates = this.#resolveActorDbCandidates(workspaceId, staff.actorId)
    if (dbCandidates.length === 0) return []

    const dbByRoleId = new Map(dbCandidates.map(candidate => [candidate.practitionerRoleId, candidate] as const))
    const merged: LaunchCandidateRole[] = []
    const seen = new Set<string>()
    for (const staffRole of staff.roles) {
      if (!staffRole.active) continue
      if (seen.has(staffRole.practitionerRoleId)) continue
      const local = dbByRoleId.get(staffRole.practitionerRoleId)
      if (local === undefined || local.roleCode !== staffRole.roleCode) continue
      seen.add(staffRole.practitionerRoleId)
      merged.push({
        ...local,
        ...(staffRole.departmentId === undefined ? {} : { matchDepartmentId: staffRole.departmentId }),
        ...(staffRole.wardId === undefined ? {} : { matchWardId: staffRole.wardId }),
        ...(staffRole.hospitalWide === undefined ? {} : { hospitalWide: staffRole.hospitalWide }),
        ...(staffRole.wardName === undefined ? {} : { locationName: staffRole.wardName }),
      })
    }
    return merged
  }

  #collectSelfTrustedOrigins(): readonly string[] {
    const origins = new Set<string>()
    for (const candidate of [this.#authBaseUrl, ...this.#trustedOrigins]) {
      try {
        origins.add(new URL(candidate).origin)
      } catch {
        // 忽略无效源项
      }
    }
    return [...origins]
  }

  async #resolveAndValidateLaunchPatientEncounterContext(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly sourceSystem: string
    readonly patientId?: string | undefined
    readonly encounterId?: string | undefined
  }): Promise<{
    readonly encounterSnapshot?: PatientEncounterFeedPayload | undefined
    readonly encounterFeedStatus?: 'found' | 'not-found' | 'unconnected' | 'unknown' | undefined
  }> {
    const trimmedPatientId = input.patientId?.trim()
    const trimmedEncounterId = input.encounterId?.trim()
    const hasPatient = trimmedPatientId !== undefined && trimmedPatientId.length > 0
    const hasEncounter = trimmedEncounterId !== undefined && trimmedEncounterId.length > 0
    if (!hasPatient && !hasEncounter) {
      return {}
    }

    const scope = { workspaceId: input.workspaceId, epoch: input.epoch }
    let encounterSnapshot: PatientEncounterFeedPayload | undefined
    let encounterFeedStatus: 'found' | 'not-found' | 'unconnected' | 'unknown' | undefined

    const encounterFeedPort = this.#launchPortResolver?.getPatientEncounterFeedPort()
    if (encounterFeedPort !== undefined && hasEncounter) {
      const fetched = await encounterFeedPort.fetchById({
        epoch: scope.epoch,
        sourceId: trimmedEncounterId,
        sourceSystem: input.sourceSystem,
        workspaceId: scope.workspaceId,
      })
      encounterFeedStatus = fetched.status
      if (fetched.status === 'found') {
        encounterSnapshot = fetched.payload
      }
    }

    const resolveLocalPatientView = (rawId: string | undefined): LaunchPatientIdentityView | undefined => {
      const candidate = rawId?.trim()
      if (candidate === undefined || candidate.length === 0) return undefined
      const direct = this.#fhir.tryRead(scope, 'Patient', candidate)
      const resource = direct ?? (() => {
        const matches = this.#fhir.searchAll(scope, 'Patient', new URLSearchParams({ identifier: candidate }))
        return matches.length === 1 ? matches[0] : undefined
      })()
      if (resource === undefined) return undefined
      const identifierValues: string[] = []
      if (Array.isArray(resource.identifier)) {
        for (const entry of resource.identifier) {
          if (typeof entry === 'object' && entry !== null && 'value' in entry && typeof entry.value === 'string') {
            identifierValues.push(entry.value)
          }
        }
      }
      return { id: resource.id, identifierValues }
    }

    const resolveLocalEncounterPatientId = (rawEncounterId: string | undefined): string | undefined => {
      const candidate = rawEncounterId?.trim()
      if (candidate === undefined || candidate.length === 0) return undefined
      const encounter = this.#fhir.tryRead(scope, 'Encounter', candidate)
      if (encounter === undefined) return undefined
      return extractPatientReferenceId(encounter.subject)
    }

    const localEncounterPatientId = resolveLocalEncounterPatientId(trimmedEncounterId)
    assertLaunchPatientEncounterConsistent({
      explicitPatientId: trimmedPatientId,
      explicitPatient: resolveLocalPatientView(trimmedPatientId),
      snapshotExternalPatientId: encounterSnapshot?.externalPatientId,
      snapshotPatient: resolveLocalPatientView(encounterSnapshot?.externalPatientId),
      localEncounterPatientId,
      localEncounterPatient: resolveLocalPatientView(localEncounterPatientId),
    })

    return {
      ...(encounterSnapshot === undefined ? {} : { encounterSnapshot }),
      ...(encounterFeedStatus === undefined ? {} : { encounterFeedStatus }),
    }
  }

  async #completeLaunchWithSelectedRole(input: {
    readonly selectedRole: NonAdminLaunchCandidateRole
    readonly userId: string
    readonly transportPolicy: LaunchTransportPolicy
    readonly sourceSystem: string
    readonly originTicketIssuer: string
    readonly originTicketJti: string
    readonly nowIso: string
    readonly patientId?: string | undefined
    readonly encounterId?: string | undefined
    readonly departmentId?: string | undefined
    readonly intent?: string | undefined
    readonly preResolvedEncounterContext?: {
      readonly encounterSnapshot?: PatientEncounterFeedPayload | undefined
      readonly encounterFeedStatus?: 'found' | 'not-found' | 'unconnected' | 'unknown' | undefined
    } | undefined
  }): Promise<LaunchContextExchangeResult> {
    const { selectedRole } = input
    const actor: ActorContext = {
      actorId: selectedRole.actorId,
      actorKind: 'human',
      epoch: selectedRole.epoch,
      locationId: selectedRole.wardId,
      organizationId: selectedRole.departmentId,
      practitionerId: selectedRole.practitionerId,
      practitionerRoleId: selectedRole.practitionerRoleId,
      roleCode: selectedRole.roleCode,
      scenarioRunId: selectedRole.scenarioRunId,
      workspaceId: selectedRole.workspaceId,
    }

    let resolvedCaseId: string | undefined
    let resolvedEncounterId = input.encounterId
    let resolvedPatientId = input.patientId
    let overridePath: string | undefined

    const encounterContext = input.preResolvedEncounterContext
      ?? await this.#resolveAndValidateLaunchPatientEncounterContext({
        epoch: selectedRole.epoch,
        ...(input.encounterId === undefined ? {} : { encounterId: input.encounterId }),
        ...(input.patientId === undefined ? {} : { patientId: input.patientId }),
        sourceSystem: input.sourceSystem,
        workspaceId: selectedRole.workspaceId,
      })

    // 仅门诊医生允许按需经 patient-encounter-feed 与 outpatient.case.direct-intake 进入门诊接诊页；
    // 住院医生、病区护士等其余岗位严禁触发门诊直入接诊，但患者与就诊一致性已在上文对全部岗位统一校验。
    if (
      selectedRole.roleCode === 'outpatient-doctor'
      && (input.patientId !== undefined || input.encounterId !== undefined)
    ) {
      const { encounterSnapshot, encounterFeedStatus } = encounterContext
      const directIntakePort = this.#directOutpatientLaunchIntake
        ?? this.#launchPortResolver?.getOutpatientDirectIntakePort()
      if (directIntakePort !== undefined) {
        const idempotencyDigest = createHash('sha256')
          .update(`${input.originTicketIssuer}\0${input.originTicketJti}`)
          .digest('hex')
          .slice(0, 48)
        const intakeResult = await directIntakePort.ensureOutpatientLaunchCase({
          actor,
          ...(input.departmentId === undefined ? {} : { departmentId: input.departmentId }),
          ...(encounterFeedStatus === undefined ? {} : { encounterFeedStatus }),
          ...(input.encounterId === undefined ? {} : { encounterId: input.encounterId }),
          ...(encounterSnapshot === undefined ? {} : { encounterSnapshot }),
          epoch: selectedRole.epoch,
          idempotencyKey: `launch-direct-intake-${idempotencyDigest}`,
          ...(input.intent === undefined ? {} : { intent: input.intent }),
          ...(input.patientId === undefined ? {} : { patientId: input.patientId }),
          scenarioRunId: selectedRole.scenarioRunId,
          sourceSystem: input.sourceSystem,
          workspaceId: selectedRole.workspaceId,
        })
        if (intakeResult !== undefined) {
          resolvedCaseId = intakeResult.caseId
          resolvedEncounterId = intakeResult.encounterId ?? resolvedEncounterId
          resolvedPatientId = intakeResult.patientId ?? resolvedPatientId
          overridePath = intakeResult.redirectPath
        }
      }
    }

    const authContext = await this.auth.$context
    const createdSession = await authContext.internalAdapter.createSession(input.userId)
    if (!createdSession) {
      throw new IdentityError('AUTHENTICATION_REQUIRED', 'Failed to issue clinical session for launch')
    }
    this.#repository.upsertAuthSessionContext(
      createdSession.id,
      selectedRole.membershipId,
      selectedRole.practitionerRoleId,
      input.nowIso,
    )

    const signature = createHmac('sha256', authContext.secret)
      .update(createdSession.token)
      .digest('base64')
    const signedCookieValue = encodeURIComponent(`${createdSession.token}.${signature}`)
    const setCookie = serializeLaunchSessionCookie({
      cookieName: authContext.authCookies.sessionToken.name,
      maxAgeSeconds: authContext.sessionConfig.expiresIn,
      policy: input.transportPolicy,
      signedCookieValue,
    })

    const location = buildLaunchWorkbenchRedirectUrl({
      ...(resolvedCaseId === undefined ? {} : { caseId: resolvedCaseId }),
      ...(resolvedEncounterId === undefined ? {} : { encounterId: resolvedEncounterId }),
      ...(overridePath === undefined ? {} : { overridePath }),
      ...(resolvedPatientId === undefined ? {} : { patientId: resolvedPatientId }),
      practitionerRoleId: selectedRole.practitionerRoleId,
      roleCode: selectedRole.roleCode,
    })

    return {
      cspFrameAncestors: input.transportPolicy.cspFrameAncestors,
      displayMode: input.transportPolicy.displayMode,
      kind: 'redirect',
      location,
      practitionerRoleId: selectedRole.practitionerRoleId,
      roleCode: selectedRole.roleCode,
      setCookie,
    }
  }

  #agentClient(row: AgentClientRow) {
    return agentClientSchema.parse({
      actorId: row.actor_id,
      agentClientId: row.agent_client_id,
      createdAt: row.created_at,
      name: row.name,
      status: row.status,
    })
  }

  #resolveWorldMode(workspaceWorldMode: HisOperationWorld): HisOperationWorld {
    return this.#currentWorldOverride ?? workspaceWorldMode
  }

  #agentGrant(row: AgentGrantBaseRow) {
    const workspace = this.#workspaces.getWorkspaceState(row.workspace_id)
    const currentWorld = workspace === undefined
      ? undefined
      : this.#resolveWorldMode(workspace.worldMode)
    const runStatus = this.#workspaces.getScenarioRunStatus(row.workspace_id, row.epoch, row.scenario_run_id) ?? null
    const status = evaluateAgentGrantStatus({
      activeEpoch: workspace?.activeEpoch ?? null,
      catalogHash: row.catalog_hash,
      clientStatus: row.client_status,
      ...(currentWorld === undefined ? {} : { currentWorld }),
      expectedCatalogHash: this.#catalogHash,
      expiresAt: row.expires_at,
      grantEpoch: row.epoch,
      nowIso: this.#now().toISOString(),
      policyVersion: row.policy_version,
      purpose: row.purpose,
      revokedAt: row.revoked_at,
      runStatus,
      workspacePolicyVersion: workspace?.policyVersion ?? -1,
    })
    const proposeOperationIds = this.#repository.listAgentGrantProposeOperationIds(
      row.workspace_id,
      row.epoch,
      row.grant_id,
    )
    return agentCapabilityGrantViewSchema.parse({
      agentClientId: row.agent_client_id,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      grantId: row.grant_id,
      operationIds: this.#repository.listAgentGrantOperationIds(row.workspace_id, row.epoch, row.grant_id),
      practitionerRoleId: row.practitioner_role_id,
      ...(proposeOperationIds.length === 0 ? {} : { proposeOperationIds }),
      purpose: row.purpose,
      revokedAt: row.revoked_at,
      status,
    })
  }

  #resolveValidatedAgentToken(token: string): {
    readonly row: ActiveAgentTokenRow
    readonly worldMode: HisOperationWorld
  } {
    const row = this.#repository.findActiveAgentTokenGrant(hashAgentToken(token))
    if (row === undefined) {
      throw new IdentityError('AGENT_TOKEN_INVALID', 'The Agent Capability Grant is invalid')
    }
    const workspace = this.#workspaces.getWorkspaceState(row.workspace_id)
    if (workspace === undefined) {
      throw new IdentityError('AGENT_TOKEN_INVALID', 'The Agent Capability Grant is invalid')
    }
    const currentWorld = this.#resolveWorldMode(workspace.worldMode)
    const runStatus = this.#workspaces.getScenarioRunStatus(row.workspace_id, row.epoch, row.scenario_run_id) ?? null
    const status = evaluateAgentGrantStatus({
      activeEpoch: workspace.activeEpoch,
      catalogHash: row.catalog_hash,
      clientStatus: row.status,
      currentWorld,
      expectedCatalogHash: this.#catalogHash,
      expiresAt: row.expires_at,
      grantEpoch: row.epoch,
      nowIso: this.#now().toISOString(),
      policyVersion: row.policy_version,
      purpose: row.purpose,
      revokedAt: null,
      runStatus,
      workspacePolicyVersion: workspace.policyVersion,
    })
    if (status !== 'active') {
      throw new IdentityError('AGENT_TOKEN_INVALID', 'The Agent Capability Grant is invalid')
    }
    return { row, worldMode: currentWorld }
  }

  #requireOperation(operationId: string): HisOperationDefinition {
    const operation = this.#operationsById.get(operationId)
    if (operation === undefined) {
      throw new IdentityError('OPERATION_NOT_ALLOWED', `Operation ${operationId} is not a recognized HIS operation`)
    }
    return operation
  }

  #agentActorContext(row: ActiveAgentTokenRow): ActorContext {
    return {
      actorId: row.actor_id,
      actorKind: 'agent',
      agentGrantId: row.grant_id,
      agentGrantPurpose: row.purpose,
      epoch: row.epoch,
      locationId: row.location_id,
      organizationId: row.organization_id,
      practitionerId: row.practitioner_id,
      practitionerRoleId: row.practitioner_role_id,
      roleCode: row.role_code,
      scenarioRunId: row.scenario_run_id,
      workspaceId: row.workspace_id,
    }
  }

  #delegatedActorContext(session: VerifiedDelegatedSession): ActorContext {
    return {
      actorId: session.actorId,
      actorKind: 'agent',
      delegatedSessionId: session.delegatedSessionId,
      delegatingActorId: session.delegatingActorId,
      epoch: session.epoch,
      locationId: session.locationId,
      organizationId: session.organizationId,
      practitionerId: session.practitionerId,
      practitionerRoleId: session.practitionerRoleId,
      roleCode: session.roleCode,
      scenarioRunId: session.scenarioRunId,
      workspaceId: session.workspaceId,
    }
  }

  #createBuiltinDelegatedSessionVerifier(): DelegatedSessionVerifierPort {
    return {
      resolveFromHeaders: (headers) => {
        const bound = getInProcessDelegatedSessionRequest(headers)
        if (bound === undefined) return undefined
        const roleRow = this.#repository.resolveActiveBuiltinDelegatedRole({
          actorId: bound.actorId,
          delegatedSessionId: bound.delegatedSessionId,
          delegatingActorId: bound.delegatingActorId,
          nowMs: Math.trunc(this.#now().getTime()),
          practitionerRoleId: bound.practitionerRoleId,
          workspaceId: bound.workspaceId,
        })
        if (roleRow === undefined) {
          // 保留委托会话标记，交由后续 verifySession 统一返回 401 AGENT_TOKEN_INVALID
          return bound
        }
        const resolvedResources = this.#workspaces.resolveWorkspaceRoleResources(bound.workspaceId, {
          locationIds: [roleRow.location_id],
          practitionerIds: [roleRow.practitioner_id],
          practitionerRoleIds: [roleRow.practitioner_role_id],
        })
        return {
          actorId: bound.actorId,
          delegatedSessionId: bound.delegatedSessionId,
          delegatingActorId: bound.delegatingActorId,
          epoch: bound.epoch,
          locationId: roleRow.location_id,
          organizationId: roleRow.organization_id,
          practitionerId: roleRow.practitioner_id,
          practitionerRoleId: roleRow.practitioner_role_id,
          roleCode: roleRow.role_code,
          scenarioRunId: resolvedResources?.scenarioRunId ?? bound.scenarioRunId,
          workspaceId: bound.workspaceId,
        }
      },
      verifySession: (input) => {
        const workspace = this.#workspaces.getWorkspaceState(input.workspaceId)
        if (workspace === undefined || workspace.activeEpoch !== input.epoch) {
          return false
        }
        const roleRow = this.#repository.resolveActiveBuiltinDelegatedRole({
          actorId: input.actorId,
          delegatedSessionId: input.delegatedSessionId,
          delegatingActorId: input.delegatingActorId,
          nowMs: Math.trunc(this.#now().getTime()),
          practitionerRoleId: input.practitionerRoleId,
          workspaceId: input.workspaceId,
        })
        if (roleRow === undefined) {
          return false
        }
        return this.#fhir.tryRead(
          { workspaceId: input.workspaceId, epoch: input.epoch },
          'PractitionerRole',
          roleRow.practitioner_role_id,
        ) !== undefined
      },
    }
  }

  #resolveDelegatedSessionActor(
    session: VerifiedDelegatedSession,
    operationId: string,
  ): ActorContext {
    const workspace = this.#workspaces.getWorkspaceState(session.workspaceId)
    if (workspace === undefined) {
      throw new IdentityError('AGENT_TOKEN_INVALID', 'The delegated session workspace is unavailable')
    }
    const currentWorld = this.#resolveWorldMode(workspace.worldMode)
    if (
      this.#delegatedSessionVerifier === undefined
      || !this.#delegatedSessionVerifier.verifySession({
        actorId: session.actorId,
        delegatedSessionId: session.delegatedSessionId,
        delegatingActorId: session.delegatingActorId,
        epoch: session.epoch,
        practitionerRoleId: session.practitionerRoleId,
        workspaceId: session.workspaceId,
      })
    ) {
      throw new IdentityError('AGENT_TOKEN_INVALID', 'The delegated session is no longer valid')
    }
    const operation = this.#requireOperation(operationId)
    // 内置助手按 agent 身份经网关校验；第 2 步不查外部授权表、不受“签发外部智能体授权”部署策略约束，
    // 按固定规则仅放行查询（query）、只读预检与 propose 操作。
    assertOperationGatewayPolicy({
      actorKind: 'agent',
      allowlistDeniedMessage: `Operation ${operation.id} is not allowed by built-in assistant gateway rules`,
      currentWorld,
      grantPurpose: 'assist',
      isAllowlisted: () => isBuiltinAssistantFixedRuleOperation(operation),
      operation,
      roleCode: session.roleCode,
    })
    return this.#delegatedActorContext(session)
  }

  #resolveInProcessProposalActor(
    dispatch: InProcessProposalDispatchContext,
    operationId: string,
  ): ActorContext {
    const workspace = this.#workspaces.getWorkspaceState(dispatch.workspaceId)
    if (workspace === undefined) {
      throw new IdentityError('AUTHENTICATION_REQUIRED', 'Workspace state is unavailable')
    }
    const currentWorld = this.#resolveWorldMode(workspace.worldMode)
    const operation = this.#requireOperation(operationId)

    // 已持久化的提议在审批或自动恢复时仍须符合当前目录。
    if (!isTier2ProposableOperation(operation)) {
      throw new IdentityError('OPERATION_NOT_PROPOSABLE', `Operation ${operation.id} cannot be dispatched by proposal`)
    }
    if (dispatch.kind === 'approved-proposal') {
      if (dispatch.operationId !== operation.id) {
        throw new IdentityError('OPERATION_NOT_ALLOWED', 'Dispatched operation does not match approved proposal')
      }
      this.#assertHumanOperationAllowed(dispatch.actor, operation.id, {
        auditDeniedRead: false,
        currentWorld,
      })
      return dispatch.actor
    }

    // auto-proposal：网关核验提议存在、为免审批、仍待执行，且提出者／目标操作／输入一致，
    // 并复检外部授权或委托会话仍有效后，放行第 2、3 步；第 1 步（世界）与第 4 步（岗位）照常拦截。
    if (dispatch.operationId !== operation.id || this.#autoProposalVerifier === undefined) {
      throw new IdentityError('OPERATION_NOT_ALLOWED', 'Auto-proposal dispatch context is invalid')
    }
    const verified = this.#autoProposalVerifier.verifyPendingAutoProposalForDispatch({
      canonicalInputJson: dispatch.canonicalInputJson,
      epoch: dispatch.epoch,
      operationId: operation.id,
      proposalId: dispatch.proposalId,
      proposedByActorId: dispatch.actor.actorId,
      workspaceId: dispatch.workspaceId,
    })
    if (!verified.ok) {
      throw new IdentityError('OPERATION_NOT_ALLOWED', 'Auto-proposal verification failed or proposal is no longer pending')
    }
    if (verified.agentGrantId !== null) {
      const grantActive = this.#repository.isAgentGrantActiveForProposeOperation({
        actorId: dispatch.actor.actorId,
        catalogHash: this.#catalogHash,
        epoch: dispatch.epoch,
        grantId: verified.agentGrantId,
        nowIso: this.#now().toISOString(),
        operationId: operation.id,
        practitionerRoleId: verified.delegatedPractitionerRoleId ?? dispatch.actor.practitionerRoleId ?? '',
        roleCode: dispatch.actor.roleCode,
        scenarioRunId: dispatch.actor.scenarioRunId,
        workspaceId: dispatch.workspaceId,
        workspacePolicyVersion: workspace.policyVersion,
      })
      if (!grantActive) {
        throw new IdentityError('AGENT_TOKEN_INVALID', 'The Agent Capability Grant for this auto-proposal is no longer active')
      }
    } else if (verified.delegatedSessionId !== null && verified.delegatingActorId !== null) {
      const sessionValid = this.#delegatedSessionVerifier?.verifySession({
        actorId: dispatch.actor.actorId,
        delegatedSessionId: verified.delegatedSessionId,
        delegatingActorId: verified.delegatingActorId,
        epoch: dispatch.epoch,
        practitionerRoleId: verified.delegatedPractitionerRoleId ?? dispatch.actor.practitionerRoleId ?? '',
        workspaceId: dispatch.workspaceId,
      }) === true
      if (!sessionValid) {
        throw new IdentityError('AGENT_TOKEN_INVALID', 'The delegated session for this auto-proposal is no longer active')
      }
    } else {
      throw new IdentityError('AGENT_TOKEN_INVALID', 'Auto-proposal lacks a valid agent grant or delegated session')
    }

    // Step 1: world
    if (!operation.worlds.includes(currentWorld)) {
      throw new IdentityError(
        'OPERATION_WORLD_NOT_ALLOWED',
        `Operation ${operation.id} is not available in the ${currentWorld} world`,
      )
    }
    // Step 4: role
    if (!operation.roles.includes(dispatch.actor.roleCode as RoleCode)) {
      throw new IdentityError(
        'ROLE_NOT_ALLOWED',
        `Operation ${operation.id} is not available to Practitioner Role ${dispatch.actor.roleCode}`,
      )
    }
    return {
      ...dispatch.actor,
      autoProposalId: dispatch.proposalId,
    }
  }

  #assertAgentOperationAllowed(
    row: ActiveAgentTokenRow,
    operationId: string,
    currentWorld: HisOperationWorld,
  ): void {
    const operation = this.#requireOperation(operationId)
    assertOperationGatewayPolicy({
      actorKind: 'agent',
      currentWorld,
      grantPurpose: row.purpose,
      isAllowlisted: () => this.#repository.hasAgentGrantOperation(
        row.workspace_id,
        row.epoch,
        row.grant_id,
        operation.id,
        'invoke',
      ),
      operation,
      roleCode: row.role_code,
    })
  }

  listBootstrapAccounts(): readonly {
    readonly roleCode: string
    readonly name: string
    readonly practitionerId: string
  }[] {
    return syntheticAccounts.map(account => ({
      roleCode: account.roleCode,
      name: account.name,
      practitionerId: account.practitionerId,
    }))
  }

  resolveActorDisplayName(actorId: string): string | undefined {
    return this.#repository.findActorDisplayName(actorId)
  }

  resolveSeededRoleActor(
    scope: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>,
    roleCode: 'administrator' | 'outpatient-doctor' | 'registrar' | 'pharmacist' | 'ward-nurse' | 'inpatient-doctor',
  ): ActorContext | undefined {
    const account = syntheticAccounts.find(item => item.roleCode === roleCode)
    if (account === undefined) return undefined
    const roleRow = this.#repository
      .listActiveMembershipRolesForActor(scope.workspaceId, account.actorId)
      .find(row => row.role_code === roleCode)
    if (roleRow === undefined) return undefined
    return {
      actorId: account.actorId,
      actorKind: 'human',
      epoch: scope.epoch,
      locationId: roleRow.location_id,
      organizationId: roleRow.organization_id,
      practitionerId: roleRow.practitioner_id,
      practitionerRoleId: roleRow.practitioner_role_id,
      roleCode: roleRow.role_code,
      scenarioRunId: scope.scenarioRunId,
      workspaceId: scope.workspaceId,
    }
  }

  #assertHumanOperationAllowed(
    actor: ActorContext,
    operationId: string,
    options: { readonly auditDeniedRead: boolean; readonly currentWorld: HisOperationWorld; readonly auditOperation?: string },
  ): void {
    const operation = this.#requireOperation(operationId)
    assertOperationGatewayPolicy({
      actorKind: 'human',
      currentWorld: options.currentWorld,
      onRoleDenied: () => {
        if (options.auditDeniedRead && operation.risk === 'read') {
          try {
            this.#commands.auditRead(actor, options.auditOperation ?? operation.id, { roleCode: actor.roleCode }, 'failed')
          } catch {
            // Preserve the original ROLE_NOT_ALLOWED rejection if audit storage is unavailable.
          }
        }
      },
      operation,
      roleCode: actor.roleCode,
    })
  }

  async #administratorSession(
    headers: Headers,
    trustedMutation = true,
  ): Promise<ResolvedSessionContext> {
    if (trustedMutation) this.assertTrustedMutation(headers)
    const session = await this.resolveSessionContext(headers, {
      requirePractitionerRoleHeader: trustedMutation,
    })
    if (session.actor.roleCode !== 'administrator') {
      throw new IdentityError('ROLE_NOT_ALLOWED', 'The selected Practitioner Role must be administrator')
    }
    return session
  }
}
