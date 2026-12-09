import { randomUUID } from 'node:crypto'
import { PRACTITIONER_ROLE_HEADER, sessionContextSchema } from '@clinmesh/contracts/his'
import {
  createStaffAccountResponseSchema,
  staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import type { ClinMeshDatabase } from '../../src/infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../../src/infrastructure/sqlite/fhir-repository.ts'
import type { createClinMeshRuntime } from '../../src/runtime.ts'

export interface FollowupNurseRoleFixtureOptions {
  readonly active?: boolean | undefined
  readonly actorId?: string | undefined
  readonly createdAt?: string | undefined
  readonly displayName?: string | undefined
  readonly email?: string | undefined
  readonly epoch?: string | undefined
  readonly fhir?: FhirRepository | undefined
  readonly locationId?: string | undefined
  readonly locationName?: string | undefined
  readonly membershipId?: string | undefined
  readonly organizationId?: string | undefined
  readonly practitionerId?: string | undefined
  readonly practitionerRoleId?: string | undefined
  readonly suffix?: string | undefined
  readonly userId?: string | undefined
  readonly workspaceId?: string | undefined
}

export interface FollowupNurseRoleFixture {
  readonly active: boolean
  readonly actorId: string
  readonly displayName: string
  readonly email: string
  readonly epoch: string
  readonly locationId: string
  readonly locationName: string
  readonly membershipId: string
  readonly organizationId: string
  readonly practitionerId: string
  readonly practitionerRoleId: string
  readonly roleCode: 'followup-nurse'
  readonly userId: string
  readonly workspaceId: string
}

/**
 * 在已有工作区与业务库的测试环境中直接构造随访护士执业岗位绑定、成员主体与可选 FHIR 资源，
 * 供照护团队写入点、访问裁决与随访分配相关测试复用，且不改动合成演示账号种子。
 */
export function seedFollowupNurseRoleFixture(
  database: ClinMeshDatabase,
  options: FollowupNurseRoleFixtureOptions = {},
): FollowupNurseRoleFixture {
  const workspaceId = options.workspaceId ?? 'workspace-demo'
  const epoch = options.epoch ?? 'epoch-1'
  const suffixToken = options.suffix !== undefined && options.suffix.trim().length > 0
    ? `-${options.suffix.trim()}`
    : ''
  const userId = options.userId ?? `user-followup-nurse${suffixToken}`
  const actorId = options.actorId ?? `actor-followup-nurse${suffixToken}`
  const membershipId = options.membershipId ?? `membership-followup-nurse${suffixToken}`
  const practitionerId = options.practitionerId ?? `practitioner-followup-nurse${suffixToken}`
  const practitionerRoleId = options.practitionerRoleId ?? `practitioner-role-followup-nurse${suffixToken}`
  const organizationId = options.organizationId ?? 'organization-clinmesh'
  const locationId = options.locationId ?? `location-followup-nurse${suffixToken}`
  const locationName = options.locationName ?? `随访中心工作区${suffixToken}`
  const displayName = options.displayName ?? `随访护士测试员${suffixToken}`
  const email = (options.email ?? `followup-nurse${suffixToken}@test.clinmesh.local`).toLowerCase()
  const active = options.active ?? true
  const createdAt = options.createdAt ?? '2026-12-08T08:00:00.000Z'
  const nowMs = Date.parse(createdAt)

  const writeRecords = () => {
    database.driver.prepare(`
      INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at)
      VALUES (?, ?, ?, 1, NULL, ?, ?)
    `).run(userId, displayName, email, nowMs, nowMs)

    database.driver.prepare(`
      INSERT INTO workspace_membership (
        membership_id, workspace_id, user_id, actor_id, status, created_at
      ) VALUES (?, ?, ?, ?, 'active', ?)
    `).run(membershipId, workspaceId, userId, actorId, createdAt)

    database.driver.prepare(`
      INSERT INTO practitioner_role_binding (
        workspace_id, practitioner_role_id, practitioner_id, role_code,
        organization_id, location_id, active
      ) VALUES (?, ?, ?, 'followup-nurse', ?, ?, ?)
    `).run(
      workspaceId,
      practitionerRoleId,
      practitionerId,
      organizationId,
      locationId,
      active ? 1 : 0,
    )

    database.driver.prepare(`
      INSERT INTO membership_practitioner_role (
        membership_id, workspace_id, practitioner_role_id
      ) VALUES (?, ?, ?)
    `).run(membershipId, workspaceId, practitionerRoleId)

    if (options.fhir !== undefined) {
      const repoCtx = { epoch, workspaceId }
      if (!options.fhir.exists(repoCtx, 'Location', locationId)) {
        options.fhir.create(repoCtx, {
          resourceType: 'Location',
          id: locationId,
          status: 'active',
          name: locationName,
          managingOrganization: { reference: `Organization/${organizationId}` },
        })
      }
      if (!options.fhir.exists(repoCtx, 'Practitioner', practitionerId)) {
        options.fhir.create(repoCtx, {
          resourceType: 'Practitioner',
          id: practitionerId,
          active,
          name: [{ text: displayName }],
        })
      }
      if (!options.fhir.exists(repoCtx, 'PractitionerRole', practitionerRoleId)) {
        options.fhir.create(repoCtx, {
          resourceType: 'PractitionerRole',
          id: practitionerRoleId,
          active,
          practitioner: { reference: `Practitioner/${practitionerId}` },
          organization: { reference: `Organization/${organizationId}` },
          code: [{ text: 'followup-nurse' }],
          location: [{ reference: `Location/${locationId}` }],
        })
      }
    }
  }

  if (database.driver.inTransaction) {
    writeRecords()
  } else {
    database.driver.exec('BEGIN IMMEDIATE')
    try {
      writeRecords()
      database.driver.exec('COMMIT')
    } catch (error) {
      if (database.driver.inTransaction) database.driver.exec('ROLLBACK')
      throw error
    }
  }

  return {
    active,
    actorId,
    displayName,
    email,
    epoch,
    locationId,
    locationName,
    membershipId,
    organizationId,
    practitionerId,
    practitionerRoleId,
    roleCode: 'followup-nurse',
    userId,
    workspaceId,
  }
}

export interface CreateFollowupNurseAccountFixtureOptions {
  readonly adminCookie?: string | undefined
  readonly adminEmail?: string | undefined
  readonly adminPassword?: string | undefined
  readonly adminPractitionerRoleId?: string | undefined
  readonly departmentId?: string | undefined
  readonly displayName?: string | undefined
  readonly email?: string | undefined
  readonly password?: string | undefined
  readonly signIn?: boolean | undefined
  readonly suffix?: string | undefined
  readonly trustedOrigin?: string | undefined
}

export interface FollowupNurseAccountFixture {
  readonly actorId: string
  readonly cookie: string
  readonly departmentId: string
  readonly displayName: string
  readonly email: string
  readonly locationId: string
  readonly password: string
  readonly practitionerId: string
  readonly practitionerRoleId: string
  readonly roleCode: 'followup-nurse'
  readonly userId: string
  readonly workspaceId: string
}

/**
 * 经公开职工创建、一次性激活与密码登录 HTTP 路径创建可真实签发会话的随访护士测试夹具，
 * 同时兼容 sandbox 与 live 世界以及自定义密码哈希器。
 */
export async function createFollowupNurseAccountFixture(
  runtime: Pick<Awaited<ReturnType<typeof createClinMeshRuntime>>, 'app'>,
  options: CreateFollowupNurseAccountFixtureOptions = {},
): Promise<FollowupNurseAccountFixture> {
  const origin = options.trustedOrigin ?? 'http://localhost'
  const suffixToken = options.suffix !== undefined && options.suffix.trim().length > 0
    ? `-${options.suffix.trim()}`
    : ''
  const email = (options.email ?? `followup-nurse${suffixToken}@test.clinmesh.local`).toLowerCase()
  const displayName = options.displayName ?? `随访护士${suffixToken}`
  const departmentId = options.departmentId ?? 'organization-clinmesh'
  const password = options.password ?? 'FollowupNurse-Fixture-2026!'

  let adminCookie = options.adminCookie
  if (adminCookie === undefined) {
    if (options.adminPassword === undefined) {
      throw new Error('createFollowupNurseAccountFixture requires either adminCookie or adminPassword')
    }
    const adminSignIn = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({
        email: options.adminEmail ?? 'admin@demo.clinmesh.local',
        password: options.adminPassword,
      }),
      headers: {
        'content-type': 'application/json',
        origin,
      },
      method: 'POST',
    })
    if (adminSignIn.status !== 200) {
      throw new Error(`Administrator sign-in failed with status ${adminSignIn.status}`)
    }
    adminCookie = adminSignIn.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    if (adminCookie.length === 0) {
      throw new Error('Administrator sign-in did not return a session cookie')
    }
  }

  let adminPractitionerRoleId = options.adminPractitionerRoleId
  if (adminPractitionerRoleId === undefined) {
    const adminContextResponse = await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })
    if (adminContextResponse.status !== 200) {
      throw new Error(`Failed to load administrator session context (${adminContextResponse.status})`)
    }
    const adminContext = sessionContextSchema.parse(await adminContextResponse.json())
    adminPractitionerRoleId =
      adminContext.availableRoles.find(role => role.code === 'administrator')?.id
      ?? adminContext.actor.practitionerRoleId
  }
  if (adminPractitionerRoleId === undefined || adminPractitionerRoleId.length === 0) {
    throw new Error('Administrator session context does not expose a practitionerRoleId')
  }

  const createResponse = await runtime.app.request('/api/his/v1/identity/staff-accounts', {
    body: JSON.stringify({
      input: {
        displayName,
        email,
        roleAssignments: [
          {
            departmentId,
            roleCode: 'followup-nurse',
          },
        ],
      },
    }),
    headers: {
      'content-type': 'application/json',
      cookie: adminCookie,
      'idempotency-key': `fixture-followup-nurse-${randomUUID()}`,
      origin,
      [PRACTITIONER_ROLE_HEADER]: adminPractitionerRoleId,
    },
    method: 'POST',
  })
  if (createResponse.status !== 200) {
    throw new Error(
      `Failed to create followup-nurse staff account (${createResponse.status}): ${await createResponse.text()}`,
    )
  }
  const created = createStaffAccountResponseSchema.parse(await createResponse.json())
  const activationCode = created.data.activationCode
  if (activationCode === undefined) {
    throw new Error('Expected one-time activation code from staff account creation')
  }
  const createdRole = created.data.roles[0]
  if (createdRole === undefined || createdRole.roleCode !== 'followup-nurse') {
    throw new Error('Created staff account is missing followup-nurse role binding')
  }

  const activateResponse = await runtime.app.request('/api/auth/staff-activation/complete', {
    body: JSON.stringify({
      activationCode,
      password,
    }),
    headers: {
      'content-type': 'application/json',
      origin,
    },
    method: 'POST',
  })
  if (activateResponse.status !== 200) {
    throw new Error(
      `Failed to activate followup-nurse account (${activateResponse.status}): ${await activateResponse.text()}`,
    )
  }
  const activated = staffActivationCompleteResponseSchema.parse(await activateResponse.json())

  let cookie = ''
  if (options.signIn !== false) {
    const signInResponse = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email, password }),
      headers: {
        'content-type': 'application/json',
        origin,
      },
      method: 'POST',
    })
    if (signInResponse.status !== 200) {
      throw new Error(
        `Failed to sign in followup-nurse fixture (${signInResponse.status}): ${await signInResponse.text()}`,
      )
    }
    cookie = signInResponse.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    if (cookie.length === 0) {
      throw new Error('Followup-nurse sign-in did not return a session cookie')
    }
  }

  return {
    actorId: created.data.actorId,
    cookie,
    departmentId: createdRole.departmentId,
    displayName: created.data.displayName,
    email: created.data.email,
    locationId: createdRole.locationId,
    password,
    practitionerId: created.data.practitionerId,
    practitionerRoleId: createdRole.practitionerRoleId,
    roleCode: 'followup-nurse',
    userId: created.data.userId,
    workspaceId: activated.workspaceId,
  }
}
