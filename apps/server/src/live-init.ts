import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { hashPassword } from 'better-auth/crypto'
import { z } from 'zod'
import {
  applyMigrations,
  isInMemorySqlitePath,
  openClinMeshDatabase,
  verifyMigrations,
} from './infrastructure/sqlite/database.ts'
import {
  FhirRepository,
  LIVE_DEFAULT_ADMIN_DEPARTMENT_ID,
  LIVE_DEFAULT_ADMIN_DEPARTMENT_NAME,
  LIVE_DEFAULT_ADMIN_LOCATION_ID,
  LIVE_DEFAULT_HOSPITAL_NAME,
  LIVE_DEFAULT_HOSPITAL_ORGANIZATION_ID,
  LiveWorldInitError,
  WorkspaceRepository,
  assertValidLiveInitPassword,
  initializeLiveWorkspaceKernel,
} from './kernel/index.ts'
import { HospitalCatalogRepository } from './modules/hospital-catalog/index.ts'
import {
  WORKSPACE_SYSTEM_PRINCIPALS,
  countIdentityUsers,
  provisionInitialAdministratorAccount,
  provisionWorkspaceSystemActors,
  type BetterAuthPasswordHasher,
  type ProvisionedInitialAdministrator,
} from './modules/identity/index.ts'

const fhirIdSchema = z.string().trim().regex(/^[A-Za-z0-9.-]{1,64}$/)
const emailSchema = z.string().trim().toLowerCase().pipe(z.email())
const displayNameSchema = z.string().trim().min(1).max(100)
const RESERVED_OUTPATIENT_CATALOG_IDS = new Set(['visit-outpatient'])

export interface LiveInitDepartmentInput {
  readonly id: string
  readonly name: string
}

export interface LiveInitWardInput {
  readonly id: string
  readonly name: string
  readonly departmentId: string
}

export interface InitializeLiveWorldInput {
  readonly databasePath: string
  readonly adminEmail: string
  readonly adminDisplayName: string
  readonly adminPassword: string
  readonly workspaceId?: string
  readonly workspaceName?: string
  readonly hospitalOrganizationId?: string
  readonly hospitalName?: string
  readonly adminDepartmentId?: string
  readonly adminDepartmentName?: string
  readonly adminLocationId?: string
  readonly departments?: readonly LiveInitDepartmentInput[]
  readonly wards?: readonly LiveInitWardInput[]
  readonly busyTimeoutMs?: number
  readonly now?: () => Date
  /** 仅测试注入的快速哈希器；生产环境固定使用 Better Auth 标准 scrypt。 */
  readonly passwordHasher?: BetterAuthPasswordHasher
}

export interface InitializeLiveWorldResult {
  readonly databasePath: string
  readonly workspaceId: string
  readonly workspaceName: string
  readonly worldMode: 'live'
  readonly epoch: string
  readonly scenarioRunId: string
  readonly scenarioId: string
  readonly clockMode: 'wall'
  readonly hospitalOrganizationId: string
  readonly hospitalName: string
  readonly adminDepartmentId: string
  readonly adminDepartmentName: string
  readonly adminLocationId: string
  readonly admin: ProvisionedInitialAdministrator
  readonly systemPrincipals: readonly string[]
  readonly createdAt: string
}

function parseOrThrowInvalid<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new LiveWorldInitError('LIVE_INIT_INVALID_INPUT', `${label} 格式无效`)
  }
  return parsed.data
}

/**
 * 真实世界（`live`）空库初始化入口。
 *
 * 在空 SQLite 库上原子创建唯一 `world_mode = 'live'` 工作区、唯一常驻 Epoch、
 * 常驻场景运行、`wall` 业务时钟基线、系统主体（诊断系统主体与 `actor-system-background` 后台系统主体）、基础医院机构与首位管理员账号。
 * 绝不写入任何演示场景、合成账号或明文密码。
 */
