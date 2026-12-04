import { randomBytes, randomUUID } from 'node:crypto'
import type { RoleCode } from '@clinmesh/contracts/his'
import {
  getHisOperation,
  matchHisOperation,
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
} from '../../../kernel/index.ts'
import {
  DOCTOR_TASK_CONTEXT_OPERATIONS,
  IdentityError,
  computeOperationCatalogHash,
  evaluateAgentGrantStatus,
  hashAgentToken,
  parseBearerAgentToken,
  previewChiefPhysicianAccount,
  previewChiefPhysicianRoles,
  syntheticAccounts,
} from '../domain/accounts.ts'
import {
  createBetterAuth,
  type BetterAuthPasswordHasher,
} from '../infra/better-auth-adapter.ts'
import {
  IdentityRepository,
  type AgentClientRow,
  type AgentGrantBaseRow,
} from '../infra/identity-repository.ts'
import type {
  CreateAgentGrantInput,
  IdentityPort,
  ResolvedSessionContext,
  SeedSyntheticAccountsInput,
} from '../ports.ts'

export interface IdentityServiceOptions {
  authBaseUrl: string
  authSecret: string
  commands: CommandExecutor
  fhir?: FhirRepository
  hospitalName?: string
  previewMode?: boolean
  workspaces?: WorkspaceRepository
  now?: () => Date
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
  readonly organizationName: string | null
  readonly practitionerId: string
  readonly practitionerName: string
  readonly practitionerRoleId: string
  readonly roleCode: RoleCode
  readonly scenarioRunId: string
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

function extractOrganizationName(resource: Record<string, unknown> | undefined): string | null {
  if (resource === undefined) return null
  return typeof resource.name === 'string' && resource.name.length > 0 ? resource.name : null
}

export type RoleCaseCountReader = (input: {
  readonly epoch: string
  readonly roles: ReadonlyArray<{
    readonly code: RoleCode
    readonly id: string
    readonly locationId: string
    readonly organizationId: string
  }>
  readonly scenarioRunId: string
  readonly workspaceId: string
}) => ReadonlyMap<string, number>

export class IdentityService implements IdentityPort {
  readonly auth: ReturnType<typeof createBetterAuth>
  readonly #catalogHash: string
  readonly #commands: CommandExecutor
  readonly #fhir: FhirRepository
  readonly #hospitalName: string | undefined
  readonly #now: () => Date
  readonly #previewMode: boolean
  readonly #repository: IdentityRepository
  #roleCaseCountReader: RoleCaseCountReader | undefined
  readonly #trustedOrigin: string
  readonly #trustedOrigins: Set<string>
  readonly #workspaces: WorkspaceRepository

  constructor(database: ClinMeshDatabase, options: IdentityServiceOptions) {
    this.#repository = new IdentityRepository(database)
    this.#workspaces = options.workspaces ?? new WorkspaceRepository(database)
    this.#fhir = options.fhir ?? new FhirRepository(database, options.now === undefined ? {} : { now: options.now })
    this.#commands = options.commands
    this.#catalogHash = computeOperationCatalogHash()
    this.#hospitalName = options.hospitalName
    this.#now = options.now ?? (() => new Date())
    this.#previewMode = options.previewMode === true
    this.#trustedOrigin = options.trustedOrigins[0] ?? new URL(options.authBaseUrl).origin
    this.#trustedOrigins = new Set(options.trustedOrigins)
    this.auth = createBetterAuth(database, {
      authBaseUrl: options.authBaseUrl,
      authSecret: options.authSecret,
      ...(options.passwordHasher === undefined ? {} : { passwordHasher: options.passwordHasher }),
      trustedOrigins: options.trustedOrigins,
    })
  }

