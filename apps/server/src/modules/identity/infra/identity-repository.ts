import {
  agentCapabilityGrantPurposeSchema,
  type AgentCapabilityGrantPurpose,
} from '@clinmesh/contracts/agent'
import { roleCodeSchema } from '@clinmesh/contracts/his'
import {
  hisOperationIdSchema,
  listHisOperations,
  type HisOperationDefinition,
  type HisOperationWorld,
} from '@clinmesh/contracts/his-operations'
import { z } from 'zod'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'
import { isOperationAuthorizedForActor } from '../domain/accounts.ts'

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
  kind: z.enum(['agent', 'human']),
})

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

/**
 * Infrastructure SQLite repository for `identity`-owned tables ONLY.
 * Cross-owner tables (`workspace`, `scenario_run`, `fhir_resource`) are never
 * queried directly here; callers resolve them via kernel repositories.
 */
export class IdentityRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  isActorContextAuthorized(input: {
    readonly context: ActorContext
    readonly workspacePolicyVersion: number
    readonly nowIso: string
    readonly catalogHash: string
    readonly operations: readonly string[]
    readonly currentWorld?: HisOperationWorld
    readonly operationsCatalog?: readonly HisOperationDefinition[]
  }): boolean {
    const { context } = input
    const currentWorld = input.currentWorld ?? 'sandbox'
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
    if (actorRow === undefined) return false

    const catalog = input.operationsCatalog ?? listHisOperations()
    const operationsById = new Map<string, HisOperationDefinition>()
    const operationsByCommand = new Map<string, HisOperationDefinition>()
    for (const operation of catalog) {
      operationsById.set(operation.id, operation)
      if (operation.commandOperation !== undefined) {
        operationsByCommand.set(operation.commandOperation, operation)
      }
    }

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
        const operation = operationsById.get(operationId) ?? operationsByCommand.get(operationId)
        if (operation === undefined) return true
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
      (operationsById.get(operationId) ?? operationsByCommand.get(operationId))?.id ?? operationId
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
      const operation = operationsById.get(grantRow.operation_id)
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
      WHERE workspace_id = ?
      ORDER BY created_at, agent_client_id
    `).all(workspaceId))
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
      WHERE workspace_id = ? AND agent_client_id = ?
    `).run(workspaceId, agentClientId)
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
        WHERE agent_client_id = ? AND workspace_id = ?
      `).get(agentClientId, workspaceId),
    )
    return row?.status
  }

  insertAgentGrant(input: {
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
  }): void {
    this.#database.driver.prepare(`
      INSERT INTO agent_capability_grant (
        workspace_id, epoch, grant_id, token_hash, agent_client_id,
        scenario_run_id, practitioner_role_id, purpose,
        catalog_hash, policy_version, expires_at, created_by_actor_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    )
    const insertOperation = this.#database.driver.prepare(`
      INSERT INTO agent_grant_operation (
        workspace_id, epoch, grant_id, operation_id
      ) VALUES (?, ?, ?, ?)
    `)
    for (const operationId of input.operationIds) {
      insertOperation.run(input.workspaceId, input.epoch, input.grantId, operationId)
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
      WHERE grant.workspace_id = ?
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
      WHERE grant.workspace_id = ? AND grant.grant_id = ?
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
      WHERE grant.token_hash = ?
        AND grant.revoked_at IS NULL
    `).get(tokenHash))
  }

  hasAgentGrantOperation(
    workspaceId: string,
    epoch: string,
    grantId: string,
    operationId: string,
  ): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM agent_grant_operation
      WHERE workspace_id = ? AND epoch = ? AND grant_id = ? AND operation_id = ?
    `).get(workspaceId, epoch, grantId, operationId) !== undefined
  }

  listAgentGrantOperationIds(workspaceId: string, epoch: string, grantId: string): string[] {
    return z.array(z.object({ operation_id: hisOperationIdSchema }))
      .min(1)
      .parse(this.#database.driver.prepare(`
        SELECT operation_id FROM agent_grant_operation
        WHERE workspace_id = ? AND epoch = ? AND grant_id = ?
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

  findUserIdByEmail(email: string): string | undefined {
    const row = this.#database.driver.prepare(
      'SELECT id FROM user WHERE email = ?',
    ).get(email) as { id: string } | undefined
    return row?.id
  }

  upsertSeededRoleAndMembership(input: {
    readonly workspaceId: string
    readonly roleId: string
    readonly practitionerId: string
    readonly roleCode: string
    readonly organizationId: string
    readonly locationId: string
    readonly membershipId: string
    readonly userId: string
    readonly actorId: string
    readonly createdAt: string
  }): void {
    this.#database.driver.prepare(`
      INSERT OR IGNORE INTO practitioner_role_binding (
        workspace_id, practitioner_role_id, practitioner_id, role_code,
        organization_id, location_id, active
      ) VALUES (?, ?, ?, ?, ?, ?, 1)
    `).run(
      input.workspaceId,
      input.roleId,
      input.practitionerId,
      input.roleCode,
      input.organizationId,
      input.locationId,
    )
    this.#database.driver.prepare(`
      INSERT OR IGNORE INTO workspace_membership (
        membership_id, workspace_id, user_id, actor_id, status, created_at
      ) VALUES (?, ?, ?, ?, 'active', ?)
    `).run(input.membershipId, input.workspaceId, input.userId, input.actorId, input.createdAt)
    this.#database.driver.prepare(`
      INSERT OR IGNORE INTO membership_practitioner_role (
        membership_id, workspace_id, practitioner_role_id
      ) VALUES (?, ?, ?)
    `).run(input.membershipId, input.workspaceId, input.roleId)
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
}
