import {
  agentCapabilityGrantPurposeSchema,
  type AgentCapabilityGrantPurpose,
  type AgentGrantOperationAccessKind,
} from '@clinmesh/contracts/agent'
import { actorKindSchema, roleCodeSchema } from '@clinmesh/contracts/his'
import {
  hisOperationIdSchema,
  type HisOperationDefinition,
  type HisOperationWorld,
} from '@clinmesh/contracts/his-operations'
import { z } from 'zod'
import { WorkspaceRepository, type ActorContext, type ClinMeshDatabase, type ReadonlySqliteDriver } from '../../../kernel/index.ts'
import {
  STAFF_ACTIVATION_IDENTIFIER_PREFIX,
  getOperationCatalogIndex,
  isOperationAuthorizedForActor,
  resolveIndexedOperation,
  staffActivationIdentifier,
} from '../domain/accounts.ts'
import {
  BETTER_AUTH_CREDENTIAL_PROVIDER_ID,
  BETTER_AUTH_LOCAL_CREDENTIAL_ISSUER,
} from './prehashed-demo-accounts.ts'
import {
  BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
  LIVE_SYSTEM_PRINCIPALS,
  WORKSPACE_SYSTEM_PRINCIPALS,
} from '../domain/system-principals.ts'

const agentClientRowSchema = z.object({
  actor_id: z.string().min(1),
  agent_client_id: z.uuid(),
  created_at: z.iso.datetime({ offset: true }),
  name: z.string().min(1),
  status: z.enum(['active', 'disabled']),
})

export type AgentClientRow = z.infer<typeof agentClientRowSchema>

const agentGrantBaseRowSchema = z.object({
  agent_client_id: z.uuid(),
  catalog_hash: z.string().length(64),
  client_status: z.enum(['active', 'disabled']),
  created_at: z.iso.datetime({ offset: true }),
  epoch: z.string().min(1),
  expires_at: z.iso.datetime({ offset: true }),
  grant_id: z.uuid(),
  policy_version: z.number().int().positive(),
  practitioner_role_id: z.string().min(1),
  purpose: agentCapabilityGrantPurposeSchema,
  revoked_at: z.iso.datetime({ offset: true }).nullable(),
  scenario_run_id: z.string().min(1),
  workspace_id: z.string().min(1),
})

export type AgentGrantBaseRow = z.infer<typeof agentGrantBaseRowSchema>

const activeAgentTokenRowSchema = z.object({
  actor_id: z.string().min(1),
  agent_client_id: z.uuid(),
  catalog_hash: z.string().length(64),
  client_name: z.string().min(1),
  epoch: z.string().min(1),
  expires_at: z.iso.datetime({ offset: true }),
  grant_id: z.uuid(),
  location_id: z.string().min(1),
  organization_id: z.string().min(1),
  policy_version: z.number().int().positive(),
  practitioner_id: z.string().min(1),
  practitioner_role_id: z.string().min(1),
  purpose: agentCapabilityGrantPurposeSchema,
  role_code: roleCodeSchema,
  scenario_run_id: z.string().min(1),
  status: z.literal('active'),
  workspace_id: z.string().min(1),
})

export type ActiveAgentTokenRow = z.infer<typeof activeAgentTokenRowSchema>

const actorKindRowSchema = z.object({
  kind: actorKindSchema,
})

const workspaceActorStatusRowSchema = z.object({
  kind: actorKindSchema,
  status: z.enum(['active', 'disabled', 'suspended']),
})

export type WorkspaceActorStatusRow = z.infer<typeof workspaceActorStatusRowSchema>

const authorizedAgentGrantOperationRowSchema = z.object({
  operation_id: z.string().min(1),
  purpose: agentCapabilityGrantPurposeSchema,
})

const membershipRoleRowSchema = z.object({
  actor_id: z.string().min(1),
  location_id: z.string().min(1),
  membership_id: z.string().min(1),
  organization_id: z.string().min(1),
  practitioner_id: z.string().min(1),
  practitioner_role_id: z.string().min(1),
  role_code: roleCodeSchema,
  workspace_id: z.string().min(1),
})

export type MembershipRoleRow = z.infer<typeof membershipRoleRowSchema>

const sessionMembershipRoleRowSchema = membershipRoleRowSchema.extend({
  is_selected: z.number().int(),
})

export type SessionMembershipRoleRow = z.infer<typeof sessionMembershipRoleRowSchema>

const selectedRoleRowSchema = z.object({
  membership_id: z.string().min(1),
  practitioner_role_id: z.string().min(1),
})

export type SelectedRoleRow = z.infer<typeof selectedRoleRowSchema>

const staffLookupRowSchema = z.object({
  actor_id: z.string().min(1),
  actor_status: z.enum(['active', 'disabled', 'suspended']),
  email: z.string().min(1),
  is_delegated_admin_grant: z.number().int(),
  location_id: z.string().min(1),
  organization_id: z.string().min(1),
  practitioner_id: z.string().min(1),
  practitioner_role_id: z.string().min(1),
  role_active: z.number().int(),
  role_code: roleCodeSchema,
  user_name: z.string().min(1),
})

export type StaffLookupRow = z.infer<typeof staffLookupRowSchema>

const userIdRowSchema = z.object({
  id: z.string().min(1),
})

const countRowSchema = z.object({
  count: z.number().int().nonnegative(),
})

const staffActivationPayloadSchema = z.object({
  kind: z.literal('staff-activation'),
  userId: z.string().min(1),
  workspaceId: z.string().min(1),
  actorId: z.string().min(1),
  membershipId: z.string().min(1),
  practitionerId: z.string().min(1),
}).strict()

export type StaffActivationPayload = z.infer<typeof staffActivationPayloadSchema>

const verificationRowSchema = z.object({
  id: z.string().min(1),
  value: z.string().min(1),
  expires_at: z.number().int(),
})

const staffUserEmailRowSchema = z.object({
  id: z.string().min(1),
  email: z.string().min(1),
  name: z.string().min(1),
})

const workspaceStaffRoleListRowSchema = z.object({
  user_id: z.string().min(1),
  actor_id: z.string().min(1),
  email: z.string().min(1),
  user_name: z.string().min(1),
  membership_status: z.enum(['active', 'suspended']),
  membership_created_at: z.string().min(1),
  has_password: z.number().int(),
  practitioner_id: z.string().min(1),
  practitioner_role_id: z.string().min(1),
  role_code: roleCodeSchema,
  organization_id: z.string().min(1),
  location_id: z.string().min(1),
  is_delegated_admin_grant: z.number().int(),
})

export type WorkspaceStaffRoleListRow = z.infer<typeof workspaceStaffRoleListRowSchema>

export interface StaffActivationRecord {
  readonly id: string
  readonly expiresAtMs: number
  readonly payload: StaffActivationPayload
}

export type RedeemStaffActivationResult =
  | { readonly status: 'invalid' }
  | { readonly status: 'expired' }
  | {
      readonly status: 'activated'
      readonly userId: string
      readonly workspaceId: string
      readonly email: string
      readonly displayName: string
      readonly roles: ReadonlyArray<{
        readonly practitionerRoleId: string
        readonly roleCode: z.infer<typeof roleCodeSchema>
        readonly departmentId: string
        readonly locationId: string
      }>
    }

const activeUserMembershipRowSchema = z.object({
  email: z.string().min(1),
  membership_id: z.string().min(1),
  user_id: z.string().min(1),
  user_name: z.string().min(1),
})

