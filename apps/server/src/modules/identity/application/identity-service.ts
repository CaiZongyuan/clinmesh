import { randomBytes, randomUUID } from 'node:crypto'
import type { RoleCode } from '@clinmesh/contracts/his'
import type { ContractModuleId } from '@clinmesh/contracts/runtime-assembly'
import {
  matchHisOperation,
  type HisOperationDefinition,
  type HisOperationWorld,
} from '@clinmesh/contracts/his-operations'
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
  type ActorContext,
  type ClinMeshDatabase,
  type CommandExecutor,
  type DeploymentPolicyGuard,
} from '../../../kernel/index.ts'
import {
  DEFAULT_DEMO_PASSWORD,
  DOCTOR_TASK_CONTEXT_OPERATIONS,
  IdentityError,
  assertOperationGatewayPolicy,
  computeOperationCatalogHash,
  evaluateAgentGrantStatus,
  getOperationCatalogIndex,
  hashAgentToken,
  isAgentGrantOperationIdentityAllowed,
  parseBearerAgentToken,
  syntheticAccounts,
} from '../domain/accounts.ts'
import { assertSystemPrincipalOperationAllowed } from '../domain/system-principals.ts'
import {
  createBetterAuth,
  type BetterAuthPasswordHasher,
} from '../infra/better-auth-adapter.ts'
import {
  IdentityRepository,
  type ActiveAgentTokenRow,
  type AgentClientRow,
  type AgentGrantBaseRow,
} from '../infra/identity-repository.ts'
import {
  BETTER_AUTH_CREDENTIAL_PROVIDER_ID,
  BETTER_AUTH_LOCAL_CREDENTIAL_ISSUER,
  DEFAULT_DEMO_ACCOUNT_SCRYPT_HASHES,
} from '../infra/prehashed-demo-accounts.ts'
import type {
  CreateAgentGrantInput,
  IdentityPort,
  ProvisionDiagnosticSystemActorsInput,
  ResolveSystemActorInput,
  ResolvedSessionContext,
  SeedSyntheticAccountsInput,
} from '../ports.ts'

/**
 * Reusable workspace initialization primitive that idempotently provisions the
 * three diagnostic system principals (`actor-lis-system`, `actor-ris-system`,
 * `actor-pathology-system`) as active `workspace_actor(kind = 'system')` rows.
 * Reused by sandbox workspace installation and future W2 `live` init commands.
 */