export async function initializeLiveWorld(
  input: InitializeLiveWorldInput,
): Promise<InitializeLiveWorldResult> {
  if (input.databasePath.trim().length === 0 || isInMemorySqlitePath(input.databasePath)) {
    throw new LiveWorldInitError(
      'LIVE_INIT_INVALID_INPUT',
      '真实世界初始化必须指定持久化 SQLite 数据库文件路径，禁止使用 :memory:',
    )
  }
  const adminEmail = parseOrThrowInvalid(emailSchema, input.adminEmail, '管理员邮箱')
  const adminDisplayName = parseOrThrowInvalid(displayNameSchema, input.adminDisplayName, '管理员姓名')
  assertValidLiveInitPassword(input.adminPassword)

  const hospitalOrganizationId = parseOrThrowInvalid(
    fhirIdSchema,
    input.hospitalOrganizationId ?? LIVE_DEFAULT_HOSPITAL_ORGANIZATION_ID,
    '医院机构编号',
  )
  const hospitalName = parseOrThrowInvalid(
    displayNameSchema,
    input.hospitalName ?? LIVE_DEFAULT_HOSPITAL_NAME,
    '医院名称',
  )
  const adminDepartmentId = parseOrThrowInvalid(
    fhirIdSchema,
    input.adminDepartmentId ?? LIVE_DEFAULT_ADMIN_DEPARTMENT_ID,
    '管理员科室编号',
  )
  const adminDepartmentName = parseOrThrowInvalid(
    displayNameSchema,
    input.adminDepartmentName ?? (
      adminDepartmentId === hospitalOrganizationId
        ? hospitalName
        : LIVE_DEFAULT_ADMIN_DEPARTMENT_NAME
    ),
    '管理员科室名称',
  )
  const adminLocationId = parseOrThrowInvalid(
    fhirIdSchema,
    input.adminLocationId ?? LIVE_DEFAULT_ADMIN_LOCATION_ID,
    '管理员工作地点编号',
  )

  if (RESERVED_OUTPATIENT_CATALOG_IDS.has(hospitalOrganizationId)) {
    throw new LiveWorldInitError(
      'LIVE_INIT_INVALID_INPUT',
      `医院机构编号 (${hospitalOrganizationId}) 与保留门诊目录编号冲突`,
    )
  }
  if (RESERVED_OUTPATIENT_CATALOG_IDS.has(adminDepartmentId)) {
    throw new LiveWorldInitError(
      'LIVE_INIT_INVALID_INPUT',
      `管理员科室编号 (${adminDepartmentId}) 与保留门诊目录编号冲突`,
    )
  }

  const seenDepartmentIds = new Set<string>()
  const departments = (input.departments ?? []).map((department, index) => {
    const id = parseOrThrowInvalid(fhirIdSchema, department.id, `departments[${index}].id`)
    const name = parseOrThrowInvalid(displayNameSchema, department.name, `departments[${index}].name`)
    if (RESERVED_OUTPATIENT_CATALOG_IDS.has(id)) {
      throw new LiveWorldInitError(
        'LIVE_INIT_INVALID_INPUT',
        `departments[${index}].id (${id}) 与保留门诊目录编号冲突`,
      )
    }
    if (id === hospitalOrganizationId || id === adminDepartmentId) {
      throw new LiveWorldInitError(
        'LIVE_INIT_INVALID_INPUT',
        `departments[${index}].id (${id}) 不得与医院机构或管理员科室编号重复`,
      )
    }
    if (seenDepartmentIds.has(id)) {
      throw new LiveWorldInitError(
        'LIVE_INIT_INVALID_INPUT',
        `departments[${index}].id (${id}) 存在重复科室编号`,
      )
    }
    seenDepartmentIds.add(id)
    return { id, name }
  })
  const knownOrganizationIds = new Set<string>([
    hospitalOrganizationId,
    adminDepartmentId,
    ...departments.map(department => department.id),
  ])
  const seenWardIds = new Set<string>()
  const wards = (input.wards ?? []).map((ward, index) => {
    const id = parseOrThrowInvalid(fhirIdSchema, ward.id, `wards[${index}].id`)
    const name = parseOrThrowInvalid(displayNameSchema, ward.name, `wards[${index}].name`)
    const departmentId = parseOrThrowInvalid(fhirIdSchema, ward.departmentId, `wards[${index}].departmentId`)
    if (id === adminLocationId || seenWardIds.has(id)) {
      throw new LiveWorldInitError(
        'LIVE_INIT_INVALID_INPUT',
        `wards[${index}].id (${id}) 与管理员工作地点或其它病区编号重复`,
      )
    }
    if (!knownOrganizationIds.has(departmentId)) {
      throw new LiveWorldInitError(
        'LIVE_INIT_INVALID_INPUT',
        `wards[${index}].departmentId (${departmentId}) 必须指向已声明的医院或科室机构`,
      )
    }
    seenWardIds.add(id)
    return { id, name, departmentId }
  })

  // 在打开或写入数据库前完成口令哈希，避免校验或哈希失败留下半成品数据库。
  const passwordHash = input.passwordHasher !== undefined
    ? await input.passwordHasher.hash(input.adminPassword)
    : await hashPassword(input.adminPassword)

  const databasePath = resolve(input.databasePath)
  mkdirSync(dirname(databasePath), { recursive: true })
  const database = openClinMeshDatabase({
    busyTimeoutMs: input.busyTimeoutMs ?? 5_000,
    databasePath,
  })

  try {
    const currentSchemaVersion = database.diagnostics().schemaVersion
    if (currentSchemaVersion === 0) {
      applyMigrations(database)
    } else {
      verifyMigrations(database)
    }

    const workspaces = new WorkspaceRepository(database)
    const existingWorkspaces = workspaces.listWorkspaceWorldModes()
    if (existingWorkspaces.length > 0 || countIdentityUsers(database) > 0) {
      throw new LiveWorldInitError(
        'LIVE_INIT_DATABASE_NOT_EMPTY',
        '目标数据库非空，真实世界初始化仅允许在空库上执行',
      )
    }

    const nowFn = input.now ?? (() => new Date())
    const rootFhir = new FhirRepository(database, { now: nowFn })
    const catalogFhir = rootFhir.forModule('hospital-catalog')
    const identityFhir = rootFhir.forModule('identity')
    const practitionerId = `practitioner-admin-${randomUUID()}`
    const practitionerRoleId = `pr-admin-${randomUUID()}`

    const outcome = database.driver.transaction(() => {
      if (workspaces.listWorkspaceWorldModes().length > 0 || countIdentityUsers(database) > 0) {
        throw new LiveWorldInitError(
          'LIVE_INIT_DATABASE_NOT_EMPTY',
          '目标数据库非空，真实世界初始化仅允许在空库上执行',
        )
      }

      const kernel = initializeLiveWorkspaceKernel(database, {
        ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
        ...(input.workspaceName === undefined ? {} : { workspaceName: input.workspaceName }),
        now: nowFn,
      })

      provisionWorkspaceSystemActors(database, {
        createdAt: kernel.createdAt,
        workspaceId: kernel.workspaceId,
      })

      const repoCtx = { workspaceId: kernel.workspaceId, epoch: kernel.epoch }
      catalogFhir.create(repoCtx, {
        resourceType: 'Organization',
        id: hospitalOrganizationId,
        active: true,
        name: hospitalName,
      })
      if (adminDepartmentId !== hospitalOrganizationId) {
        catalogFhir.create(repoCtx, {
          resourceType: 'Organization',
          id: adminDepartmentId,
          active: true,
          name: adminDepartmentName,
          partOf: { reference: `Organization/${hospitalOrganizationId}` },
        })
      }
      for (const department of departments) {
        if (department.id === hospitalOrganizationId || department.id === adminDepartmentId) continue
        catalogFhir.create(repoCtx, {
          resourceType: 'Organization',
          id: department.id,
          active: true,
          name: department.name,
          partOf: { reference: `Organization/${hospitalOrganizationId}` },
        })
      }

      catalogFhir.create(repoCtx, {
        resourceType: 'Location',
        id: adminLocationId,
        status: 'active',
        name: `${adminDepartmentName}工作区`,
        managingOrganization: { reference: `Organization/${adminDepartmentId}` },
      })
      for (const ward of wards) {
        catalogFhir.create(repoCtx, {
          resourceType: 'Location',
          id: ward.id,
          status: 'active',
          name: ward.name,
          managingOrganization: { reference: `Organization/${ward.departmentId}` },
          form: {
            coding: [{
              system: 'http://terminology.hl7.org/CodeSystem/location-physical-type',
              code: 'wa',
            }],
          },
        })
      }

      identityFhir.create(repoCtx, {
        resourceType: 'Practitioner',
        id: practitionerId,
        active: true,
        name: [{ text: adminDisplayName }],
      })
      identityFhir.create(repoCtx, {
        resourceType: 'PractitionerRole',
        id: practitionerRoleId,
        active: true,
        practitioner: { reference: `Practitioner/${practitionerId}` },
        organization: { reference: `Organization/${adminDepartmentId}` },
        code: [{ text: 'administrator' }],
        location: [{ reference: `Location/${adminLocationId}` }],
      })

      const catalogRepo = new HospitalCatalogRepository(database)
      const catalogDepartmentMap = new Map<string, string>()
      catalogDepartmentMap.set(hospitalOrganizationId, hospitalName)
      if (!catalogDepartmentMap.has(adminDepartmentId)) {
        catalogDepartmentMap.set(adminDepartmentId, adminDepartmentName)
      }
      for (const department of departments) {
        if (!catalogDepartmentMap.has(department.id)) {
          catalogDepartmentMap.set(department.id, department.name)
        }
      }
      const liveCatalogItems: Array<readonly [string, string, string, string, string, number, string]> = [
        ...[...catalogDepartmentMap.entries()].map(([id, name]) => [
          id,
          'department',
          id.toUpperCase(),
          name,
          name,
          0,
          JSON.stringify({ registrationAvailable: true }),
        ] as const),
        ['visit-outpatient', 'visit-type', 'OUTPATIENT', '普通门诊', 'Outpatient', 0, '{}'] as const,
      ]
      catalogRepo.seedEpochOutpatientCatalog(kernel.workspaceId, kernel.epoch, liveCatalogItems)

      const createdAtMs = Math.trunc(new Date(kernel.createdAt).getTime())
      const admin = provisionInitialAdministratorAccount(database, {
        createdAtIso: kernel.createdAt,
        displayName: adminDisplayName,
        email: adminEmail,
        locationId: adminLocationId,
        nowMs: createdAtMs,
        organizationId: adminDepartmentId,
        passwordHash,
        practitionerId,
        practitionerRoleId,
        workspaceId: kernel.workspaceId,
      })

      return { kernel, admin }
    }).immediate()

    return {
      databasePath,
      workspaceId: outcome.kernel.workspaceId,
      workspaceName: outcome.kernel.workspaceName,
      worldMode: 'live',
      epoch: outcome.kernel.epoch,
      scenarioRunId: outcome.kernel.scenarioRunId,
      scenarioId: outcome.kernel.scenarioId,
      clockMode: outcome.kernel.clockMode,
      hospitalOrganizationId,
      hospitalName,
      adminDepartmentId,
      adminDepartmentName,
      adminLocationId,
      admin: outcome.admin,
      systemPrincipals: WORKSPACE_SYSTEM_PRINCIPALS.map(principal => principal.actorId),
      createdAt: outcome.kernel.createdAt,
    }
  } finally {
    database.close()
  }
}