export type ActiveUserMembershipRow = z.infer<typeof activeUserMembershipRowSchema>

/**
 * Infrastructure SQLite repository for `identity`-owned tables ONLY.
 * Cross-owner tables (`workspace`, `scenario_run`, `fhir_resource`) are never
 * queried directly here; callers resolve them via kernel repositories.
 */
const MISSING_IDENTITY_TABLE_PATTERN = /no such table:/i

/**
 * 复用身份域权威查询逻辑，校验给定工作区是否至少存在一名已激活且已配置口令的人类管理员。
 * 兼容只读预检驱动（库尚未迁移建表时返回 `false`）。
 */
export function hasActiveAdministratorOnDriver(
  driver: ReadonlySqliteDriver,
  workspaceId: string,
): boolean {
  try {
    return driver.prepare(`
      SELECT 1
      FROM workspace_membership AS membership
      JOIN workspace_actor AS actor
        ON actor.workspace_id = membership.workspace_id
       AND actor.actor_id = membership.actor_id
       AND actor.kind = 'human'
       AND actor.status = 'active'
      JOIN user AS u
        ON u.id = membership.user_id
      JOIN account AS acct
        ON acct.user_id = u.id
       AND acct.provider_id = ?
       AND acct.password IS NOT NULL
       AND LENGTH(acct.password) > 0
      JOIN membership_practitioner_role AS granted
        ON granted.workspace_id = membership.workspace_id
       AND granted.membership_id = membership.membership_id
      JOIN practitioner_role_binding AS role
        ON role.workspace_id = granted.workspace_id
       AND role.practitioner_role_id = granted.practitioner_role_id
       AND role.role_code = 'administrator'
       AND role.active = 1
      WHERE membership.workspace_id = ?
        AND membership.status = 'active'
      LIMIT 1
    `).get(BETTER_AUTH_CREDENTIAL_PROVIDER_ID, workspaceId) !== undefined
  } catch (error) {
    if (error instanceof Error && MISSING_IDENTITY_TABLE_PATTERN.test(error.message)) {
      return false
    }
    throw error
  }
}

export function hasHistoricalWorkspaceActor(database: ClinMeshDatabase, workspaceId: string, actorId: string): boolean {
  return new IdentityRepository(database).findWorkspaceActor(workspaceId, actorId) !== undefined
}

