import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { readServerConfig } from '../src/config.ts'
import {
  applyMigrations,
  openClinMeshDatabase,
  type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  WorkspaceContextError,
  WorkspaceRepository,
} from '../src/infrastructure/sqlite/workspace-repository.ts'
import {
  BusinessClockError,
  CredentialStoreError,
  DEPLOYMENT_POLICY_PORT,
  FatalModuleConfigurationError,
  LiveWorldInitError,
  OPTIONAL_PLUGIN_MODULE_IDS,
  SqliteEpochClockStateStore,
  WorldModeBootError,
  createDefaultRuntimeAssemblyProfile,
  parseRuntimeAssemblyProfile,
  resolveDeploymentPolicy,
  runtimeAssemblyProfileV2Schema,
} from '../src/kernel/index.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { runLiveInitCli } from '../src/live-init-cli.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const AUTH_SECRET = 'test-auth-secret-32-bytes-minimum-w217'
const CURSOR_SECRET = 'test-cursor-secret-32-bytes-minimum-w217'
const ORIGIN = 'http://localhost'
const DEMO_PASSWORD = 'Sandbox-demo-password-2026!'
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function extractCookie(response: Response): string {
  const setCookie = response.headers.getSetCookie()
  const raw = setCookie.length > 0 ? setCookie : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')!] : [])
  return raw.map(item => item.split(';', 1)[0]!).join('; ')
}

