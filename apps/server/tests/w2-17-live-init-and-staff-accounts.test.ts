import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildRoleAgentCapabilitiesManifest,
  isHardBlacklistedHisOperation,
} from '@clinmesh/contracts/agent-capabilities'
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
import {
  createProductionHisToolsBundle,
  hisOpToToolName,
} from '../src/modules/agent-runtime/application/agent-his-tools.ts'
import { IDENTITY_PORT } from '../src/modules/identity/index.ts'
import { DATA_GOVERNANCE_PORT } from '../src/modules/data-governance/index.ts'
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
      'actor-system-background',
      'actor-previsit-intake-system',
      'system:followup',
      'system:patient-channel',
    ])
    expect(JSON.stringify(result)).not.toContain(simpleTwelveCharPassword)

    // Verify DB contents: zero plaintext password, zero synthetic accounts, single live workspace, and system-background actor provisioned
    const db = openClinMeshDatabase({ databasePath: dbPath, busyTimeoutMs: 5_000 })
    try {
      assertZeroPlaintextInEntireSqlite(db, simpleTwelveCharPassword)
      const workspaces = new WorkspaceRepository(db).listWorkspaceWorldModes()
      expect(workspaces).toEqual([{ workspaceId: 'workspace-live', worldMode: 'live' }])
      const systemActors = db.driver.prepare(`
        SELECT actor_id, kind, status
        FROM workspace_actor
        WHERE workspace_id = ? AND kind = 'system'
        ORDER BY actor_id ASC
      `).all('workspace-live')
      expect(systemActors).toEqual([
        { actor_id: 'actor-lis-system', kind: 'system', status: 'active' },
        { actor_id: 'actor-pathology-system', kind: 'system', status: 'active' },
        { actor_id: 'actor-previsit-intake-system', kind: 'system', status: 'active' },
        { actor_id: 'actor-ris-system', kind: 'system', status: 'active' },
        { actor_id: 'actor-system-background', kind: 'system', status: 'active' },
        { actor_id: 'system:followup', kind: 'system', status: 'active' },
        { actor_id: 'system:patient-channel', kind: 'system', status: 'active' },
      ])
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

  it('rejects live x full-hospital (zero writes), rejects CLINMESH_DEMO_PASSWORD in live, rejects missing admin in live, and boots initialized live x specialist-lite by default', async () => {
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

    // 4. Initialize valid live DB; default boot now succeeds directly on live x specialist-lite
    await initializeLiveWorld({
      databasePath: liveDbPath,
      adminEmail: 'admin@live-hospital.example',
      adminDisplayName: '张院管',
      adminPassword: 'liveadminpassword12',
      hospitalName: '真实专科医院',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })

    const bootedLive = await createClinMeshRuntime({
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
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: [ORIGIN],
    })
    try {
      expect(bootedLive.worldMode).toBe('live')
      expect(bootedLive.businessClock.mode).toBe('wall')
      const adminSignIn = await signInAs(bootedLive.app, 'admin@live-hospital.example', 'liveadminpassword12')
      expect(adminSignIn.status).toBe(200)
    } finally {
      await bootedLive.close()
    }

    // 5. Booting live DB with demoPassword STILL rejects with LIVE_DEMO_PASSWORD_FORBIDDEN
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

      // 即使残留 0187 误置的 active 主体，live 也不得解析仿真身份。
      runtime.database.driver.prepare(`
        INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
        VALUES (?, 'system:simulation-triage', 'system', 'active', ?)
      `).run(init.workspaceId, now().toISOString())
      expect(runtime.resolvePort(IDENTITY_PORT).tryResolveSystemActor({
        ...repoCtx, scenarioRunId: init.scenarioRunId, actorId: 'system:simulation-triage',
        operation: 'encounter.record-triage', resource: 'encounter',
      })).toBeUndefined()

      // 2. First administrator signs in and receives full live SessionContext
      const adminLogin = await signInAs(runtime.app, 'chief.admin@cardio-clinic.example', 'chiefadminpass12')
      expect(adminLogin.status).toBe(200)
      const adminHeaders = {
        cookie: adminLogin.cookie,
        origin: ORIGIN,
        'x-clinmesh-practitioner-role': init.admin.practitionerRoleId,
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

      // ZERO 'legacy' FHIR rows in freshly initialized live database after staff account creation
      const legacyFhirRows = runtime.database.driver.prepare(
        "SELECT resource_type, resource_id, source_module FROM fhir_resource WHERE source_module = 'legacy'",
      ).all()
      expect(legacyFhirRows).toEqual([])
      const staffFhirModules = z.array(z.object({
        resource_type: z.string(),
        source_module: z.string(),
      })).parse(
        runtime.database.driver.prepare(
          'SELECT DISTINCT resource_type, source_module FROM fhir_resource ORDER BY resource_type, source_module',
        ).all(),
      )
      expect(staffFhirModules.some(r => r.resource_type === 'Organization' && r.source_module === 'hospital-catalog')).toBe(true)
      expect(staffFhirModules.some(r => r.resource_type === 'Practitioner' && r.source_module === 'identity')).toBe(true)
      expect(staffFhirModules.some(r => r.resource_type === 'PractitionerRole' && r.source_module === 'identity')).toBe(true)

      // Retrying the SAME Idempotency-Key MUST return 409 IDEMPOTENCY_KEY_REUSED (not STAFF_EMAIL_ALREADY_EXISTS)
      const sameKeyRetryResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/identity/staff-accounts`, {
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
      expect(sameKeyRetryResp.status).toBe(409)
      expect((await sameKeyRetryResp.json() as { error: { code: string } }).error.code).toBe('IDEMPOTENCY_KEY_REUSED')

      // Creating a duplicate email with a NEW Idempotency-Key returns 409 STAFF_EMAIL_ALREADY_EXISTS
      const dupEmailNewKeyResp = await runtime.app.fetch(new Request(`${ORIGIN}/api/his/v1/identity/staff-accounts`, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json', 'idempotency-key': 'k-create-dr-wang-dup' },
        body: JSON.stringify({
          input: {
            email: 'dr.wang@cardio-clinic.example',
            displayName: '重复邮箱医生',
            roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: 'dept-cardiology' }],
          },
        }),
      }))
      expect(dupEmailNewKeyResp.status).toBe(409)
      expect((await dupEmailNewKeyResp.json() as { error: { code: string } }).error.code).toBe('STAFF_EMAIL_ALREADY_EXISTS')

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
          'x-clinmesh-practitioner-role': staffContext.availableRoles[0]!.id,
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
      const adminHeaders = {
        cookie: adminLogin.cookie,
        origin: ORIGIN,
        'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
      }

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

  it('hard-blacklists identity.staff-account.create from built-in assistant tools and executeHisOperation, preventing activationCode exposure', async () => {
    expect(isHardBlacklistedHisOperation({ id: 'identity.staff-account.create' })).toBe(true)

    const adminManifest = buildRoleAgentCapabilitiesManifest('administrator')
    expect(
      adminManifest.confirmationOperations.some(op => op.operationId === 'identity.staff-account.create'),
    ).toBe(false)
    expect(
      adminManifest.sampleDefaultAllowedOperations.some(op => op.operationId === 'identity.staff-account.create'),
    ).toBe(false)

    let dispatched = 0
    const toolsBundle = createProductionHisToolsBundle({
      getDispatcher: () => ({
        dispatch: async () => {
          dispatched += 1
          return Response.json({})
        },
      }),
      getSessionScope: () => ({
        cookie: 'better-auth.session_token=synthetic',
        origin: ORIGIN,
        roleCode: 'administrator',
        workspaceId: 'workspace-live',
        epoch: 'epoch-live',
        caseId: null,
        encounterId: null,
      }),
      onMutationCommitted: async () => undefined,
    })

    const staffCreateToolName = hisOpToToolName('identity.staff-account.create')
    expect(toolsBundle.allCatalogTools.some(t => t.name === staffCreateToolName)).toBe(false)
    expect(toolsBundle.getRoleAllowedHisTools('administrator').some(t => t.name === staffCreateToolName)).toBe(false)
    await expect(
      toolsBundle.executeHisOperation(1, 'identity.staff-account.create', {
        email: 'blocked@hospital.example',
        displayName: '不应暴露给助手',
        roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: 'dept-cardiology' }],
      }),
    ).rejects.toThrow(/OPERATION_IDENTITY_NOT_ALLOWED/)
    expect(dispatched).toBe(0)
  })

  it('scopes DataGovernanceService active packs strictly to the active workspace in both live and custom sandbox syncOnBoot without leaking workspace:workspace-demo', async () => {
    // 1. Live world with custom workspaceId and syncOnBoot: true
    const liveDir = makeTempDir('clinmesh-w2-17-dg-live-scope-')
    const liveDbPath = join(liveDir, 'live.sqlite')
    const liveInit = await initializeLiveWorld({
      databasePath: liveDbPath,
      workspaceId: 'ws-cardio-live-01',
      workspaceName: '心脑专科真实院区',
      adminEmail: 'dg.admin@cardio-clinic.example',
      adminDisplayName: '数据治理管理员',
      adminPassword: 'dgadminpass12',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })

    const liveRuntime = await createClinMeshRuntime({
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'live',
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: liveDbPath,
      dataGovernance: {
        syncOnBoot: true,
        runtimeDataDir: join(liveDir, 'runtime-data'),
      },
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: [ORIGIN],
    })
    try {
      const dg = liveRuntime.resolvePort(DATA_GOVERNANCE_PORT)
      const activePacks = dg.catalog.listActivePacks()
      expect(activePacks.length).toBeGreaterThan(0)
      const expectedScope = `workspace:${liveInit.workspaceId}`
      expect(activePacks.every(pack => pack.scope === expectedScope)).toBe(true)
      expect(activePacks.some(pack => pack.scope === 'workspace:workspace-demo')).toBe(false)
      expect(activePacks.some(pack => pack.packKind === 'case-pack')).toBe(false)
    } finally {
      await liveRuntime.close()
    }

    // 2. Custom non-workspace-demo sandbox workspace with syncOnBoot: true
    const sbxDir = makeTempDir('clinmesh-w2-17-dg-custom-sbx-')
    const sbxDbPath = join(sbxDir, 'sandbox-custom.sqlite')
    const seedDb = openClinMeshDatabase({ databasePath: sbxDbPath, busyTimeoutMs: 5_000 })
    try {
      applyMigrations(seedDb)
      seedDb.driver.prepare(`
        INSERT INTO scenario_definition (scenario_id, version, kind, schema_version, clinical_review_json)
        VALUES ('custom-sandbox-scenario', '1.0.0', 'candidate', '1', NULL)
      `).run()
      new WorkspaceRepository(seedDb).install({
        workspaceId: 'ws-sandbox-custom-99',
        workspaceName: '自定义沙盒工作区',
        epoch: 'epoch-1',
        scenarioId: 'custom-sandbox-scenario',
        scenarioRunId: 'run-custom-99',
        worldMode: 'sandbox',
      })
    } finally {
      seedDb.close()
    }

    const sbxRuntime = await createClinMeshRuntime({
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'sandbox',
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: sbxDbPath,
      dataGovernance: {
        syncOnBoot: true,
        runtimeDataDir: join(sbxDir, 'runtime-data'),
      },
      demoPassword: DEMO_PASSWORD,
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: [ORIGIN],
    })
    try {
      const dg = sbxRuntime.resolvePort(DATA_GOVERNANCE_PORT)
      const activePacks = dg.catalog.listActivePacks()
      expect(activePacks.length).toBeGreaterThan(0)
      const workspacePacks = activePacks.filter(pack => pack.scope.startsWith('workspace:'))
      const epochPacks = activePacks.filter(pack => pack.scope.startsWith('epoch:'))
      expect(workspacePacks.length).toBeGreaterThanOrEqual(3)
      expect(workspacePacks.every(pack => pack.scope === 'workspace:ws-sandbox-custom-99')).toBe(true)
      expect(epochPacks.every(pack => pack.scope === 'epoch:ws-sandbox-custom-99:epoch-1')).toBe(true)
      expect(activePacks.some(pack => pack.scope.includes('workspace-demo'))).toBe(false)

      // Calling switchPack without explicit `scope` defaults to the active workspace scope, never workspace:workspace-demo.
      const activeHospitalPack = workspacePacks.find(pack => pack.packKind === 'hospital-config-pack')!
      const switched = await dg.switchPack('actor-admin', {
        packKind: 'hospital-config-pack',
        packId: activeHospitalPack.packId,
        version: activeHospitalPack.version,
        notes: 'verify default workspace scope fallback',
      })
      expect(switched.activated.scope).toBe('workspace:ws-sandbox-custom-99')
      expect(dg.catalog.listActivePacks().some(pack => pack.scope.includes('workspace-demo'))).toBe(false)
    } finally {
      await sbxRuntime.close()
    }
  })

  it('supports repeatable --department and --ward CLI options and throws LiveWorldInitError on invalid --busy-timeout-ms', async () => {
    const dir = makeTempDir('clinmesh-w2-17-cli-depts-wards-')
    const dbPath = join(dir, 'live-cli.sqlite')

    // Invalid --busy-timeout-ms throws LiveWorldInitError('LIVE_INIT_INVALID_INPUT') instead of raw ZodError
    let badTimeoutError: unknown
    try {
      await runLiveInitCli(
        [
          '--database', dbPath,
          '--admin-email', 'cli.admin@cardio.example',
          '--admin-name', '命令行管理员',
          '--busy-timeout-ms', 'not-a-number',
        ],
        {},
        {
          passwordHasher: FAST_TEST_PASSWORD_HASHER,
          readPassword: async () => 'validclipass12',
        },
      )
    } catch (error) {
      badTimeoutError = error
    }
    expect(badTimeoutError).toBeInstanceOf(LiveWorldInitError)
    expect((badTimeoutError as LiveWorldInitError).code).toBe('LIVE_INIT_INVALID_INPUT')

    // Repeatable --department <id:name> and --ward <id:name:deptId>
    const result = await runLiveInitCli(
      [
        '--database', dbPath,
        '--admin-email', 'cli.admin@cardio.example',
        '--admin-name', '命令行管理员',
        '--hospital-id', 'org-cli-hosp',
        '--hospital-name', '命令行心脑医院',
        '--department', 'dept-cardio:心内科',
        '--department', 'dept-neuro:神经内科',
        '--ward', 'ward-cardio-1:心内一病区:dept-cardio',
        '--ward', 'ward-neuro-1:神内一病区:dept-neuro',
      ],
      {},
      {
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
        readPassword: async () => 'validclipass12',
      },
    )
    expect(result.worldMode).toBe('live')

    const db = openClinMeshDatabase({ databasePath: dbPath, busyTimeoutMs: 5_000 })
    try {
      const orgIds = z.array(z.object({ resource_id: z.string(), source_module: z.string() })).parse(
        db.driver.prepare(
          "SELECT resource_id, source_module FROM fhir_resource WHERE resource_type = 'Organization' ORDER BY resource_id",
        ).all(),
      )
      expect(orgIds.map(row => row.resource_id)).toEqual(
        expect.arrayContaining(['org-cli-hosp', 'dept-cardio', 'dept-neuro']),
      )
      expect(orgIds.every(row => row.source_module === 'hospital-catalog')).toBe(true)

      const wardIds = z.array(z.object({ resource_id: z.string(), source_module: z.string() })).parse(
        db.driver.prepare(
          "SELECT resource_id, source_module FROM fhir_resource WHERE resource_type = 'Location' ORDER BY resource_id",
        ).all(),
      )
      expect(wardIds.map(row => row.resource_id)).toEqual(
        expect.arrayContaining(['ward-cardio-1', 'ward-neuro-1']),
      )
      expect(wardIds.every(row => row.source_module === 'hospital-catalog')).toBe(true)

      const catalogDeptIds = z.array(z.object({ item_id: z.string(), kind: z.string() })).parse(
        db.driver.prepare(
          'SELECT item_id, kind FROM outpatient_catalog ORDER BY item_id',
        ).all(),
      )
      expect(catalogDeptIds.filter(row => row.kind === 'department').map(row => row.item_id)).toEqual(
        expect.arrayContaining(['org-cli-hosp', 'department-administration', 'dept-cardio', 'dept-neuro']),
      )
    } finally {
      db.close()
    }
  })

  it('rejects duplicate, reserved visit-outpatient, and hospital/admin conflicting department IDs with LiveWorldInitError(LIVE_INIT_INVALID_INPUT) and zero DB creation', async () => {
    const dir = makeTempDir('clinmesh-w2-17-invalid-depts-')

    const invalidCases: Array<{
      readonly label: string
      readonly override: Partial<Parameters<typeof initializeLiveWorld>[0]>
    }> = [
      {
        label: 'duplicate department IDs',
        override: {
          departments: [
            { id: 'dept-cardio', name: '心内科一' },
            { id: 'dept-cardio', name: '心内科二' },
          ],
        },
      },
      {
        label: 'reserved visit-outpatient department ID',
        override: {
          departments: [{ id: 'visit-outpatient', name: '保留冲突科室' }],
        },
      },
      {
        label: 'reserved visit-outpatient hospitalOrganizationId',
        override: {
          hospitalOrganizationId: 'visit-outpatient',
        },
      },
      {
        label: 'department ID colliding with hospitalOrganizationId',
        override: {
          hospitalOrganizationId: 'org-hosp-main',
          departments: [{ id: 'org-hosp-main', name: '重复医院编号' }],
        },
      },
      {
        label: 'department ID colliding with adminDepartmentId',
        override: {
          adminDepartmentId: 'dept-admin-office',
          departments: [{ id: 'dept-admin-office', name: '重复管理科' }],
        },
      },
    ]

    for (const [index, testCase] of invalidCases.entries()) {
      const dbPath = join(dir, `invalid-${index}.sqlite`)
      await expect(
        initializeLiveWorld({
          databasePath: dbPath,
          adminEmail: 'admin@invalid.example',
          adminDisplayName: '校验管理员',
          adminPassword: 'validpassword12',
          passwordHasher: FAST_TEST_PASSWORD_HASHER,
          ...testCase.override,
        }),
        testCase.label,
      ).rejects.toSatisfy(
        (error: unknown) => error instanceof LiveWorldInitError && error.code === 'LIVE_INIT_INVALID_INPUT',
      )
      expect(existsSync(dbPath), `${testCase.label} must not create SQLite file`).toBe(false)
    }
  })
})