export function provisionWorkspaceDiagnosticSystemActors(
  database: ClinMeshDatabase,
  input: ProvisionDiagnosticSystemActorsInput,
  options: { readonly now?: () => Date; readonly workspaces?: WorkspaceRepository } = {},
): void {
  const workspaces = options.workspaces ?? new WorkspaceRepository(database)
  const createdAt = input.createdAt
    ?? workspaces.getWorkspaceState(input.workspaceId)?.createdAt
    ?? (options.now ?? (() => new Date()))().toISOString()
  new IdentityRepository(database).ensureDiagnosticSystemActors({
    createdAt,
    workspaceId: input.workspaceId,
  })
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
  trustedOrigins: string[]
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

export class IdentityService implements IdentityPort {
  readonly auth: ReturnType<typeof createBetterAuth>
  #bootedModules: readonly ContractModuleId[] | undefined = undefined
  readonly #catalogHash: string
  readonly #commands: CommandExecutor
  readonly #deploymentPolicy: DeploymentPolicyGuard | undefined
  readonly #currentWorldOverride: HisOperationWorld | undefined
  readonly #fhir: FhirRepository
  readonly #hasCustomPasswordHasher: boolean
  readonly #now: () => Date
  readonly #operations: readonly HisOperationDefinition[] | undefined
  readonly #operationsById: ReadonlyMap<string, HisOperationDefinition>
  readonly #repository: IdentityRepository
  readonly #trustedOrigin: string
  readonly #trustedOrigins: Set<string>
  readonly #workspaces: WorkspaceRepository

  constructor(database: ClinMeshDatabase, options: IdentityServiceOptions) {
    this.#repository = new IdentityRepository(database)
    this.#workspaces = options.workspaces ?? new WorkspaceRepository(database)
    this.#fhir = options.fhir ?? new FhirRepository(database, options.now === undefined ? {} : { now: options.now })
    this.#commands = options.commands
    this.#deploymentPolicy = options.deploymentPolicy
    this.#currentWorldOverride = options.currentWorld
    this.#hasCustomPasswordHasher = options.passwordHasher !== undefined
    this.#operations = options.operations
    this.#operationsById = getOperationCatalogIndex(options.operations).byId
    this.#catalogHash = computeOperationCatalogHash(options.operations)
    this.#now = options.now ?? (() => new Date())
    this.#trustedOrigin = options.trustedOrigins[0] ?? new URL(options.authBaseUrl).origin
    this.#trustedOrigins = new Set(options.trustedOrigins)
    this.auth = createBetterAuth(database, {
      authBaseUrl: options.authBaseUrl,
      authSecret: options.authSecret,
      ...(options.passwordHasher === undefined ? {} : { passwordHasher: options.passwordHasher }),
      trustedOrigins: options.trustedOrigins,
    })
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
    const authorized = this.#repository.isActorContextAuthorized({
      catalogHash: this.#catalogHash,
      context,
      currentWorld,
      nowIso: this.#now().toISOString(),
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
    if (parseBearerAgentToken(headers.get('authorization')) !== undefined && headers.get('cookie') === null) return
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
    return this.#commands.execute({
      context: session.actor,
      dataSchema: agentCapabilityGrantSchema,
      expectedVersions: {},
      idempotencyKey,
      input: { ...input, operationIds, purpose },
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

  async resolveActorContext(headers: Headers, operationId: string): Promise<ActorContext> {
    const token = parseBearerAgentToken(headers.get('authorization'))
    if (token === undefined) {
      const session = await this.resolveSessionContext(headers)
      this.#assertHumanOperationAllowed(session.actor, operationId, {
        auditDeniedRead: true,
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
    if (parseBearerAgentToken(headers.get('authorization')) === undefined) {
      if (operation === undefined) {
        return (await this.resolveSessionContext(headers)).actor
      }
      return this.resolveActorContext(headers, operation.id)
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
      const session = await this.resolveSessionContext(headers)
      const requestOperation = matchHisOperation(method, pathname)
      if (requestOperation !== undefined) {
        this.#assertHumanOperationAllowed(session.actor, requestOperation.id, {
          auditDeniedRead: true,
          currentWorld: session.worldMode,
        })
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
    this.#assertAgentOperationAllowed(row, targetOperation.id, worldMode)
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
    const actorRow = this.#repository.findWorkspaceActor(input.workspaceId, input.actorId)
    if (actorRow === undefined || actorRow.kind !== 'system' || actorRow.status !== 'active') {
      throw new IdentityError(
        'SYSTEM_ACTOR_NOT_ACTIVE',
        `System actor ${input.actorId} is not active in workspace ${input.workspaceId}`,
      )
    }
    const definition = assertSystemPrincipalOperationAllowed({
      actorId: input.actorId,
      operation: input.operation,
      resource: input.resource,
    })
    return {
      actorId: definition.actorId,
      actorKind: 'system',
      epoch: input.epoch,
      organizationId: definition.organizationId,
      roleCode: definition.roleCode,
      scenarioRunId: input.scenarioRunId,
      workspaceId: input.workspaceId,
    }
  }

  provisionDiagnosticSystemActors(input: ProvisionDiagnosticSystemActorsInput): void {
    const createdAt = input.createdAt
      ?? this.#workspaces.getWorkspaceState(input.workspaceId)?.createdAt
      ?? this.#now().toISOString()
    this.#repository.ensureDiagnosticSystemActors({
      createdAt,
      workspaceId: input.workspaceId,
    })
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
    const userIdsByEmail = new Map<string, string>()
    const missingAccounts: Array<(typeof syntheticAccounts)[number]> = []
    for (const account of syntheticAccounts) {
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
        && missingAccounts.length === syntheticAccounts.length
        && this.#repository.countUsers() === 0
      ) {
        attemptedPrehash = true
        const prehashedEntries = syntheticAccounts.map(account => ({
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
          for (const account of syntheticAccounts) {
            const existingUserId = this.#repository.findUserIdByEmail(account.email)
            if (existingUserId === undefined) accountsToSignUp.push(account)
            else userIdsByEmail.set(account.email, existingUserId)
          }
        }
        if (accountsToSignUp.length > 0) {
          // Run sign-ups concurrently so Node's libuv threadpool parallelizes independent salted scrypt hashes.
          await Promise.all(accountsToSignUp.map(async (account) => {
            const response = await this.auth.handler(new Request(
              new URL('/api/auth/sign-up/email', this.#trustedOrigin),
              {
                body: JSON.stringify({
                  email: account.email,
                  name: account.name,
                  password: input.password,
                }),
                headers: {
                  'content-type': 'application/json',
                  origin: this.#trustedOrigin,
                },
                method: 'POST',
              },
            ))
            if (!response.ok) throw new Error(`Synthetic account seed failed for ${account.roleCode}`)
          }))
          for (const account of accountsToSignUp) {
            const userId = this.#repository.findUserIdByEmail(account.email)
            if (userId !== undefined) userIdsByEmail.set(account.email, userId)
          }
        }
      }
    }

    const createdAt = this.#now().toISOString()
    this.#repository.upsertSeededRolesAndMemberships({
      accounts: syntheticAccounts.map((account) => {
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
    const candidates = this.#repository.listMembershipRolesForUser(authSession.user.id, practitionerRoleId)
    let matchedMembershipId: string | undefined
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
        break
      }
    }
    if (matchedMembershipId === undefined) {
      throw new IdentityError('ROLE_NOT_ALLOWED', 'The Practitioner Role is not granted to this account')
    }
    this.#repository.upsertAuthSessionContext(
      authSession.session.id,
      matchedMembershipId,
      practitionerRoleId,
      new Date().toISOString(),
    )
    return this.resolveSessionContext(headers)
  }

  async resolveSessionContext(headers: Headers): Promise<ResolvedSessionContext> {
    const authSession = await this.auth.api.getSession({ headers })
    if (authSession === null) {
      throw new IdentityError('AUTHENTICATION_REQUIRED', 'A valid session is required')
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

    const selectedRole = roles.find(role => role.isSelected) ?? roles[0]
    if (selectedRole === undefined) {
      throw new IdentityError('ROLE_NOT_ALLOWED', 'The account has no active Workspace role')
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
      availableRoles: roles
        .filter(role => role.workspaceId === selectedRole.workspaceId)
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
    return agentCapabilityGrantViewSchema.parse({
      agentClientId: row.agent_client_id,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      grantId: row.grant_id,
      operationIds: this.#repository.listAgentGrantOperationIds(row.workspace_id, row.epoch, row.grant_id),
      practitionerRoleId: row.practitioner_role_id,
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

  #assertHumanOperationAllowed(
    actor: ActorContext,
    operationId: string,
    options: { readonly auditDeniedRead: boolean; readonly currentWorld: HisOperationWorld },
  ): void {
    const operation = this.#requireOperation(operationId)
    assertOperationGatewayPolicy({
      actorKind: 'human',
      currentWorld: options.currentWorld,
      onRoleDenied: () => {
        if (options.auditDeniedRead && operation.risk === 'read') {
          try {
            this.#commands.auditRead(actor, operation.id, { roleCode: actor.roleCode }, 'failed')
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
    const session = await this.resolveSessionContext(headers)
    if (session.actor.roleCode !== 'administrator') {
      throw new IdentityError('ROLE_NOT_ALLOWED', 'The selected Practitioner Role must be administrator')
    }
    return session
  }
}