  setRoleCaseCountReader(reader: RoleCaseCountReader | undefined): void {
    this.#roleCaseCountReader = reader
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
    const authorized = this.#repository.isActorContextAuthorized({
      catalogHash: this.#catalogHash,
      context,
      nowIso: this.#now().toISOString(),
      operations,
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
    const requestedOperations = [...new Set(input.operationIds)]
    const operationIds = [...new Set([
      ...requestedOperations,
      ...(requestedOperations.some(operationId => getHisOperation(operationId).mode !== 'query')
        ? ['command.receipt.get']
        : []),
    ])].toSorted()
    for (const operationId of operationIds) {
      const operation = getHisOperation(operationId)
      if (!operation.roles.includes(role.code)) {
        throw new IdentityError(
          'OPERATION_NOT_ALLOWED',
          `Operation ${operationId} is not available to Practitioner Role ${role.code}`,
        )
      }
    }
    const workspace = this.#workspaces.getWorkspaceState(session.actor.workspaceId)
    if (workspace === undefined) {
      throw new IdentityError('AUTHENTICATION_REQUIRED', 'Workspace state is unavailable')
    }
    return this.#commands.execute({
      context: session.actor,
      dataSchema: agentCapabilityGrantSchema,
      expectedVersions: {},
      idempotencyKey,
      input: { ...input, operationIds },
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
    if (token === undefined) return (await this.resolveSessionContext(headers)).actor
    const row = this.#repository.findActiveAgentTokenGrant(hashAgentToken(token))
    if (row === undefined) {
      throw new IdentityError('AGENT_TOKEN_INVALID', 'The Agent Capability Grant is invalid')
    }
    const workspace = this.#workspaces.getWorkspaceState(row.workspace_id)
    const runStatus = this.#workspaces.getScenarioRunStatus(row.workspace_id, row.epoch, row.scenario_run_id)
    if (
      workspace === undefined
      || runStatus !== 'active'
      || row.expires_at <= this.#now().toISOString()
      || workspace.activeEpoch !== row.epoch
      || row.catalog_hash !== this.#catalogHash
      || row.policy_version !== workspace.policyVersion
    ) {
      throw new IdentityError('AGENT_TOKEN_INVALID', 'The Agent Capability Grant is invalid')
    }
    if (!this.#repository.hasAgentGrantOperation(row.workspace_id, row.epoch, row.grant_id, operationId)) {
      throw new IdentityError('OPERATION_NOT_ALLOWED', `Operation ${operationId} is not allowed by this Agent Grant`)
    }
    const operation = getHisOperation(operationId)
    if (!operation.roles.includes(row.role_code)) {
      throw new IdentityError('OPERATION_NOT_ALLOWED', `Operation ${operationId} is not available to this role`)
    }
    return {
      actorId: row.actor_id,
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

  async resolveRequestActor(
    headers: Headers,
    method: string,
    pathname: string,
  ): Promise<ActorContext> {
    if (parseBearerAgentToken(headers.get('authorization')) === undefined) {
      return (await this.resolveSessionContext(headers)).actor
    }
    const operation = matchHisOperation(method, pathname)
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
    const actor = await this.resolveRequestActor(headers, method, pathname)
    if (parseBearerAgentToken(headers.get('authorization')) !== undefined) {
      await this.resolveActorContext(headers, targetOperationId)
    }
    return actor
  }

  async resolveAdministratorActor(
    headers: Headers,
    method: string,
    pathname: string,
  ): Promise<ActorContext> {
    if (parseBearerAgentToken(headers.get('authorization')) !== undefined) {
      const actor = await this.resolveRequestActor(headers, method, pathname)
      if (actor.roleCode !== 'administrator') {
        throw new IdentityError('ROLE_NOT_ALLOWED', 'An administrator role is required')
      }
      return actor
    }
    const session = await this.resolveSessionContext(headers)
    if (!session.availableRoles.some(role => role.code === 'administrator')) {
      throw new IdentityError('ROLE_NOT_ALLOWED', 'An administrator account is required')
    }
    return session.actor
  }

  async resolveAgentCapabilityContext(headers: Headers) {
    const token = parseBearerAgentToken(headers.get('authorization'))
    if (token === undefined) {
      throw new IdentityError('AGENT_TOKEN_INVALID', 'A valid Agent Capability Grant is required')
    }
    const row = this.#repository.findAgentContextGrant(hashAgentToken(token))
    if (row === undefined) {
      throw new IdentityError('AGENT_TOKEN_INVALID', 'The Agent Capability Grant is invalid')
    }
    const operationIds = this.#repository.listAgentGrantOperationIds(
      row.workspace_id,
      row.epoch,
      row.grant_id,
    )
    const { agentGrantId, ...actor } = await this.resolveActorContext(headers, operationIds[0]!)
    return agentCapabilityContextSchema.parse({
      actor,
      agent: {
        agentClientId: row.agent_client_id,
        name: row.name,
      },
      grant: {
        expiresAt: row.expires_at,
        grantId: agentGrantId,
        operationIds,
        policyVersion: row.policy_version,
      },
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
    const missingAccounts = syntheticAccounts.filter(
      account => this.#repository.findUserIdByEmail(account.email) === undefined,
    )
    if (missingAccounts.length > 0) {
      // Run sign-ups concurrently so Node's libuv threadpool parallelizes independent salted scrypt hashes.
      await Promise.all(missingAccounts.map(async (account) => {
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
    }

    for (const account of syntheticAccounts) {
      const userId = this.#repository.findUserIdByEmail(account.email)
      if (userId === undefined) throw new Error(`Synthetic account was not persisted for ${account.roleCode}`)
      const roleId = `practitioner-role-${account.roleCode}`
      const membershipId = `membership-${account.roleCode}`
      this.#repository.upsertSeededRoleAndMembership({
        actorId: account.actorId,
        createdAt: new Date().toISOString(),
        locationId: ['inpatient-doctor', 'ward-nurse'].includes(account.roleCode)
          ? 'ward-general'
          : `location-${account.roleCode}`,
        membershipId,
        organizationId: ['inpatient-doctor', 'ward-nurse'].includes(account.roleCode)
          ? 'organization-inpatient-medicine'
          : 'organization-clinmesh',
        practitionerId: account.practitionerId,
        roleCode: account.roleCode,
        roleId,
        userId,
        workspaceId: input.workspaceId,
      })
    }
    if (this.#previewMode) {
      if (this.#repository.findUserIdByEmail(previewChiefPhysicianAccount.email) === undefined) {
        const response = await this.auth.handler(new Request(
          new URL('/api/auth/sign-up/email', this.#trustedOrigin),
          {
            body: JSON.stringify({
              email: previewChiefPhysicianAccount.email,
              name: previewChiefPhysicianAccount.name,
              password: input.password,
            }),
            headers: {
              'content-type': 'application/json',
              origin: this.#trustedOrigin,
            },
            method: 'POST',
          },
        ))
        if (!response.ok) throw new Error('Preview chief physician account seed failed')
      }
      const previewUserId = this.#repository.findUserIdByEmail(previewChiefPhysicianAccount.email)
      if (previewUserId === undefined) {
        throw new Error('Preview chief physician account was not persisted')
      }
      const createdAt = new Date().toISOString()
      for (const role of previewChiefPhysicianRoles) {
        this.#repository.upsertSeededRoleAndMembership({
          actorId: previewChiefPhysicianAccount.actorId,
          createdAt,
          locationId: role.locationId,
          membershipId: previewChiefPhysicianAccount.membershipId,
          organizationId: role.organizationId,
          practitionerId: previewChiefPhysicianAccount.practitionerId,
          roleCode: role.roleCode,
          roleId: role.roleId,
          userId: previewUserId,
          workspaceId: input.workspaceId,
        })
      }
    }
    this.#repository.grantAdministratorAllWorkspaceRoles(input.workspaceId)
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
        ...(this.#previewMode ? { organizationIds: workspaceRows.map(row => row.organization_id) } : {}),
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
        const organization = this.#previewMode
          ? parseResourceJson(resolved.resources.get(`Organization/${row.organization_id}`))
          : undefined
        roles.push({
          actorId: row.actor_id,
          epoch: resolved.epoch,
          isSelected: row.is_selected === 1,
          locationId: row.location_id,
          locationName: extractLocationName(location),
          membershipId: row.membership_id,
          organizationId: row.organization_id,
          organizationName: extractOrganizationName(organization),
          practitionerId: row.practitioner_id,
          practitionerName,
          practitionerRoleId: row.practitioner_role_id,
          roleCode: row.role_code,
          scenarioRunId: resolved.scenarioRunId,
          workspaceId: row.workspace_id,
        })
      }
    }

    const explicitSelectedRole = roles.find(role => role.isSelected)
    const selectedRole = explicitSelectedRole
      ?? (this.#previewMode ? roles.find(role => role.roleCode !== 'administrator') : undefined)
      ?? roles[0]
    if (selectedRole === undefined) {
      throw new IdentityError('ROLE_NOT_ALLOWED', 'The account has no active Workspace role')
    }

    const workspaceRoles = roles
      .filter(role => role.workspaceId === selectedRole.workspaceId)
      .toSorted((left, right) => left.practitionerRoleId.localeCompare(right.practitionerRoleId))
    const roleCaseCounts = this.#previewMode && this.#roleCaseCountReader !== undefined
      ? this.#roleCaseCountReader({
          epoch: selectedRole.epoch,
          roles: workspaceRoles.map(role => ({
            code: role.roleCode,
            id: role.practitionerRoleId,
            locationId: role.locationId,
            organizationId: role.organizationId,
          })),
          scenarioRunId: selectedRole.scenarioRunId,
          workspaceId: selectedRole.workspaceId,
        })
      : undefined

    return {
      actor: {
        actorId: selectedRole.actorId,
        epoch: selectedRole.epoch,
        locationId: selectedRole.locationId,
        organizationId: selectedRole.organizationId,
        practitionerId: selectedRole.practitionerId,
        practitionerRoleId: selectedRole.practitionerRoleId,
        roleCode: selectedRole.roleCode,
        scenarioRunId: selectedRole.scenarioRunId,
        workspaceId: selectedRole.workspaceId,
      },
      availableRoles: workspaceRoles.map(role => {
        const activeCaseCount = roleCaseCounts?.get(role.practitionerRoleId)
        return {
          ...(activeCaseCount === undefined ? {} : { activeCaseCount }),
          code: role.roleCode,
          id: role.practitionerRoleId,
          locationId: role.locationId,
          ...(role.locationName === null ? {} : { locationName: role.locationName }),
          organizationId: role.organizationId,
          ...(this.#previewMode && role.organizationName !== null ? { organizationName: role.organizationName } : {}),
          practitionerId: role.practitionerId,
          practitionerName: role.practitionerName,
        }
      }),
      ...(this.#previewMode
        ? {
            ...(this.#hospitalName === undefined ? {} : { hospitalName: this.#hospitalName }),
            previewMode: true,
            roleSelectedExplicitly: explicitSelectedRole !== undefined,
          }
        : {}),
      user: {
        email: authSession.user.email,
        id: authSession.user.id,
        name: authSession.user.name,
      },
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

  #agentGrant(row: AgentGrantBaseRow) {
    const workspace = this.#workspaces.getWorkspaceState(row.workspace_id)
    const runStatus = this.#workspaces.getScenarioRunStatus(row.workspace_id, row.epoch, row.scenario_run_id) ?? null
    const status = evaluateAgentGrantStatus({
      activeEpoch: workspace?.activeEpoch ?? null,
      catalogHash: row.catalog_hash,
      clientStatus: row.client_status,
      expectedCatalogHash: this.#catalogHash,
      expiresAt: row.expires_at,
      grantEpoch: row.epoch,
      nowIso: this.#now().toISOString(),
      policyVersion: row.policy_version,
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
      revokedAt: row.revoked_at,
      status,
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