export class IdentityRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  findWorkspaceActor(workspaceId: string, actorId: string): WorkspaceActorStatusRow | undefined {
    return workspaceActorStatusRowSchema.optional().parse(this.#database.driver.prepare(`
      SELECT kind, status
      FROM workspace_actor
      WHERE workspace_id = ? AND actor_id = ?
    `).get(workspaceId, actorId))
  }

  ensureWorkspaceSystemActors(input: {
    readonly createdAt: string
    readonly workspaceId: string
  }): void {
    this.#inWriteTransaction(() => {
      const insertActor = this.#database.driver.prepare(`
        INSERT INTO workspace_actor (
          workspace_id, actor_id, kind, status, created_at
        ) VALUES (?, ?, ?, 'active', ?)
        ON CONFLICT (workspace_id, actor_id) DO NOTHING
      `)
      const workspace = new WorkspaceRepository(this.#database).getWorkspaceState(input.workspaceId)
      const principals = workspace?.worldMode === 'sandbox' ? WORKSPACE_SYSTEM_PRINCIPALS : LIVE_SYSTEM_PRINCIPALS
      for (const principal of principals) {
        insertActor.run(input.workspaceId, principal.actorId, 'system', input.createdAt)
      }
      insertActor.run(
        input.workspaceId,
        BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
        'agent',
        input.createdAt,
      )
    })
  }

  ensureDiagnosticSystemActors(input: {
    readonly createdAt: string
    readonly workspaceId: string
  }): void {
    this.ensureWorkspaceSystemActors(input)
  }

  isActorContextAuthorized(input: {
    readonly context: ActorContext
    readonly workspacePolicyVersion: number
    readonly nowIso: string
    readonly catalogHash: string
    readonly operations: readonly string[]
    readonly currentWorld: HisOperationWorld
    readonly operationsCatalog?: readonly HisOperationDefinition[]
  }): boolean {
    const { context, currentWorld } = input
    const actorRow = actorKindRowSchema.optional().parse(this.#database.driver.prepare(`
      SELECT actor.kind FROM workspace_actor AS actor
      JOIN practitioner_role_binding AS role ON role.workspace_id = actor.workspace_id
      WHERE actor.workspace_id = ? AND actor.actor_id = ? AND actor.status = 'active'
        AND role.practitioner_role_id = ? AND role.practitioner_id = ? AND role.role_code = ?
        AND role.organization_id = ? AND role.location_id = ? AND role.active = 1
    `).get(
      context.workspaceId,
      context.actorId,
      context.practitionerRoleId ?? '',
      context.practitionerId ?? '',
      context.roleCode,
      context.organizationId ?? '',
      context.locationId ?? '',
    ))
    if (actorRow === undefined || actorRow.kind === 'system') return false

    const catalogIndex = getOperationCatalogIndex(input.operationsCatalog)

    if (actorRow.kind === 'human') {
      const membershipRow = this.#database.driver.prepare(`
        SELECT 1 FROM workspace_membership AS membership
        JOIN membership_practitioner_role AS granted ON granted.membership_id = membership.membership_id
          AND granted.workspace_id = membership.workspace_id
        WHERE membership.workspace_id = ? AND membership.actor_id = ?
          AND membership.status = 'active' AND granted.practitioner_role_id = ?
      `).get(
        context.workspaceId,
        context.actorId,
        context.practitionerRoleId ?? '',
      )
      if (membershipRow === undefined) return false
      if (input.operations.length === 0) return true
      return input.operations.some((operationId) => {
        const operation = resolveIndexedOperation(catalogIndex, operationId)
        if (operation === undefined) return false
        return isOperationAuthorizedForActor({
          actorKind: 'human',
          currentWorld,
          operation,
          roleCode: context.roleCode,
        })
      })
    }

    if (input.operations.length === 0 || context.agentGrantId === undefined) return false
    const candidateOperationIds = [...new Set(input.operations.map(operationId => (
      resolveIndexedOperation(catalogIndex, operationId)?.id ?? operationId
    )))]
    const grantRows = z.array(authorizedAgentGrantOperationRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT grant.purpose, allowed.operation_id
        FROM agent_client AS client
        JOIN agent_capability_grant AS grant ON grant.workspace_id = client.workspace_id
          AND grant.agent_client_id = client.agent_client_id
        JOIN agent_grant_operation AS allowed ON allowed.workspace_id = grant.workspace_id
          AND allowed.epoch = grant.epoch AND allowed.grant_id = grant.grant_id
        WHERE client.workspace_id = ? AND client.actor_id = ? AND client.status = 'active'
          AND grant.epoch = ? AND grant.scenario_run_id = ? AND grant.grant_id = ?
          AND grant.practitioner_role_id = ?
          AND grant.revoked_at IS NULL AND grant.expires_at > ? AND grant.catalog_hash = ?
          AND grant.policy_version = ?
          AND allowed.access_kind = 'invoke'
          AND allowed.operation_id IN (SELECT value FROM json_each(?))
      `).all(
        context.workspaceId,
        context.actorId,
        context.epoch,
        context.scenarioRunId,
        context.agentGrantId,
        context.practitionerRoleId ?? '',
        input.nowIso,
        input.catalogHash,
        input.workspacePolicyVersion,
        JSON.stringify(candidateOperationIds),
      ),
    )
    return grantRows.some((grantRow) => {
      const operation = catalogIndex.byId.get(grantRow.operation_id)
      if (operation === undefined) return false
      return isOperationAuthorizedForActor({
        actorKind: 'agent',
        currentWorld,
        grantPurpose: grantRow.purpose,
        operation,
        roleCode: context.roleCode,
      })
    })
  }

  isAgentGrantActiveForProposeOperation(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId: string
    readonly actorId: string
    readonly grantId: string
    readonly practitionerRoleId: string
    readonly roleCode: string
    readonly operationId: string
    readonly nowIso: string
    readonly catalogHash: string
    readonly workspacePolicyVersion: number
  }): boolean {
    const row = this.#database.driver.prepare(`
      SELECT 1
      FROM workspace_actor AS actor
      JOIN practitioner_role_binding AS role
        ON role.workspace_id = actor.workspace_id
       AND role.practitioner_role_id = ?
      JOIN agent_client AS client
        ON client.workspace_id = actor.workspace_id
       AND client.actor_id = actor.actor_id
      JOIN agent_capability_grant AS grant
        ON grant.workspace_id = client.workspace_id
       AND grant.agent_client_id = client.agent_client_id
      JOIN agent_grant_operation AS allowed
        ON allowed.workspace_id = grant.workspace_id
       AND allowed.epoch = grant.epoch
       AND allowed.grant_id = grant.grant_id
      WHERE actor.workspace_id = ? AND actor.actor_id = ? AND actor.kind = 'agent' AND actor.status = 'active'
        AND role.active = 1 AND role.role_code = ?
        AND client.status = 'active'
        AND grant.epoch = ? AND grant.scenario_run_id = ? AND grant.grant_id = ?
        AND grant.practitioner_role_id = role.practitioner_role_id
        AND grant.revoked_at IS NULL AND grant.expires_at > ?
        AND grant.catalog_hash = ? AND grant.policy_version = ?
        AND allowed.operation_id = ? AND allowed.access_kind = 'propose'
    `).get(
      input.practitionerRoleId,
      input.workspaceId,
      input.actorId,
      input.roleCode,
      input.epoch,
      input.scenarioRunId,
      input.grantId,
      input.nowIso,
      input.catalogHash,
      input.workspacePolicyVersion,
      input.operationId,
    )
    return row !== undefined
  }

  insertAgentClient(input: {
    readonly agentClientId: string
    readonly workspaceId: string
    readonly actorId: string
    readonly name: string
    readonly createdByActorId: string
    readonly createdAt: string
  }): void {
    this.#database.driver.prepare(`
      INSERT INTO agent_client (
        agent_client_id, workspace_id, actor_id, name, status,
        created_by_actor_id, created_at
      ) VALUES (?, ?, ?, ?, 'active', ?, ?)
    `).run(
      input.agentClientId,
      input.workspaceId,
      input.actorId,
      input.name,
      input.createdByActorId,
      input.createdAt,
    )
  }

  listAgentClients(workspaceId: string): AgentClientRow[] {
    return z.array(agentClientRowSchema).parse(this.#database.driver.prepare(`
      SELECT actor_id, agent_client_id, created_at, name, status
      FROM agent_client
      WHERE workspace_id = ? AND actor_id <> ?
      ORDER BY created_at, agent_client_id
    `).all(workspaceId, BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID))
  }

  getAgentClient(workspaceId: string, agentClientId: string): AgentClientRow | undefined {
    return agentClientRowSchema.optional().parse(this.#database.driver.prepare(`
      SELECT actor_id, agent_client_id, created_at, name, status
      FROM agent_client
      WHERE workspace_id = ? AND agent_client_id = ?
    `).get(workspaceId, agentClientId))
  }

  disableAgentClient(workspaceId: string, agentClientId: string): AgentClientRow | undefined {
    const result = this.#database.driver.prepare(`
      UPDATE agent_client
      SET status = 'disabled'
      WHERE workspace_id = ? AND agent_client_id = ? AND actor_id <> ?
    `).run(workspaceId, agentClientId, BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID)
    if (result.changes !== 1) return undefined
    return agentClientRowSchema.parse(this.#database.driver.prepare(`
      SELECT actor_id, agent_client_id, created_at, name, status
      FROM agent_client
      WHERE workspace_id = ? AND agent_client_id = ?
    `).get(workspaceId, agentClientId))
  }

  getAgentClientStatus(workspaceId: string, agentClientId: string): 'active' | 'disabled' | undefined {
    const row = z.object({ status: z.enum(['active', 'disabled']) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT status FROM agent_client
        WHERE agent_client_id = ? AND workspace_id = ? AND actor_id <> ?
      `).get(agentClientId, workspaceId, BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID),
    )
    return row?.status
  }

  consultationGrant(context: ActorContext, encounterId: string, policy: number, catalog: string, now: string) {
    return z.object({ grant_id: z.uuid() }).optional().parse(this.#database.driver.prepare(`
      SELECT g.grant_id FROM agent_capability_grant g
      JOIN agent_client c USING (workspace_id, agent_client_id)
      JOIN agent_grant_operation o USING (workspace_id, epoch, grant_id)
      WHERE g.workspace_id = ? AND g.epoch = ? AND g.scenario_run_id = ? AND g.consultation_encounter_id = ?
        AND g.created_by_actor_id = ? AND g.practitioner_role_id = ? AND g.revoked_at IS NULL
        AND g.policy_version = ? AND g.catalog_hash = ? AND g.expires_at > ?
        AND c.actor_id = ? AND c.status = 'active' AND g.purpose = 'assist'
        AND o.operation_id = 'encounter.consultation.ask' AND o.access_kind = 'invoke'
    `).get(context.workspaceId, context.epoch, context.scenarioRunId, encounterId,
      context.delegatingActorId ?? context.actorId, context.practitionerRoleId ?? '', policy,
      catalog, now, BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID))?.grant_id
  }

  assistantClientId(workspaceId: string) {
    return z.object({ agent_client_id: z.uuid() }).optional().parse(this.#database.driver.prepare(`
      SELECT agent_client_id FROM agent_client WHERE workspace_id = ? AND actor_id = ?
    `).get(workspaceId, BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID))?.agent_client_id
  }

  insertAgentGrant(input: {
    readonly consultationEncounterId?: string
    readonly workspaceId: string
    readonly epoch: string
    readonly grantId: string
    readonly tokenHash: string
    readonly agentClientId: string
    readonly scenarioRunId: string
    readonly practitionerRoleId: string
    readonly purpose: AgentCapabilityGrantPurpose
    readonly catalogHash: string
    readonly policyVersion: number
    readonly expiresAt: string
    readonly createdByActorId: string
    readonly createdAt: string
    readonly operationIds: readonly string[]
    readonly proposeOperationIds?: readonly string[]
  }): void {
    this.#database.driver.prepare(`
      INSERT INTO agent_capability_grant (
        workspace_id, epoch, grant_id, token_hash, agent_client_id,
        scenario_run_id, practitioner_role_id, purpose,
        catalog_hash, policy_version, expires_at, created_by_actor_id, created_at, consultation_encounter_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.workspaceId,
      input.epoch,
      input.grantId,
      input.tokenHash,
      input.agentClientId,
      input.scenarioRunId,
      input.practitionerRoleId,
      input.purpose,
      input.catalogHash,
      input.policyVersion,
      input.expiresAt,
      input.createdByActorId,
      input.createdAt,
      input.consultationEncounterId ?? null,
    )
    const insertOperation = this.#database.driver.prepare(`
      INSERT INTO agent_grant_operation (
        workspace_id, epoch, grant_id, operation_id, access_kind
      ) VALUES (?, ?, ?, ?, ?)
    `)
    for (const operationId of input.operationIds) {
      insertOperation.run(input.workspaceId, input.epoch, input.grantId, operationId, 'invoke')
    }
    for (const operationId of input.proposeOperationIds ?? []) {
      insertOperation.run(input.workspaceId, input.epoch, input.grantId, operationId, 'propose')
    }
  }

  listAgentGrants(workspaceId: string): AgentGrantBaseRow[] {
    return z.array(agentGrantBaseRowSchema).parse(this.#database.driver.prepare(`
      SELECT grant.agent_client_id, grant.catalog_hash, grant.created_at,
        grant.workspace_id, grant.epoch, grant.expires_at, grant.grant_id,
        grant.policy_version, grant.practitioner_role_id, grant.purpose,
        grant.revoked_at, grant.scenario_run_id,
        client.status AS client_status
      FROM agent_capability_grant AS grant
      JOIN agent_client AS client
        ON client.agent_client_id = grant.agent_client_id
       AND client.workspace_id = grant.workspace_id
      WHERE grant.workspace_id = ? AND grant.consultation_encounter_id IS NULL
      ORDER BY grant.created_at DESC, grant.grant_id
    `).all(workspaceId))
  }

  getAgentGrant(workspaceId: string, grantId: string): AgentGrantBaseRow | undefined {
    return agentGrantBaseRowSchema.optional().parse(this.#database.driver.prepare(`
      SELECT grant.agent_client_id, grant.catalog_hash, grant.created_at,
        grant.workspace_id, grant.epoch, grant.expires_at, grant.grant_id,
        grant.policy_version, grant.practitioner_role_id, grant.purpose,
        grant.revoked_at, grant.scenario_run_id,
        client.status AS client_status
      FROM agent_capability_grant AS grant
      JOIN agent_client AS client
        ON client.agent_client_id = grant.agent_client_id
       AND client.workspace_id = grant.workspace_id
      WHERE grant.workspace_id = ? AND grant.grant_id = ? AND grant.consultation_encounter_id IS NULL
      ORDER BY grant.created_at DESC, grant.epoch DESC
      LIMIT 1
    `).get(workspaceId, grantId))
  }

  findActiveAgentTokenGrant(tokenHash: string): ActiveAgentTokenRow | undefined {
    return activeAgentTokenRowSchema.optional().parse(this.#database.driver.prepare(`
      SELECT client.actor_id, client.agent_client_id, client.name AS client_name, client.status,
        grant.workspace_id, grant.epoch, grant.grant_id, grant.scenario_run_id,
        grant.practitioner_role_id, grant.purpose,
        grant.catalog_hash, grant.policy_version, grant.expires_at,
        role.practitioner_id, role.role_code, role.organization_id, role.location_id
      FROM agent_capability_grant AS grant
      JOIN agent_client AS client
        ON client.agent_client_id = grant.agent_client_id
       AND client.workspace_id = grant.workspace_id
       AND client.status = 'active'
      JOIN practitioner_role_binding AS role
        ON role.workspace_id = grant.workspace_id
       AND role.practitioner_role_id = grant.practitioner_role_id
       AND role.active = 1
      WHERE grant.token_hash = ? AND grant.consultation_encounter_id IS NULL
        AND grant.revoked_at IS NULL
    `).get(tokenHash))
  }

  hasAgentGrantOperation(
    workspaceId: string,
    epoch: string,
    grantId: string,
    operationId: string,
    accessKind: AgentGrantOperationAccessKind = 'invoke',
  ): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM agent_grant_operation
      WHERE workspace_id = ? AND epoch = ? AND grant_id = ? AND operation_id = ? AND access_kind = ?
    `).get(workspaceId, epoch, grantId, operationId, accessKind) !== undefined
  }

  listAgentGrantOperationIds(workspaceId: string, epoch: string, grantId: string): string[] {
    return z.array(z.object({ operation_id: hisOperationIdSchema }))
      .min(1)
      .parse(this.#database.driver.prepare(`
        SELECT operation_id FROM agent_grant_operation
        WHERE workspace_id = ? AND epoch = ? AND grant_id = ? AND access_kind = 'invoke'
        ORDER BY operation_id
      `).all(workspaceId, epoch, grantId))
      .map(row => row.operation_id)
  }

  listAgentGrantProposeOperationIds(workspaceId: string, epoch: string, grantId: string): string[] {
    return z.array(z.object({ operation_id: hisOperationIdSchema }))
      .parse(this.#database.driver.prepare(`
        SELECT operation_id FROM agent_grant_operation
        WHERE workspace_id = ? AND epoch = ? AND grant_id = ? AND access_kind = 'propose'
        ORDER BY operation_id
      `).all(workspaceId, epoch, grantId))
      .map(row => row.operation_id)
  }

  revokeAgentGrant(workspaceId: string, epoch: string, grantId: string, revokedAt: string): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE agent_capability_grant
      SET revoked_at = ?
      WHERE workspace_id = ? AND epoch = ? AND grant_id = ? AND revoked_at IS NULL
    `).run(revokedAt, workspaceId, epoch, grantId)
    return result.changes === 1
  }

  countUsers(): number {
    return countRowSchema.parse(
      this.#database.driver.prepare('SELECT COUNT(*) AS count FROM user').get(),
    ).count
  }

  findUserIdByEmail(email: string): string | undefined {
    const row = userIdRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT id FROM user WHERE LOWER(email) = LOWER(?)',
      ).get(email),
    )
    return row?.id
  }

  updateUserNameIfMatches(userId: string, oldName: string, newName: string, nowMs: number): void {
    this.#database.driver.prepare(
      'UPDATE user SET name = ?, updated_at = ? WHERE id = ? AND name = ?',
    ).run(newName, nowMs, userId, oldName)
  }

  hasActiveAdministrator(workspaceId: string): boolean {
    return hasActiveAdministratorOnDriver(
      { prepare: sql => this.#database.driver.prepare<Array<string | number | null>>(sql) },
      workspaceId,
    )
  }

  createInitialAdministratorAccount(input: {
    readonly accountRowId: string
    readonly actorId: string
    readonly createdAtIso: string
    readonly displayName: string
    readonly email: string
    readonly locationId: string
    readonly membershipId: string
    readonly nowMs: number
    readonly organizationId: string
    readonly passwordHash: string
    readonly practitionerId: string
    readonly practitionerRoleId: string
    readonly userId: string
    readonly workspaceId: string
  }): void {
    this.#inWriteTransaction(() => {
      this.#database.driver.prepare(`
        INSERT INTO user (
          id, name, email, email_verified, image, created_at, updated_at
        ) VALUES (?, ?, ?, 1, NULL, ?, ?)
      `).run(
        input.userId,
        input.displayName,
        input.email.toLowerCase(),
        input.nowMs,
        input.nowMs,
      )
      this.#database.driver.prepare(`
        INSERT INTO account (
          id, issuer, account_id, provider_id, user_id, password, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.accountRowId,
        BETTER_AUTH_LOCAL_CREDENTIAL_ISSUER,
        input.userId,
        BETTER_AUTH_CREDENTIAL_PROVIDER_ID,
        input.userId,
        input.passwordHash,
        input.nowMs,
        input.nowMs,
      )
      this.#database.driver.prepare(`
        INSERT INTO practitioner_role_binding (
          workspace_id, practitioner_role_id, practitioner_id, role_code,
          organization_id, location_id, active
        ) VALUES (?, ?, ?, 'administrator', ?, ?, 1)
      `).run(
        input.workspaceId,
        input.practitionerRoleId,
        input.practitionerId,
        input.organizationId,
        input.locationId,
      )
      this.#database.driver.prepare(`
        INSERT INTO workspace_membership (
          membership_id, workspace_id, user_id, actor_id, status, created_at
        ) VALUES (?, ?, ?, ?, 'active', ?)
      `).run(
        input.membershipId,
        input.workspaceId,
        input.userId,
        input.actorId,
        input.createdAtIso,
      )
      this.#database.driver.prepare(`
        INSERT INTO membership_practitioner_role (
          membership_id, workspace_id, practitioner_role_id
        ) VALUES (?, ?, ?)
      `).run(
        input.membershipId,
        input.workspaceId,
        input.practitionerRoleId,
      )
    })
  }

  createStaffAccountWithActivation(input: {
    readonly accountRowId: string
    readonly activationCodeHash: string
    readonly activationExpiresAtMs: number
    readonly actorId: string
    readonly createdAtIso: string
    readonly displayName: string
    readonly email: string
    readonly membershipId: string
    readonly nowMs: number
    readonly practitionerId: string
    readonly roles: ReadonlyArray<{
      readonly locationId: string
      readonly organizationId: string
      readonly practitionerRoleId: string
      readonly roleCode: z.infer<typeof roleCodeSchema>
    }>
    readonly userId: string
    readonly verificationId: string
    readonly workspaceId: string
  }): void {
    this.#inWriteTransaction(() => {
      this.#database.driver.prepare(`
        INSERT INTO user (
          id, name, email, email_verified, image, created_at, updated_at
        ) VALUES (?, ?, ?, 0, NULL, ?, ?)
      `).run(
        input.userId,
        input.displayName,
        input.email.toLowerCase(),
        input.nowMs,
        input.nowMs,
      )
      this.#database.driver.prepare(`
        INSERT INTO account (
          id, issuer, account_id, provider_id, user_id, password, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
      `).run(
        input.accountRowId,
        BETTER_AUTH_LOCAL_CREDENTIAL_ISSUER,
        input.userId,
        BETTER_AUTH_CREDENTIAL_PROVIDER_ID,
        input.userId,
        input.nowMs,
        input.nowMs,
      )
      this.#database.driver.prepare(`
        INSERT INTO workspace_membership (
          membership_id, workspace_id, user_id, actor_id, status, created_at
        ) VALUES (?, ?, ?, ?, 'active', ?)
      `).run(
        input.membershipId,
        input.workspaceId,
        input.userId,
        input.actorId,
        input.createdAtIso,
      )
      const insertRoleBinding = this.#database.driver.prepare(`
        INSERT INTO practitioner_role_binding (
          workspace_id, practitioner_role_id, practitioner_id, role_code,
          organization_id, location_id, active
        ) VALUES (?, ?, ?, ?, ?, ?, 1)
      `)
      const insertMembershipRole = this.#database.driver.prepare(`
        INSERT INTO membership_practitioner_role (
          membership_id, workspace_id, practitioner_role_id
        ) VALUES (?, ?, ?)
      `)
      for (const role of input.roles) {
        insertRoleBinding.run(
          input.workspaceId,
          role.practitionerRoleId,
          input.practitionerId,
          role.roleCode,
          role.organizationId,
          role.locationId,
        )
        insertMembershipRole.run(
          input.membershipId,
          input.workspaceId,
          role.practitionerRoleId,
        )
      }
      const payload: StaffActivationPayload = {
        kind: 'staff-activation',
        userId: input.userId,
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        membershipId: input.membershipId,
        practitionerId: input.practitionerId,
      }
      this.#database.driver.prepare(`
        INSERT INTO verification (
          id, identifier, value, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        input.verificationId,
        staffActivationIdentifier(input.activationCodeHash),
        JSON.stringify(payload),
        input.activationExpiresAtMs,
        input.nowMs,
        input.nowMs,
      )
    })
  }

  findStaffActivationRecord(codeHash: string): StaffActivationRecord | undefined {
    const row = verificationRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT id, value, expires_at
        FROM verification
        WHERE identifier = ?
        LIMIT 1
      `).get(staffActivationIdentifier(codeHash)),
    )
    if (row === undefined) return undefined
    let decoded: unknown
    try {
      decoded = JSON.parse(row.value)
    } catch {
      return undefined
    }
    const parsed = staffActivationPayloadSchema.safeParse(decoded)
    if (!parsed.success) return undefined
    return {
      id: row.id,
      expiresAtMs: row.expires_at,
      payload: parsed.data,
    }
  }

  redeemStaffActivationAtomically(input: {
    readonly codeHash: string
    readonly nowMs: number
    readonly passwordHash: string
  }): RedeemStaffActivationResult {
    return this.#inWriteTransaction(() => {
      const identifier = staffActivationIdentifier(input.codeHash)
      const deletedRow = verificationRowSchema.optional().parse(
        this.#database.driver.prepare(`
          DELETE FROM verification
          WHERE identifier = ? AND expires_at > ?
          RETURNING id, value, expires_at
        `).get(identifier, input.nowMs),
      )
      if (deletedRow === undefined) {
        const expiredRow = verificationRowSchema.optional().parse(
          this.#database.driver.prepare(`
            SELECT id, value, expires_at
            FROM verification
            WHERE identifier = ?
            LIMIT 1
          `).get(identifier),
        )
        if (expiredRow !== undefined) {
          return { status: 'expired' }
        }
        return { status: 'invalid' }
      }
      let decodedPayload: unknown
      try {
        decodedPayload = JSON.parse(deletedRow.value)
      } catch {
        return { status: 'invalid' }
      }
      const parsedPayload = staffActivationPayloadSchema.safeParse(decodedPayload)
      if (!parsedPayload.success) {
        return { status: 'invalid' }
      }
      const payload = parsedPayload.data
      const accountUpdate = this.#database.driver.prepare(`
        UPDATE account
        SET password = ?, updated_at = ?
        WHERE user_id = ? AND provider_id = ?
      `).run(
        input.passwordHash,
        input.nowMs,
        payload.userId,
        BETTER_AUTH_CREDENTIAL_PROVIDER_ID,
      )
      if (accountUpdate.changes !== 1) {
        throw new Error(`Credential account missing for user ${payload.userId}`)
      }
      this.#database.driver.prepare(`
        UPDATE user
        SET email_verified = 1, updated_at = ?
        WHERE id = ?
      `).run(input.nowMs, payload.userId)
      const userRow = staffUserEmailRowSchema.parse(
        this.#database.driver.prepare(`
          SELECT id, email, name
          FROM user
          WHERE id = ?
        `).get(payload.userId),
      )
      const roles = this.listMembershipRolesForUser(payload.userId)
        .filter(role => role.workspace_id === payload.workspaceId)
        .map(role => ({
          practitionerRoleId: role.practitioner_role_id,
          roleCode: role.role_code,
          departmentId: role.organization_id,
          locationId: role.location_id,
        }))
      return {
        status: 'activated',
        userId: userRow.id,
        workspaceId: payload.workspaceId,
        email: userRow.email,
        displayName: userRow.name,
        roles,
      }
    })
  }

  listWorkspaceStaffAccountRows(
    workspaceId: string,
    nowMs: number,
  ): {
    readonly rows: readonly WorkspaceStaffRoleListRow[]
    readonly pendingActivationByUserId: ReadonlyMap<string, string>
  } {
    const rows = z.array(workspaceStaffRoleListRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT
          membership.user_id,
          membership.actor_id,
          u.email,
          u.name AS user_name,
          membership.status AS membership_status,
          membership.created_at AS membership_created_at,
          CASE WHEN acct.password IS NOT NULL AND LENGTH(acct.password) > 0 THEN 1 ELSE 0 END AS has_password,
          role.practitioner_id,
          role.practitioner_role_id,
          role.role_code,
          role.organization_id,
          role.location_id,
          EXISTS (
            SELECT 1
            FROM membership_practitioner_role AS admin_granted
            JOIN practitioner_role_binding AS admin_role
              ON admin_role.workspace_id = admin_granted.workspace_id
             AND admin_role.practitioner_role_id = admin_granted.practitioner_role_id
            WHERE admin_granted.workspace_id = membership.workspace_id
              AND admin_granted.membership_id = membership.membership_id
              AND admin_role.role_code = 'administrator'
              AND admin_role.practitioner_id != role.practitioner_id
          ) AS is_delegated_admin_grant
        FROM workspace_membership AS membership
        JOIN workspace_actor AS actor
          ON actor.workspace_id = membership.workspace_id
         AND actor.actor_id = membership.actor_id
         AND actor.kind = 'human'
        JOIN user AS u
          ON u.id = membership.user_id
        LEFT JOIN account AS acct
          ON acct.user_id = u.id
         AND acct.provider_id = ?
        JOIN membership_practitioner_role AS granted
          ON granted.workspace_id = membership.workspace_id
         AND granted.membership_id = membership.membership_id
        JOIN practitioner_role_binding AS role
          ON role.workspace_id = granted.workspace_id
         AND role.practitioner_role_id = granted.practitioner_role_id
         AND role.active = 1
        WHERE membership.workspace_id = ?
        ORDER BY membership.created_at ASC, u.email ASC, role.practitioner_role_id ASC
      `).all(BETTER_AUTH_CREDENTIAL_PROVIDER_ID, workspaceId),
    )

    const pendingRows = z.array(verificationRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT id, value, expires_at
        FROM verification
        WHERE identifier LIKE ? AND expires_at > ?
      `).all(`${STAFF_ACTIVATION_IDENTIFIER_PREFIX}%`, nowMs),
    )
    const pendingActivationByUserId = new Map<string, string>()
    for (const pending of pendingRows) {
      try {
        const parsed = staffActivationPayloadSchema.safeParse(JSON.parse(pending.value))
        if (!parsed.success || parsed.data.workspaceId !== workspaceId) continue
        const expiresAtIso = new Date(pending.expires_at).toISOString()
        const existing = pendingActivationByUserId.get(parsed.data.userId)
        if (existing === undefined || expiresAtIso > existing) {
          pendingActivationByUserId.set(parsed.data.userId, expiresAtIso)
        }
      } catch {
        // 忽略非 JSON 或非职工激活格式的历史记录。
      }
    }

    return { rows, pendingActivationByUserId }
  }

  #inWriteTransaction<T>(work: (abort: () => void) => T): T {
    const ownsTransaction = !this.#database.driver.inTransaction
    if (ownsTransaction) this.#database.driver.exec('BEGIN IMMEDIATE')
    let aborted = false
    try {
      const result = work(() => { aborted = true })
      if (ownsTransaction && this.#database.driver.inTransaction) {
        this.#database.driver.exec(aborted ? 'ROLLBACK' : 'COMMIT')
      }
      return result
    } catch (error) {
      if (ownsTransaction && this.#database.driver.inTransaction) {
        this.#database.driver.exec('ROLLBACK')
      }
      throw error
    }
  }

  seedPrehashedSyntheticAccounts(input: {
    readonly accounts: ReadonlyArray<{
      readonly accountRowId: string
      readonly email: string
      readonly name: string
      readonly passwordHash: string
      readonly userId: string
    }>
    readonly issuer: string
    readonly nowMs: number
    readonly providerId: string
  }): boolean {
    return this.#inWriteTransaction((abort) => {
      if (this.countUsers() > 0) {
        abort()
        return false
      }
      const insertUser = this.#database.driver.prepare(`
        INSERT INTO user (
          id, name, email, email_verified, image, created_at, updated_at
        ) VALUES (?, ?, ?, 0, NULL, ?, ?)
      `)
      const insertAccount = this.#database.driver.prepare(`
        INSERT INTO account (
          id, issuer, account_id, provider_id, user_id, password, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const account of input.accounts) {
        insertUser.run(
          account.userId,
          account.name,
          account.email,
          input.nowMs,
          input.nowMs,
        )
        insertAccount.run(
          account.accountRowId,
          input.issuer,
          account.userId,
          input.providerId,
          account.userId,
          account.passwordHash,
          input.nowMs,
          input.nowMs,
        )
      }
      return true
    })
  }

  listSupportedRoleCodes(): ReadonlySet<string> | undefined {
    const row = this.#database.driver.prepare(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'practitioner_role_binding'",
    ).get() as { readonly sql?: string | null } | undefined
    const ddl = row?.sql
    if (typeof ddl !== 'string') return undefined
    const match = /\brole_code\s+IN\s*\(([^)]+)\)/i.exec(ddl)
    if (!match?.[1]) return undefined
    const codes = new Set<string>()
    for (const literal of match[1].matchAll(/'([^']+)'/g)) {
      if (literal[1]) codes.add(literal[1])
    }
    return codes.size > 0 ? codes : undefined
  }

  upsertSeededRolesAndMemberships(input: {
    readonly accounts: ReadonlyArray<{
      readonly actorId: string
      readonly createdAt: string
      readonly locationId: string
      readonly membershipId: string
      readonly organizationId: string
      readonly practitionerId: string
      readonly roleCode: string
      readonly roleId: string
      readonly userId: string
    }>
    readonly workspaceId: string
  }): void {
    this.#inWriteTransaction(() => {
      const insertRoleBinding = this.#database.driver.prepare(`
        INSERT INTO practitioner_role_binding (
          workspace_id, practitioner_role_id, practitioner_id, role_code,
          organization_id, location_id, active
        ) VALUES (?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT (workspace_id, practitioner_role_id) DO NOTHING
      `)
      const insertMembership = this.#database.driver.prepare(`
        INSERT OR IGNORE INTO workspace_membership (
          membership_id, workspace_id, user_id, actor_id, status, created_at
        ) VALUES (?, ?, ?, ?, 'active', ?)
      `)
      const insertMembershipRole = this.#database.driver.prepare(`
        INSERT OR IGNORE INTO membership_practitioner_role (
          membership_id, workspace_id, practitioner_role_id
        ) VALUES (?, ?, ?)
      `)
      for (const account of input.accounts) {
        insertRoleBinding.run(
          input.workspaceId,
          account.roleId,
          account.practitionerId,
          account.roleCode,
          account.organizationId,
          account.locationId,
        )
        insertMembership.run(
          account.membershipId,
          input.workspaceId,
          account.userId,
          account.actorId,
          account.createdAt,
        )
        insertMembershipRole.run(
          account.membershipId,
          input.workspaceId,
          account.roleId,
        )
      }
      this.grantAdministratorAllWorkspaceRoles(input.workspaceId)
    })
  }

  grantAdministratorAllWorkspaceRoles(workspaceId: string): void {
    this.#database.driver.prepare(`
      INSERT OR IGNORE INTO membership_practitioner_role (
        membership_id, workspace_id, practitioner_role_id
      )
      SELECT 'membership-administrator', workspace_id, practitioner_role_id
      FROM practitioner_role_binding
      WHERE workspace_id = ? AND active = 1
    `).run(workspaceId)
  }

  listMembershipRolesForUser(
    userId: string,
    practitionerRoleId?: string,
  ): MembershipRoleRow[] {
    if (practitionerRoleId !== undefined) {
      return z.array(membershipRoleRowSchema).parse(this.#database.driver.prepare(`
        SELECT
          membership.actor_id,
          membership.membership_id,
          membership.workspace_id,
          role.practitioner_role_id,
          role.practitioner_id,
          role.role_code,
          role.organization_id,
          role.location_id
        FROM workspace_membership AS membership
        JOIN membership_practitioner_role AS granted
          ON granted.membership_id = membership.membership_id
         AND granted.workspace_id = membership.workspace_id
        JOIN practitioner_role_binding AS role
          ON role.workspace_id = granted.workspace_id
         AND role.practitioner_role_id = granted.practitioner_role_id
        WHERE membership.user_id = ?
          AND membership.status = 'active'
          AND granted.practitioner_role_id = ?
          AND role.active = 1
        ORDER BY membership.workspace_id, role.practitioner_role_id
      `).all(userId, practitionerRoleId))
    }
    return z.array(membershipRoleRowSchema).parse(this.#database.driver.prepare(`
      SELECT
        membership.actor_id,
        membership.membership_id,
        membership.workspace_id,
        role.practitioner_role_id,
        role.practitioner_id,
        role.role_code,
        role.organization_id,
        role.location_id
      FROM workspace_membership AS membership
      JOIN membership_practitioner_role AS granted
        ON granted.membership_id = membership.membership_id
       AND granted.workspace_id = membership.workspace_id
      JOIN practitioner_role_binding AS role
        ON role.workspace_id = granted.workspace_id
       AND role.practitioner_role_id = granted.practitioner_role_id
      WHERE membership.user_id = ?
        AND membership.status = 'active'
        AND role.active = 1
      ORDER BY membership.workspace_id, role.practitioner_role_id
    `).all(userId))
  }

  listMembershipRolesForSession(
    userId: string,
    sessionId: string,
  ): SessionMembershipRoleRow[] {
    return z.array(sessionMembershipRoleRowSchema).parse(this.#database.driver.prepare(`
      SELECT
        membership.actor_id,
        membership.membership_id,
        membership.workspace_id,
        role.practitioner_role_id,
        role.practitioner_id,
        role.role_code,
        role.organization_id,
        role.location_id,
        CASE WHEN ctx.session_id IS NOT NULL THEN 1 ELSE 0 END AS is_selected
      FROM workspace_membership AS membership
      JOIN membership_practitioner_role AS granted
        ON granted.membership_id = membership.membership_id
       AND granted.workspace_id = membership.workspace_id
      JOIN practitioner_role_binding AS role
        ON role.workspace_id = granted.workspace_id
       AND role.practitioner_role_id = granted.practitioner_role_id
      LEFT JOIN auth_session_context AS ctx
        ON ctx.session_id = ?
       AND ctx.membership_id = membership.membership_id
       AND ctx.practitioner_role_id = role.practitioner_role_id
      WHERE membership.user_id = ?
        AND membership.status = 'active'
        AND role.active = 1
      ORDER BY is_selected DESC, membership.workspace_id, role.practitioner_role_id
    `).all(sessionId, userId))
  }

  upsertAuthSessionContext(
    sessionId: string,
    membershipId: string,
    practitionerRoleId: string,
    updatedAt: string,
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO auth_session_context (
        session_id, membership_id, practitioner_role_id, updated_at
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT (session_id) DO UPDATE SET
        membership_id = excluded.membership_id,
        practitioner_role_id = excluded.practitioner_role_id,
        updated_at = excluded.updated_at
    `).run(sessionId, membershipId, practitionerRoleId, updatedAt)
  }

  getSelectedSessionRole(sessionId: string): SelectedRoleRow | undefined {
    return selectedRoleRowSchema.optional().parse(this.#database.driver.prepare(`
      SELECT membership_id, practitioner_role_id
      FROM auth_session_context
      WHERE session_id = ?
    `).get(sessionId))
  }

  listStaffLookupRows(input: {
    readonly workspaceId: string
    readonly actorId?: string | undefined
    readonly practitionerId?: string | undefined
    readonly email?: string | undefined
    readonly externalStaffId?: string | undefined
  }): StaffLookupRow[] {
    const clauses = ['membership.workspace_id = ?']
    const params: string[] = [input.workspaceId]

    if (input.actorId !== undefined) {
      clauses.push('membership.actor_id = ?')
      params.push(input.actorId)
    }
    if (input.practitionerId !== undefined) {
      clauses.push('role.practitioner_id = ?')
      params.push(input.practitionerId)
    }
    if (input.email !== undefined) {
      clauses.push('LOWER(u.email) = LOWER(?)')
      params.push(input.email)
    }
    if (input.externalStaffId !== undefined) {
      clauses.push('(role.practitioner_id = ? OR membership.actor_id = ? OR LOWER(u.email) = LOWER(?))')
      params.push(input.externalStaffId, input.externalStaffId, input.externalStaffId)
    }

    return z.array(staffLookupRowSchema).parse(this.#database.driver.prepare(`
      SELECT
        membership.actor_id,
        actor.status AS actor_status,
        u.email,
        u.name AS user_name,
        role.practitioner_id,
        role.practitioner_role_id,
        role.role_code,
        role.organization_id,
        role.location_id,
        role.active AS role_active,
        EXISTS (
          SELECT 1
          FROM membership_practitioner_role AS admin_granted
          JOIN practitioner_role_binding AS admin_role
            ON admin_role.workspace_id = admin_granted.workspace_id
           AND admin_role.practitioner_role_id = admin_granted.practitioner_role_id
          WHERE admin_granted.workspace_id = membership.workspace_id
            AND admin_granted.membership_id = membership.membership_id
            AND admin_role.role_code = 'administrator'
            AND admin_role.practitioner_id != role.practitioner_id
        ) AS is_delegated_admin_grant
      FROM workspace_membership AS membership
      JOIN workspace_actor AS actor
        ON actor.workspace_id = membership.workspace_id
       AND actor.actor_id = membership.actor_id
      JOIN user AS u
        ON u.id = membership.user_id
      JOIN membership_practitioner_role AS granted
        ON granted.workspace_id = membership.workspace_id
       AND granted.membership_id = membership.membership_id
      JOIN practitioner_role_binding AS role
        ON role.workspace_id = granted.workspace_id
       AND role.practitioner_role_id = granted.practitioner_role_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY is_delegated_admin_grant ASC, role.active DESC, role.practitioner_role_id ASC
    `).all(...params))
  }

  findActiveUserMembershipByActorId(
    workspaceId: string,
    actorId: string,
  ): ActiveUserMembershipRow | undefined {
    return activeUserMembershipRowSchema.optional().parse(this.#database.driver.prepare(`
      SELECT
        membership.membership_id,
        membership.user_id,
        u.email,
        u.name AS user_name
      FROM workspace_membership AS membership
      JOIN workspace_actor AS actor
        ON actor.workspace_id = membership.workspace_id
       AND actor.actor_id = membership.actor_id
      JOIN user AS u
        ON u.id = membership.user_id
      WHERE membership.workspace_id = ?
        AND membership.actor_id = ?
        AND membership.status = 'active'
        AND actor.kind = 'human'
        AND actor.status = 'active'
    `).get(workspaceId, actorId))
  }

  hasStoredAssistantBinding(input: {
    workspaceId: string; actorId: string; practitionerRoleId: string; practitionerId: string;
    roleCode: string; organizationId: string; locationId: string
  }): boolean {
    const row = this.#database.driver.prepare(`
      SELECT 1 AS found FROM workspace_membership AS membership
      JOIN workspace_actor AS actor ON actor.workspace_id = membership.workspace_id AND actor.actor_id = membership.actor_id
      JOIN membership_practitioner_role AS granted ON granted.workspace_id = membership.workspace_id AND granted.membership_id = membership.membership_id
      JOIN practitioner_role_binding AS role ON role.workspace_id = granted.workspace_id AND role.practitioner_role_id = granted.practitioner_role_id
      WHERE membership.workspace_id = ? AND membership.actor_id = ? AND actor.kind = 'human'
        AND role.practitioner_role_id = ? AND role.practitioner_id = ? AND role.role_code = ?
        AND role.organization_id = ? AND role.location_id = ?
    `).get(input.workspaceId, input.actorId, input.practitionerRoleId, input.practitionerId, input.roleCode, input.organizationId, input.locationId)
    return z.object({ found: z.literal(1) }).optional().parse(row) !== undefined
  }

  activeDoctorForRole(workspaceId: string, roleId: string) {
    const actors = z.array(z.object({ actor_id: z.string() })).parse(this.#database.driver.prepare(`
      SELECT DISTINCT m.actor_id FROM workspace_membership m
      JOIN membership_practitioner_role g ON g.membership_id=m.membership_id AND g.workspace_id=m.workspace_id
      JOIN workspace_actor a ON a.workspace_id=m.workspace_id AND a.actor_id=m.actor_id
      WHERE m.workspace_id=? AND g.practitioner_role_id=? AND m.status='active'
        AND a.status='active' AND a.kind='human' LIMIT 2
    `).all(workspaceId, roleId))
    if (actors.length !== 1) return
    return this.listActiveMembershipRolesForActor(workspaceId, actors[0]!.actor_id)
      .find(role => role.practitioner_role_id === roleId && role.role_code === 'outpatient-doctor')
  }

  listActiveMembershipRolesForActor(
    workspaceId: string,
    actorId: string,
  ): MembershipRoleRow[] {
    return z.array(membershipRoleRowSchema).parse(this.#database.driver.prepare(`
      SELECT
        membership.actor_id,
        membership.membership_id,
        membership.workspace_id,
        role.practitioner_role_id,
        role.practitioner_id,
        role.role_code,
        role.organization_id,
        role.location_id
      FROM workspace_membership AS membership
      JOIN workspace_actor AS actor
        ON actor.workspace_id = membership.workspace_id
       AND actor.actor_id = membership.actor_id
      JOIN membership_practitioner_role AS granted
        ON granted.membership_id = membership.membership_id
       AND granted.workspace_id = membership.workspace_id
      JOIN practitioner_role_binding AS role
        ON role.workspace_id = granted.workspace_id
       AND role.practitioner_role_id = granted.practitioner_role_id
      WHERE membership.workspace_id = ?
        AND membership.actor_id = ?
        AND membership.status = 'active'
        AND actor.kind = 'human'
        AND actor.status = 'active'
        AND role.active = 1
      ORDER BY role.practitioner_role_id ASC
    `).all(workspaceId, actorId))
  }

  /**
   * 实时校验内置临床助手的委托会话是否有效：
   * - 固定智能体主体 `actor-clinician-assistant` 处于 `active`；
   * - 医生 Better Auth 会话仍存在且未过期（不查询 `auth_session_context`，医生在其他页面切岗不影响锁定会话）；
   * - 委托医生账号及成员关系处于 `active`；
   * - 锁定执业岗位仍归属该成员且处于 `active = 1`。
   */
  resolveActiveBuiltinDelegatedRole(input: {
    readonly workspaceId: string
    readonly actorId: string
    readonly delegatingActorId: string
    readonly delegatedSessionId: string
    readonly practitionerRoleId: string
    readonly nowMs: number
  }): MembershipRoleRow | undefined {
    if (input.actorId !== BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID) {
      return undefined
    }
    return membershipRoleRowSchema.optional().parse(this.#database.driver.prepare(`
      SELECT
        membership.actor_id,
        membership.membership_id,
        membership.workspace_id,
        role.practitioner_role_id,
        role.practitioner_id,
        role.role_code,
        role.organization_id,
        role.location_id
      FROM workspace_actor AS assistant_actor
      JOIN session AS auth_session
        ON auth_session.id = ?
       AND auth_session.expires_at > ?
      JOIN workspace_membership AS membership
        ON membership.workspace_id = assistant_actor.workspace_id
       AND membership.user_id = auth_session.user_id
       AND membership.actor_id = ?
       AND membership.status = 'active'
      JOIN workspace_actor AS human_actor
        ON human_actor.workspace_id = membership.workspace_id
       AND human_actor.actor_id = membership.actor_id
       AND human_actor.kind = 'human'
       AND human_actor.status = 'active'
      JOIN membership_practitioner_role AS granted
        ON granted.workspace_id = membership.workspace_id
       AND granted.membership_id = membership.membership_id
       AND granted.practitioner_role_id = ?
      JOIN practitioner_role_binding AS role
        ON role.workspace_id = granted.workspace_id
       AND role.practitioner_role_id = granted.practitioner_role_id
       AND role.active = 1
      WHERE assistant_actor.workspace_id = ?
        AND assistant_actor.actor_id = ?
        AND assistant_actor.kind = 'agent'
        AND assistant_actor.status = 'active'
    `).get(
      input.delegatedSessionId,
      input.nowMs,
      input.delegatingActorId,
      input.practitionerRoleId,
      input.workspaceId,
      input.actorId,
    ))
  }

  consumeLaunchTicketJti(input: {
    readonly issuer: string
    readonly jti: string
    readonly expiresAtIso: string
    readonly consumedAtIso: string
    readonly purgeBeforeIso?: string | undefined
  }): boolean {
    return this.#inWriteTransaction(() => {
      if (input.purgeBeforeIso !== undefined) {
        this.#database.driver.prepare(`
          DELETE FROM launch_ticket_jti
          WHERE expires_at < ?
        `).run(input.purgeBeforeIso)
      }
      const result = this.#database.driver.prepare(`
        INSERT INTO launch_ticket_jti (
          issuer, jti, expires_at, consumed_at
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT (issuer, jti) DO NOTHING
      `).run(input.issuer, input.jti, input.expiresAtIso, input.consumedAtIso)
      return result.changes === 1
    })
  }

  purgeExpiredLaunchTicketJtis(cutoffIso: string): number {
    const result = this.#database.driver.prepare(`
      DELETE FROM launch_ticket_jti
      WHERE expires_at < ?
    `).run(cutoffIso)
    return result.changes
  }

  findActorDisplayName(actorId: string): string | undefined {
    const row = z.object({ name: z.string().trim().min(1) }).optional().parse(
      this.#database.driver.prepare('SELECT name FROM user WHERE id = ?').get(actorId),
    )
    return row?.name
  }
}