async function signInAs(
  app: { fetch: (req: Request) => Response | Promise<Response> },
  email: string,
  password: string,
): Promise<{ readonly status: number; readonly cookie: string; readonly body: unknown }> {
  const response = await app.fetch(new Request(`${ORIGIN}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
    },
    body: JSON.stringify({ email, password }),
  }))
  const body = await response.json().catch(() => null)
  return {
    status: response.status,
    cookie: extractCookie(response),
    body,
  }
}

function assertZeroPlaintextInEntireSqlite(database: ClinMeshDatabase, secret: string): void {
  const tables = z.array(z.object({ name: z.string() })).parse(
    database.driver.prepare(`
      SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all(),
  ).map(row => row.name)

  for (const table of tables) {
    const rows = database.driver.prepare(`SELECT * FROM "${table}"`).all()
    const serialized = JSON.stringify(rows)
    expect(serialized, `Plaintext secret leaked into SQLite table "${table}"`).not.toContain(secret)
  }
}

describe('W2-17: live world initialization, boot guards, W2-2 leftover closure, and staff accounts', () => {
  it('enforces CLI password-source hygiene, initializes an empty live DB with wall clock & first admin, and rejects non-empty DB', async () => {
    const dir = makeTempDir('clinmesh-w2-17-cli-init-')
    const dbPath = join(dir, 'live.sqlite')

    // Rejects --password / --admin-password CLI arguments with zero DB file creation
    await expect(runLiveInitCli([
      '--database', dbPath,
      '--admin-email', 'director@hospital.example',
      '--admin-name', '林主任',
      '--password', 'twelveletter',
    ], {})).rejects.toSatisfy(
      (error: unknown) => error instanceof LiveWorldInitError && error.code === 'LIVE_INIT_PASSWORD_ARG_FORBIDDEN',
    )
    expect(existsSync(dbPath)).toBe(false)

    // Rejects password / demo password environment variables with zero DB file creation
    await expect(runLiveInitCli([
      '--database', dbPath,
      '--admin-email', 'director@hospital.example',
      '--admin-name', '林主任',
    ], {
      CLINMESH_DEMO_PASSWORD: DEMO_PASSWORD,
    }, {
      readPassword: async () => 'twelveletter',
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof LiveWorldInitError && error.code === 'LIVE_INIT_PASSWORD_ENV_FORBIDDEN',
    )
    expect(existsSync(dbPath)).toBe(false)

    await expect(runLiveInitCli([
      '--database', dbPath,
      '--admin-email', 'director@hospital.example',
      '--admin-name', '林主任',
    ], {
      CLINMESH_ADMIN_PASSWORD: 'twelveletter',
    }, {
      readPassword: async () => 'twelveletter',
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof LiveWorldInitError && error.code === 'LIVE_INIT_PASSWORD_ENV_FORBIDDEN',
    )
    expect(existsSync(dbPath)).toBe(false)

    // Rejects < 12 character password with zero DB writes
    await expect(runLiveInitCli([
      '--database', dbPath,
      '--admin-email', 'director@hospital.example',
      '--admin-name', '林主任',
    ], {}, {
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      readPassword: async () => 'short11char',
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof LiveWorldInitError && error.code === 'LIVE_INIT_PASSWORD_TOO_SHORT',
    )
    expect(existsSync(dbPath)).toBe(false)

    // Accepts a simple 12-character password without character-class restrictions via stdin/prompt
    const simpleTwelveCharPassword = 'twelveletter'
    const result = await runLiveInitCli([
      '--database', dbPath,
      '--admin-email', 'Director@Hospital.Example',
      '--admin-name', '林主任',
      '--hospital-name', '协和心血管专科医院',
    ], {}, {
      now: () => new Date('2026-12-08T08:00:00.000Z'),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      readPassword: async () => simpleTwelveCharPassword,
    })

    expect(result.worldMode).toBe('live')
    expect(result.clockMode).toBe('wall')
    expect(result.workspaceId).toBe('workspace-live')
    expect(result.epoch).toBe('epoch-live')
    expect(result.scenarioRunId).toBe('live-run-1')
    expect(result.admin.email).toBe('director@hospital.example')
    expect(result.admin.displayName).toBe('林主任')
    expect(result.systemPrincipals).toEqual([
      'actor-lis-system',
      'actor-ris-system',
      'actor-pathology-system',
    ])
    expect(JSON.stringify(result)).not.toContain(simpleTwelveCharPassword)

    // Verify DB contents: zero plaintext password, zero synthetic accounts, single live workspace
    const db = openClinMeshDatabase({ databasePath: dbPath, busyTimeoutMs: 5_000 })
    try {
      assertZeroPlaintextInEntireSqlite(db, simpleTwelveCharPassword)
      const workspaces = new WorkspaceRepository(db).listWorkspaceWorldModes()
      expect(workspaces).toEqual([{ workspaceId: 'workspace-live', worldMode: 'live' }])
      const userCount = z.object({ count: z.number() }).parse(
        db.driver.prepare('SELECT COUNT(*) AS count FROM user').get(),
      ).count
      expect(userCount).toBe(1)
    } finally {
      db.close()
    }

    // Re-running init on non-empty DB is rejected
    await expect(runLiveInitCli([
      '--database', dbPath,
      '--admin-email', 'second@hospital.example',
      '--admin-name', '第二管理员',
    ], {}, {
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      readPassword: async () => 'another12char',
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof LiveWorldInitError && error.code === 'LIVE_INIT_DATABASE_NOT_EMPTY',
    )
  })

  it('rejects live x full-hospital (zero writes), rejects CLINMESH_DEMO_PASSWORD in live, rejects missing admin in live, and preserves LIVE_WORLD_NOT_YET_SUPPORTED by default', async () => {
    const dir = makeTempDir('clinmesh-w2-17-boot-guards-')
    const liveDbPath = join(dir, 'live.sqlite')
    const fullHospitalAssemblyPath = join(dir, 'full-hospital-live.json')

    // 1. live x full-hospital rejected at schema & parse level
    const invalidFullHospitalProfile = {
      schemaVersion: 2,
      worldMode: 'live',
      capabilityScope: 'full-hospital',
      enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
      paymentGatePolicy: 'required',
      capabilityBindings: {},
      activatedPacks: {},
      updatedAt: '2026-12-08T08:00:00.000Z',
    }
    expect(runtimeAssemblyProfileV2Schema.safeParse(invalidFullHospitalProfile).success).toBe(false)
    expect(() => parseRuntimeAssemblyProfile(invalidFullHospitalProfile)).toThrow(WorldModeBootError)
    try {
      parseRuntimeAssemblyProfile(invalidFullHospitalProfile)
    } catch (error) {
      expect(error).toBeInstanceOf(WorldModeBootError)
      expect((error as WorldModeBootError).code).toBe('LIVE_FULL_HOSPITAL_NOT_ALLOWED')
    }

    // Persisted live x full-hospital assembly file rejected with zero DB creation
    writeFileSync(fullHospitalAssemblyPath, JSON.stringify(invalidFullHospitalProfile), 'utf8')
    const nonexistentDb = join(dir, 'never-created.sqlite')
    await expect(createClinMeshRuntime({
      allowLiveWorldBoot: true,
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: nonexistentDb,
      dataGovernance: { runtimeAssemblyPath: fullHospitalAssemblyPath },
      migrationMode: 'verify',
      trustedOrigins: [ORIGIN],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof WorldModeBootError && error.code === 'LIVE_FULL_HOSPITAL_NOT_ALLOWED',
    )
    expect(existsSync(nonexistentDb)).toBe(false)

    // Slice assembly with live x full-hospital rejected zero-write
    await expect(createClinMeshRuntime({
      allowLiveWorldBoot: true,
      assembly: {
        capabilityScope: 'full-hospital',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'live',
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: nonexistentDb,
      migrationMode: 'verify',
      trustedOrigins: [ORIGIN],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof WorldModeBootError && error.code === 'LIVE_FULL_HOSPITAL_NOT_ALLOWED',
    )
    expect(existsSync(nonexistentDb)).toBe(false)

    // 2. readServerConfig: requires CLINMESH_DEMO_PASSWORD in sandbox, forbids it in live, allows omitting it in live
    const baseEnv = {
      CLINMESH_AUTH_SECRET: AUTH_SECRET,
      CLINMESH_CURSOR_SECRET: CURSOR_SECRET,
      CLINMESH_DATABASE_PATH: liveDbPath,
    }
    expect(() => readServerConfig(baseEnv, dir, { worldMode: 'sandbox' })).toThrow()
    const liveConfig = readServerConfig(baseEnv, dir, { worldMode: 'live' })
    expect(liveConfig.demoPassword).toBeUndefined()
    expect(() => readServerConfig({
      ...baseEnv,
      CLINMESH_DEMO_PASSWORD: DEMO_PASSWORD,
    }, dir, { worldMode: 'live' })).toThrow(WorldModeBootError)
    try {
      readServerConfig({ ...baseEnv, CLINMESH_DEMO_PASSWORD: DEMO_PASSWORD }, dir, { worldMode: 'live' })
    } catch (error) {
      expect((error as WorldModeBootError).code).toBe('LIVE_DEMO_PASSWORD_FORBIDDEN')
    }

    // 3. Live DB with workspace but NO administrator is rejected with LIVE_ADMINISTRATOR_REQUIRED
    const noAdminDbPath = join(dir, 'live-no-admin.sqlite')
    {
      const db = openClinMeshDatabase({ databasePath: noAdminDbPath, busyTimeoutMs: 5_000 })
      try {
        applyMigrations(db)
        new WorkspaceRepository(db).install({
          createdAt: '2026-12-08T08:00:00.000Z',
          epoch: 'epoch-live',
          scenarioId: 'live-clinical-baseline-v1',
          scenarioRunId: 'live-run-1',
          workspaceId: 'workspace-live',
          workspaceName: '无管理员真实库',
          worldMode: 'live',
        })
      } finally {
        db.close()
      }
    }
    await expect(createClinMeshRuntime({
      allowLiveWorldBoot: true,
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'live',
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: noAdminDbPath,
      dataGovernance: { syncOnBoot: false },
      migrationMode: 'verify',
      trustedOrigins: [ORIGIN],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof WorldModeBootError && error.code === 'LIVE_ADMINISTRATOR_REQUIRED',
    )

    // 4. Initialize valid live DB; default boot STILL throws LIVE_WORLD_NOT_YET_SUPPORTED
    await initializeLiveWorld({
      databasePath: liveDbPath,
      adminEmail: 'admin@live-hospital.example',
      adminDisplayName: '张院管',
      adminPassword: 'liveadminpassword12',
      hospitalName: '真实专科医院',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })

    await expect(createClinMeshRuntime({
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'live',
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: liveDbPath,
      dataGovernance: { syncOnBoot: false },
      migrationMode: 'verify',
      trustedOrigins: [ORIGIN],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof WorldModeBootError && error.code === 'LIVE_WORLD_NOT_YET_SUPPORTED',
    )

    // 5. Booting live DB with allowLiveWorldBoot + demoPassword rejects with LIVE_DEMO_PASSWORD_FORBIDDEN
    await expect(createClinMeshRuntime({
      allowLiveWorldBoot: true,
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'live',
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: liveDbPath,
      dataGovernance: { syncOnBoot: false },
      demoPassword: DEMO_PASSWORD,
      migrationMode: 'verify',
      trustedOrigins: [ORIGIN],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof WorldModeBootError && error.code === 'LIVE_DEMO_PASSWORD_FORBIDDEN',
    )
  })

  it('closes W2-2 leftover: skips synthetic hospital bootstrap in live and dynamically bootstraps non-workspace-demo sandbox slices', async () => {
    const dir = makeTempDir('clinmesh-w2-17-w2-2-closure-')
    const customSandboxDbPath = join(dir, 'custom-sandbox.sqlite')

    // Pre-create a custom sandbox workspace (NOT 'workspace-demo')
    {
      const db = openClinMeshDatabase({ databasePath: customSandboxDbPath, busyTimeoutMs: 5_000 })
      try {
        applyMigrations(db)
        new WorkspaceRepository(db).install({
          createdAt: '2026-12-08T08:00:00.000Z',
          epoch: 'epoch-custom-1',
          scenarioId: 'custom-sandbox-baseline',
          scenarioRunId: 'run-custom-1',
          workspaceId: 'ws-custom-sandbox',
          workspaceName: '自定义沙盒空间',
          worldMode: 'sandbox',
        })
      } finally {
        db.close()
      }
    }

    const sandboxSlice = await createClinMeshRuntime({
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'sandbox',
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: customSandboxDbPath,
      dataGovernance: { syncOnBoot: false },
      demoPassword: DEMO_PASSWORD,
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: [ORIGIN],
    })
    try {
      const workspaces = new WorkspaceRepository(sandboxSlice.database).listWorkspaceWorldModes()
      expect(workspaces).toEqual([{ workspaceId: 'ws-custom-sandbox', worldMode: 'sandbox' }])
      // Dynamic hospital-catalog bootstrap populated ws-custom-sandbox without creating workspace-demo
      expect(
        new SqliteEpochClockStateStore(sandboxSlice.database).hasEpochState('ws-custom-sandbox', 'epoch-custom-1'),
      ).toBe(true)
      expect(
        sandboxSlice.fhir.exists({ workspaceId: 'ws-custom-sandbox', epoch: 'epoch-custom-1' }, 'Organization', 'organization-clinmesh'),
      ).toBe(true)
      expect(
        new WorkspaceRepository(sandboxSlice.database).getWorkspaceState('workspace-demo'),
      ).toBeUndefined()
    } finally {
      await sandboxSlice.close()
    }
  })

  it('boots initialized live world (wall clock, zero synthetic resources, no time-advance/reset/epoch-switch) and executes end-to-end staff account creation & single-use SHA-256 activation', async () => {
    const dir = makeTempDir('clinmesh-w2-17-live-e2e-')
    const liveDbPath = join(dir, 'live-e2e.sqlite')
    let currentTimeMs = Date.parse('2026-12-08T08:00:00.000Z')
    const now = () => new Date(currentTimeMs)

    const init = await initializeLiveWorld({
      databasePath: liveDbPath,
      adminEmail: 'chief.admin@cardio-clinic.example',
      adminDisplayName: '陈管理员',
      adminPassword: 'chiefadminpass12',
      hospitalOrganizationId: 'org-cardio-center',
      hospitalName: '心脑血管专科中心',
      adminDepartmentId: 'dept-admin',
      adminDepartmentName: '院办管理科',
      departments: [
        { id: 'dept-cardiology', name: '心内科' },
        { id: 'dept-neurology', name: '神经内科' },
      ],
      wards: [
        { id: 'ward-cardio-1', name: '心内一病区', departmentId: 'dept-cardiology' },
        { id: 'ward-neuro-1', name: '神内一病区', departmentId: 'dept-neurology' },
      ],
      now,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })

    const runtime = await createClinMeshRuntime({
      allowLiveWorldBoot: true,
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'live',
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: liveDbPath,
      dataGovernance: { syncOnBoot: false },
      migrationMode: 'verify',
      now,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: [ORIGIN],
    })

    try {
      // 1. Live world has wall clock, zero synthetic org/practitioner/workspace-demo, no epoch switching
      expect(runtime.worldMode).toBe('live')
      expect(runtime.businessClock.mode).toBe('wall')
      expect(() => runtime.businessClock.advanceTo(
        { workspaceId: init.workspaceId, epoch: init.epoch, scenarioRunId: init.scenarioRunId },
        '2026-12-09T08:00:00.000Z',
      )).toThrow(BusinessClockError)

      const workspaceRepo = new WorkspaceRepository(runtime.database)
      expect(() => workspaceRepo.beginEpochTransition({
        workspaceId: init.workspaceId,
        epoch: 'epoch-2',
        scenarioRunId: 'live-run-2',
        scenarioId: 'live-clinical-baseline-v1',
        now: now().toISOString(),
      })).toThrow(WorkspaceContextError)

      const repoCtx = { workspaceId: init.workspaceId, epoch: init.epoch }
      expect(runtime.fhir.exists(repoCtx, 'Organization', 'organization-clinmesh')).toBe(false)
      expect(runtime.fhir.listActiveByType(repoCtx, 'Practitioner')).toHaveLength(1)
      expect(workspaceRepo.getWorkspaceState('workspace-demo')).toBeUndefined()

      // 2. First administrator signs in and receives full live SessionContext
      const adminLogin = await signInAs(runtime.app, 'chief.admin@cardio-clinic.example', 'chiefadminpass12')
      expect(adminLogin.status).toBe(200)
      const adminHeaders = {
        cookie: adminLogin.cookie,
        origin: ORIGIN,
      }

      const contextResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/auth/context`, {
        headers: { cookie: adminLogin.cookie },
      }))
      expect(contextResp.status).toBe(200)
      const adminContext = await contextResp.json() as {
        worldMode: string
        actor: { roleCode: string; workspaceId: string; epoch: string }
      }
      expect(adminContext.worldMode).toBe('live')
      expect(adminContext.actor.roleCode).toBe('administrator')
      expect(adminContext.actor.workspaceId).toBe(init.workspaceId)
      expect(adminContext.actor.epoch).toBe(init.epoch)

      // 3. Workspace clock endpoint returns wall mode; simulation endpoints are disabled (503 MODULE_DISABLED)
      const clockResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/workspace/clock`, {
        headers: { cookie: adminLogin.cookie },
      }))
      expect(clockResp.status).toBe(200)
      const clockBody = await clockResp.json() as { mode: string }
      expect(clockBody.mode).toBe('wall')

      const advanceResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/sim/v1/scenario-runs/current/actions/advance-time`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }))
      expect(advanceResp.status).toBe(503)
      const resetResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/sim/v1/scenario-runs/current/actions/reset`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }))
      expect(resetResp.status).toBe(503)

      // 4. List staff accounts & verify hospital root ("全院出诊"), departments, wards
      const listResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/identity/staff-accounts`, {
        headers: { cookie: adminLogin.cookie },
      }))
      expect(listResp.status).toBe(200)
      const staffList = await listResp.json() as {
        hospitalOrganizationId: string | null
        departments: Array<{ id: string; name: string; isHospitalRoot: boolean }>
        wards: Array<{ id: string; name: string; departmentId: string | null }>
        items: Array<{ email: string; activated: boolean }>
      }
      expect(staffList.hospitalOrganizationId).toBe('org-cardio-center')
      expect(staffList.departments.find(d => d.id === 'org-cardio-center')?.isHospitalRoot).toBe(true)
      expect(staffList.departments.find(d => d.id === 'dept-cardiology')?.isHospitalRoot).toBe(false)
      expect(staffList.wards.map(w => w.id).toSorted()).toEqual(['ward-cardio-1', 'ward-neuro-1'])
      expect(staffList.items).toHaveLength(1)
      expect(staffList.items[0]).toMatchObject({ email: 'chief.admin@cardio-clinic.example', activated: true })

      // 5. Validation errors: missing department, missing ward for inpatient-doctor / ward-nurse, mismatched ward
      const missingDeptResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/identity/staff-accounts`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-missing-dept' },
        body: JSON.stringify({
          input: {
            email: 'missing-dept@cardio-clinic.example',
            displayName: '缺科室医生',
            roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: '' }],
          },
        }),
      }))
      expect(missingDeptResp.status).toBe(400)
      expect((await missingDeptResp.json() as { error: { code: string } }).error.code).toBe('STAFF_DEPARTMENT_REQUIRED')

      for (const inpatientRole of ['inpatient-doctor', 'ward-nurse'] as const) {
        const missingWardResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/identity/staff-accounts`, {
          method: 'POST',
          headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': `k-missing-ward-${inpatientRole}` },
          body: JSON.stringify({
            input: {
              email: `missing-ward-${inpatientRole}@cardio-clinic.example`,
              displayName: '缺病区职工',
              roleAssignments: [{ roleCode: inpatientRole, departmentId: 'dept-cardiology' }],
            },
          }),
        }))
        expect(missingWardResp.status).toBe(400)
        expect((await missingWardResp.json() as { error: { code: string } }).error.code).toBe('STAFF_WARD_REQUIRED')
      }

      const mismatchWardResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/identity/staff-accounts`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-mismatch-ward' },
        body: JSON.stringify({
          input: {
            email: 'mismatch@cardio-clinic.example',
            displayName: '错病区住院医',
            roleAssignments: [{ roleCode: 'inpatient-doctor', departmentId: 'dept-cardiology', wardId: 'ward-neuro-1' }],
          },
        }),
      }))
      expect(mismatchWardResp.status).toBe(400)
      expect((await mismatchWardResp.json() as { error: { code: string } }).error.code).toBe('STAFF_WARD_DEPARTMENT_MISMATCH')

      // 6. Live mode defaults externalAgentGrants to OFF (DEPLOYMENT_POLICY_DISABLED);
      // even after an administrator explicitly enables externalAgentGrants, an agent grant
      // STILL CANNOT include identity.staff-account.create (OPERATION_IDENTITY_NOT_ALLOWED).
      const createClientResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/agent/v1/clients`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-agent-client' },
        body: JSON.stringify({ name: 'live-helper-agent' }),
      }))
      expect(createClientResp.status).toBe(200)
      const agentClient = await createClientResp.json() as { agentClientId: string }

      const grantBlockedByDefaultPolicy = await runtime.app.fetch(new Request(`${ORIGIN}/api/agent/v1/grants`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-agent-grant-policy-closed' },
        body: JSON.stringify({
          agentClientId: agentClient.agentClientId,
          operationIds: ['identity.staff-account.list'],
          practitionerRoleId: init.admin.practitionerRoleId,
          purpose: 'assist',
          ttlSeconds: 300,
        }),
      }))
      expect(grantBlockedByDefaultPolicy.status).toBe(403)
      expect((await grantBlockedByDefaultPolicy.json() as { error: { code: string } }).error.code).toBe('DEPLOYMENT_POLICY_DISABLED')

      const enableAgentGrantsResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/admin/deployment-policy`, {
        method: 'PUT',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-enable-agent-grants-live' },
        body: JSON.stringify({ externalAgentGrants: true }),
      }))
      expect(enableAgentGrantsResp.status).toBe(200)

      const grantStaffCreateResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/agent/v1/grants`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-agent-grant-deny' },
        body: JSON.stringify({
          agentClientId: agentClient.agentClientId,
          operationIds: ['identity.staff-account.create'],
          practitionerRoleId: init.admin.practitionerRoleId,
          purpose: 'assist',
          ttlSeconds: 300,
        }),
      }))
      expect(grantStaffCreateResp.status).toBe(403)
      expect((await grantStaffCreateResp.json() as { error: { code: string } }).error.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')

      // Even a valid read-only agent token is rejected on POST /api/his/v1/identity/staff-accounts
      const readGrantResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/agent/v1/grants`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-agent-grant-read' },
        body: JSON.stringify({
          agentClientId: agentClient.agentClientId,
          operationIds: ['identity.staff-account.list'],
          practitionerRoleId: init.admin.practitionerRoleId,
          purpose: 'assist',
          ttlSeconds: 300,
        }),
      }))
      expect(readGrantResp.status).toBe(200)
      const readGrant = await readGrantResp.json() as { token: string }
      const agentCreateAttempt = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/identity/staff-accounts`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${readGrant.token}`,
          'content-type': 'application/json',
          'idempotency-key': 'k-agent-attempt',
        },
        body: JSON.stringify({
          input: {
            email: 'agent-created@cardio-clinic.example',
            displayName: '不应创建',
            roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: 'dept-cardiology' }],
          },
        }),
      }))
      expect(agentCreateAttempt.status).toBe(403)

      // 7. Create multi-department + hospital-wide + inpatient staff account
      const createStaffResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/identity/staff-accounts`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-create-dr-wang' },
        body: JSON.stringify({
          input: {
            email: 'Dr.Wang@Cardio-Clinic.Example',
            displayName: '王主治',
            roleAssignments: [
              { roleCode: 'outpatient-doctor', departmentId: 'dept-cardiology' },
              { roleCode: 'outpatient-doctor', departmentId: 'org-cardio-center' },
              { roleCode: 'inpatient-doctor', departmentId: 'dept-cardiology', wardId: 'ward-cardio-1' },
            ],
          },
        }),
      }))
      expect(createStaffResp.status).toBe(200)
      const created = await createStaffResp.json() as {
        data: {
          userId: string
          email: string
          activationCode?: string
          activationExpiresAt: string
          roles: Array<{
            practitionerRoleId: string
            roleCode: string
            departmentId: string
            isHospitalWide: boolean
            wardId?: string
          }>
        }
      }
      const activationCode = created.data.activationCode
      expect(activationCode).toMatch(/^cmact_[a-f0-9]{48}$/)
      expect(created.data.email).toBe('dr.wang@cardio-clinic.example')
      expect(created.data.roles).toHaveLength(3)
      expect(created.data.roles.find(r => r.departmentId === 'org-cardio-center')?.isHospitalWide).toBe(true)
      expect(created.data.roles.find(r => r.departmentId === 'dept-cardiology' && r.roleCode === 'outpatient-doctor')?.isHospitalWide).toBe(false)
      expect(created.data.roles.find(r => r.roleCode === 'inpatient-doctor')?.wardId).toBe('ward-cardio-1')

      // ZERO plaintext activation code in ANY SQLite table (verification, command_receipt, fhir_resource, audit_event, ...)
      assertZeroPlaintextInEntireSqlite(runtime.database, activationCode!)

      // Only SHA-256 hash stored in Better Auth `verification` table
      const expectedCodeHash = createHash('sha256').update(activationCode!).digest('hex')
      const verificationRow = z.object({ identifier: z.string(), expires_at: z.number() }).optional().parse(
        runtime.database.driver.prepare(
          'SELECT identifier, expires_at FROM verification WHERE identifier = ?',
        ).get(`staff-activation:${expectedCodeHash}`),
      )
      expect(verificationRow).toBeDefined()
      expect(verificationRow!.expires_at).toBe(currentTimeMs + 24 * 60 * 60 * 1_000)

      // Stored command receipt MUST NOT contain activationCode
      const receiptResp = await runtime.app.fetch(new Request(
        `${ORIGIN}/api/his/v1/command-receipts?operationId=identity.staff-account.create&idempotencyKey=k-create-dr-wang`,
        { headers: { cookie: adminLogin.cookie } },
      ))
      expect(receiptResp.status).toBe(200)
      const receiptBody = await receiptResp.json() as {
        status: string
        response?: { data?: { activationCode?: string } }
      }
      expect(receiptBody.status).toBe('completed')
      expect(receiptBody.response?.data?.activationCode).toBeUndefined()

      // Pre-activation sign-in MUST fail
      const preActivationSignIn = await signInAs(runtime.app, 'dr.wang@cardio-clinic.example', 'anypassword123')
      expect(preActivationSignIn.status).toBeGreaterThanOrEqual(400)

      // Too-short password rejected WITHOUT consuming the activation code
      const shortPasswordActivate = await runtime.app.fetch(new Request(`${ORIGIN}/api/auth/staff-activation/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ activationCode, password: 'short11char' }),
      }))
      expect(shortPasswordActivate.status).toBe(400)
      expect((await shortPasswordActivate.json() as { error: { code: string } }).error.code).toBe('PASSWORD_TOO_SHORT')

      // Valid 12-char simple password activates and atomically deletes verification row
      const staffPassword = 'wangsimple12'
      const activateResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/auth/staff-activation/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ activationCode, password: staffPassword }),
      }))
      expect(activateResp.status).toBe(200)
      const activatedBody = await activateResp.json() as { activated: boolean; email: string; roles: unknown[] }
      expect(activatedBody.activated).toBe(true)
      expect(activatedBody.email).toBe('dr.wang@cardio-clinic.example')
      expect(activatedBody.roles).toHaveLength(3)

      // Verification row MUST be atomically deleted after redemption
      const deletedCheck = runtime.database.driver.prepare(
        'SELECT id FROM verification WHERE identifier = ?',
      ).get(`staff-activation:${expectedCodeHash}`)
      expect(deletedCheck).toBeUndefined()

      // Replaying the used activation code MUST fail
      const replayResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/auth/staff-activation/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ activationCode, password: 'anothervalid12' }),
      }))
      expect(replayResp.status).toBe(400)
      expect((await replayResp.json() as { error: { code: string } }).error.code).toBe('ACTIVATION_CODE_INVALID')

      // Activated staff signs in, gets all 3 role bindings, and CANNOT create other staff (non-admin rejected 403)
      const staffLogin = await signInAs(runtime.app, 'dr.wang@cardio-clinic.example', staffPassword)
      expect(staffLogin.status).toBe(200)
      const staffContextResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/auth/context`, {
        headers: { cookie: staffLogin.cookie },
      }))
      expect(staffContextResp.status).toBe(200)
      const staffContext = await staffContextResp.json() as {
        worldMode: string
        availableRoles: Array<{ id: string; code: string; organizationId: string; locationId: string }>
      }
      expect(staffContext.worldMode).toBe('live')
      expect(staffContext.availableRoles).toHaveLength(3)

      const nonAdminCreateAttempt = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/identity/staff-accounts`, {
        method: 'POST',
        headers: {
          cookie: staffLogin.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
          'idempotency-key': 'k-non-admin',
        },
        body: JSON.stringify({
          input: {
            email: 'unauthorized@cardio-clinic.example',
            displayName: '越权创建',
            roleAssignments: [{ roleCode: 'registrar', departmentId: 'dept-cardiology' }],
          },
        }),
      }))
      expect(nonAdminCreateAttempt.status).toBe(403)
      expect((await nonAdminCreateAttempt.json() as { error: { code: string } }).error.code).toBe('ROLE_NOT_ALLOWED')

      // 8. Expired (>24h) activation code is rejected with 410 ACTIVATION_CODE_EXPIRED
      const createExpiringResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/identity/staff-accounts`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-create-expiring' },
        body: JSON.stringify({
          input: {
            email: 'nurse.li@cardio-clinic.example',
            displayName: '李护士',
            roleAssignments: [{ roleCode: 'ward-nurse', departmentId: 'dept-neurology', wardId: 'ward-neuro-1' }],
          },
        }),
      }))
      expect(createExpiringResp.status).toBe(200)
      const expiringCode = (await createExpiringResp.json() as { data: { activationCode: string } }).data.activationCode

      // Advance clock by 24h + 1s
      currentTimeMs += 24 * 60 * 60 * 1_000 + 1_000
      const expiredResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/auth/staff-activation/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ activationCode: expiringCode, password: 'validpassword12' }),
      }))
      expect(expiredResp.status).toBe(410)
      expect((await expiredResp.json() as { error: { code: string } }).error.code).toBe('ACTIVATION_CODE_EXPIRED')
    } finally {
      await runtime.close()
    }
  })

  it('supports identical staff account creation & activation in sandbox while still blocking sandbox evaluation Agent Grants', async () => {
    const dir = makeTempDir('clinmesh-w2-17-sandbox-staff-')
    const sandboxDbPath = join(dir, 'sandbox.sqlite')

    const runtime = await createClinMeshRuntime({
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'sandbox',
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: sandboxDbPath,
      dataGovernance: { syncOnBoot: false },
      demoPassword: DEMO_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: [ORIGIN],
    })

    try {
      const adminLogin = await signInAs(runtime.app, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
      expect(adminLogin.status).toBe(200)
      const adminHeaders = { cookie: adminLogin.cookie, origin: ORIGIN }

      // Even in sandbox, an evaluation Agent Grant MUST NOT allow identity.staff-account.create!
      const clientResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/agent/v1/clients`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-sbx-client' },
        body: JSON.stringify({ name: 'sandbox-eval-agent' }),
      }))
      expect(clientResp.status).toBe(200)
      const { agentClientId } = await clientResp.json() as { agentClientId: string }

      const evalGrantResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/agent/v1/grants`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-sbx-eval-deny' },
        body: JSON.stringify({
          agentClientId,
          operationIds: ['identity.staff-account.create'],
          practitionerRoleId: 'practitioner-role-administrator',
          purpose: 'evaluation',
          ttlSeconds: 300,
        }),
      }))
      expect(evalGrantResp.status).toBe(403)
      expect((await evalGrantResp.json() as { error: { code: string } }).error.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')

      // Human administrator creates staff account with hospital-wide root in sandbox & staff activates cleanly
      const createResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/identity/staff-accounts`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-sbx-create-staff' },
        body: JSON.stringify({
          input: {
            email: 'sandbox.doctor@demo.clinmesh.local',
            displayName: '沙盒新建全院医生',
            roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: 'organization-clinmesh' }],
          },
        }),
      }))
      expect(createResp.status).toBe(200)
      const created = await createResp.json() as {
        data: {
          activationCode: string
          roles: Array<{ isHospitalWide: boolean }>
        }
      }
      expect(created.data.roles[0]?.isHospitalWide).toBe(true)
      assertZeroPlaintextInEntireSqlite(runtime.database, created.data.activationCode)

      const activateResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/auth/staff-activation/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({
          activationCode: created.data.activationCode,
          password: 'sandboxstaff12',
        }),
      }))
      expect(activateResp.status).toBe(200)

      const staffLogin = await signInAs(runtime.app, 'sandbox.doctor@demo.clinmesh.local', 'sandboxstaff12')
      expect(staffLogin.status).toBe(200)
    } finally {
      await runtime.close()
    }
  })

  it('fuses with W2-7/W2-8 in live mode: defaults all 8 optional plugins and deployment policies OFF, and enforces CLINMESH_CREDENTIAL_MASTER_KEY when agent-runtime starts in live', async () => {
    const liveProfile = createDefaultRuntimeAssemblyProfile({
      worldMode: 'live',
      capabilityScope: 'specialist-lite',
    })
    for (const pluginId of OPTIONAL_PLUGIN_MODULE_IDS) {
      expect(liveProfile.enabledModules, `live default must disable optional plugin ${pluginId}`).not.toContain(pluginId)
    }
    expect(resolveDeploymentPolicy(liveProfile.deploymentPolicy, 'live')).toMatchObject({
      externalLlm: false,
      cloudAndBrowserVoice: false,
      remoteDistribution: false,
      localFileExport: false,
      pluginWriteBusinessDb: false,
      byokModelKeys: false,
      localCliCredentials: false,
      externalAgentGrants: false,
    })

    const dir = makeTempDir('clinmesh-w2-17-live-cred-guard-')
    const liveDbPath = join(dir, 'live.sqlite')
    await initializeLiveWorld({
      databasePath: liveDbPath,
      adminEmail: 'cred.admin@cardio-clinic.example',
      adminDisplayName: '凭据校验管理员',
      adminPassword: 'credadminpass12',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })

    // 在 live 模式启用 byokModelKeys 但未提供 CLINMESH_CREDENTIAL_MASTER_KEY 时，必须 fail-closed 阻断启动。
    let missingKeyError: unknown
    const livePolicyWithByok = {
      ...resolveDeploymentPolicy(undefined, 'live'),
      byokModelKeys: true,
    }
    try {
      const unexpectedRuntime = await createClinMeshRuntime({
        allowLiveWorldBoot: true,
        assembly: {
          capabilityScope: 'specialist-lite',
          enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'cds', 'agent-runtime'],
          worldMode: 'live',
        },
        authBaseUrl: ORIGIN,
        authSecret: AUTH_SECRET,
        cursorSecret: CURSOR_SECRET,
        databasePath: liveDbPath,
        dataGovernance: { syncOnBoot: false },
        deploymentPolicy: livePolicyWithByok,
        migrationMode: 'verify',
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
        skipStartupExamVerification: true,
        trustedOrigins: [ORIGIN],
      })
      await unexpectedRuntime.close()
    } catch (error) {
      missingKeyError = error
    }
    expect(missingKeyError).toBeInstanceOf(FatalModuleConfigurationError)
    expect((missingKeyError as FatalModuleConfigurationError).cause).toBeInstanceOf(CredentialStoreError)
    expect(((missingKeyError as FatalModuleConfigurationError).cause as CredentialStoreError).code).toBe(
      'CREDENTIAL_MASTER_KEY_REQUIRED',
    )

    // 提供合法主密钥（默认部署策略全关）后可正常启动，且运行时部署策略默认全关、8 个可选插件默认关闭。
    const runtime = await createClinMeshRuntime({
      allowLiveWorldBoot: true,
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'cds', 'agent-runtime'],
        worldMode: 'live',
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      credentialMasterKey: 'live-master-key-minimum-32-characters-w217-w28',
      cursorSecret: CURSOR_SECRET,
      databasePath: liveDbPath,
      dataGovernance: { syncOnBoot: false },
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })
    try {
      expect(runtime.worldMode).toBe('live')
      for (const pluginId of OPTIONAL_PLUGIN_MODULE_IDS) {
        expect(runtime.bootedModules).not.toContain(pluginId)
      }
      expect(runtime.resolvePort(DEPLOYMENT_POLICY_PORT).getPolicy()).toMatchObject({
        externalLlm: false,
        cloudAndBrowserVoice: false,
        remoteDistribution: false,
        localFileExport: false,
        pluginWriteBusinessDb: false,
        byokModelKeys: false,
        localCliCredentials: false,
        externalAgentGrants: false,
      })
    } finally {
      await runtime.close()
    }
  })
})
