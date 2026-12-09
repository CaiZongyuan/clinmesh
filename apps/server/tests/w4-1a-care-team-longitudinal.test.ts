import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PRACTITIONER_ROLE_HEADER,
  apiErrorSchema,
  createPatientResponseSchema,
  patientSearchSchema,
} from '@clinmesh/contracts/his'
import { listCareTeamAssignmentsResponseSchema } from '@clinmesh/contracts/care-team'
import {
  createStaffAccountResponseSchema,
  staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  restoreDatabase,
  type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  ACCESS_JUDGMENT_PORT,
  CARE_TEAM_WRITE_PORT,
  IdentityError,
} from '../src/modules/identity/index.ts'
import { createFollowupNurseAccountFixture } from './fixtures/followup-nurse.ts'
import { signIn } from './fixtures/consultation.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const TARGET_MIGRATION = '0153_care-team-longitudinal-sources.sql'

const indexSchemaRowSchema = z.object({
  name: z.string(),
  sql: z.string(),
})
const tableSqlRowSchema = z.object({ sql: z.string() })
const careTeamDbRowSchema = z.object({
  workspace_id: z.string(),
  epoch: z.string(),
  assignment_id: z.string(),
  patient_id: z.string(),
  subject_kind: z.string(),
  subject_id: z.string(),
  team_role: z.string(),
  organization_id: z.string(),
  location_id: z.string().nullable(),
  practitioner_role_id: z.string().nullable(),
  status: z.string(),
  readonly_until: z.string().nullable(),
  source_kind: z.string(),
  source_reference: z.string().nullable(),
  transferred_from_practitioner_role_id: z.string().nullable(),
  assigned_by_actor_id: z.string(),
  assigned_at: z.string(),
  ended_at: z.string().nullable(),
})

function seedPre0150CareTeamData(database: ClinMeshDatabase): void {
  const ws = 'ws-0150'
  const epoch = 'epoch-1'
  const ts = '2026-12-09T08:00:00.000Z'

  database.driver.prepare(
    "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000150' WHERE singleton = 1",
  ).run()

  database.driver.prepare(`
    INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
    VALUES (?, '0150 照护团队重建测试工作区', ?, 1, ?)
  `).run(ws, epoch, ts)

  database.driver.prepare(`
    INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
    VALUES (?, ?, 'active', 'scenario-0150', ?, ?)
  `).run(ws, epoch, ts, ts)

  database.driver.prepare(`
    INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
    VALUES
      (?, 'actor-doc-a', 'human', 'active', ?),
      (?, 'actor-doc-b', 'human', 'active', ?),
      (?, 'actor-nurse-1', 'human', 'active', ?)
  `).run(ws, ts, ws, ts, ws, ts)

  database.driver.prepare(`
    INSERT INTO practitioner_role_binding (
      workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active
    ) VALUES
      (?, 'pr-doc-a', 'prac-doc-a', 'outpatient-doctor', 'dept-cardio', 'loc-op', 1),
      (?, 'pr-doc-b', 'prac-doc-b', 'outpatient-doctor', 'dept-cardio', 'loc-op', 1),
      (?, 'pr-nurse-1', 'prac-nurse-1', 'followup-nurse', 'dept-cardio', 'loc-fu', 1)
  `).run(ws, ws, ws)

  const insert = database.driver.prepare(`
    INSERT INTO care_team_assignment (
      workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
      team_role, organization_id, location_id, practitioner_role_id, status,
      readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
      assigned_by_actor_id, assigned_at, ended_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  // 预置多类存量记录：门诊单元池、门诊活跃主诊、门诊转交只读、门诊完诊、住院病区池、随访护士
  insert.run(
    ws, epoch, 'legacy-op-pool', 'pat-1', 'outpatient', 'case-1',
    'unit-pool', 'dept-cardio', null, null, 'active',
    null, 'registration', 'Appointment/reg-1', null, 'actor-doc-a', ts, null,
  )
  insert.run(
    ws, epoch, 'legacy-op-handoff', 'pat-2', 'outpatient', 'case-2',
    'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'handed-off-readonly',
    '2026-12-12T08:00:00.000Z', 'outpatient-claim', 'Encounter/enc-2', null, 'actor-doc-a', ts, '2026-12-09T09:00:00.000Z',
  )
  insert.run(
    ws, epoch, 'legacy-op-transfer', 'pat-2', 'outpatient', 'case-2',
    'outpatient-attending', 'dept-cardio', null, 'pr-doc-b', 'active',
    null, 'manual-transfer', 'CareTeamAssignment/legacy-op-handoff', 'pr-doc-a', 'actor-doc-a', '2026-12-09T09:00:00.000Z', null,
  )
  insert.run(
    ws, epoch, 'legacy-op-completed', 'pat-3', 'outpatient', 'case-3',
    'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'completed',
    null, 'outpatient-claim', 'Encounter/enc-3', null, 'actor-doc-a', ts, '2026-12-09T10:00:00.000Z',
  )
  insert.run(
    ws, epoch, 'legacy-ip-pool', 'pat-4', 'inpatient', 'adm-1',
    'unit-pool', 'dept-cardio', 'ward-1', null, 'active',
    null, 'inpatient-admission', 'Encounter/enc-ip-1', null, 'actor-doc-a', ts, null,
  )
  insert.run(
    ws, epoch, 'legacy-fu-patient', 'pat-5', 'patient', 'pat-5',
    'followup-nurse', 'dept-cardio', null, 'pr-nurse-1', 'active',
    null, 'discharge-handoff', 'Patient/pat-5', null, 'actor-nurse-1', ts, null,
  )
}

function readCareTeamIndexes(database: ClinMeshDatabase) {
  return z.array(indexSchemaRowSchema).parse(
    database.driver.prepare(`
      SELECT name, sql
      FROM sqlite_schema
      WHERE type = 'index'
        AND tbl_name = 'care_team_assignment'
        AND sql IS NOT NULL
      ORDER BY name ASC
    `).all(),
  )
}

function readAllCareTeamRows(database: ClinMeshDatabase) {
  return z.array(careTeamDbRowSchema).parse(
    database.driver.prepare(
      'SELECT * FROM care_team_assignment ORDER BY assignment_id ASC',
    ).all(),
  )
}

describe('W4-1a care_team_assignment rebuild migration and CHECK constraints', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('rebuilds care_team_assignment with deterministic canonicalStateHash across fresh, upgrade, and backup/restore paths while preserving rows, 6 indexes, and enforcing all constraints', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w4-1a-migration-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const preDir = join(dir, 'pre-0150')
    await mkdir(preDir)
    const preFiles = (await readdir(DRIZZLE_DIR))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < TARGET_MIGRATION)
      .toSorted()
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(preDir, file))))

    // 路径 1：新建库
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (freshDb.driver.open) freshDb.close() })

    const freshApplied = applyMigrations(freshDb)
    expect(freshApplied.applied).toContain(TARGET_MIGRATION)
    expect(freshApplied.schemaVersion).toBe(expectedSchemaVersion())
    expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(freshDb.diagnostics().integrity).toBe('ok')
    expect(freshDb.diagnostics().foreignKeys).toBe(true)

    const freshDdl = tableSqlRowSchema.parse(
      freshDb.driver.prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'care_team_assignment'",
      ).get(),
    ).sql
    expect(freshDdl).toContain('STRICT')
    expect(freshDdl).toContain('diagnostic-closure-open')
    expect(freshDdl).toContain('escalation-pool')

    const freshIndexes = readCareTeamIndexes(freshDb)
    expect(freshIndexes.map(item => item.name)).toEqual([
      'care_team_member_access_idx',
      'care_team_patient_status_idx',
      'care_team_single_active_attending_idx',
      'care_team_single_active_pool_idx',
      'care_team_subject_idx',
      'care_team_unit_pool_idx',
    ])

    seedPre0150CareTeamData(freshDb)
    const freshRows = readAllCareTeamRows(freshDb)
    const freshHash = canonicalStateHash(freshDb)
    freshDb.close()

    // 路径 2：旧库（0150 之前）升级，校验失败回滚、存量行逐列保留、6 个索引定义不变与哈希一致
    const legacyPath = join(dir, 'legacy.sqlite')
    const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (legacyDb.driver.open) legacyDb.close() })
    expect(applyMigrations(legacyDb, preDir).schemaVersion).toBe(preFiles.length)
    seedPre0150CareTeamData(legacyDb)
    const legacyRowsBefore = readAllCareTeamRows(legacyDb)
    const legacyIndexesBefore = readCareTeamIndexes(legacyDb)

    // 注入失败 SQL 验证单事务回滚
    const failingDir = join(dir, 'failing-0150')
    await mkdir(failingDir)
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(failingDir, file))))
    const migrationSql = await readFile(join(DRIZZLE_DIR, TARGET_MIGRATION), 'utf8')
    await writeFile(join(failingDir, TARGET_MIGRATION), `${migrationSql}\nSELECT * FROM nonexistent_w4_1a_table;\n`)
    expect(() => applyMigrations(legacyDb, failingDir)).toThrow(/nonexistent_w4_1a_table/)
    expect(legacyDb.diagnostics().foreignKeys).toBe(true)
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(readAllCareTeamRows(legacyDb)).toEqual(legacyRowsBefore)

    const upgradeResult = applyMigrations(legacyDb)
    expect(upgradeResult).toEqual({
      applied: [TARGET_MIGRATION],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(legacyDb.diagnostics().integrity).toBe('ok')
    expect(legacyDb.diagnostics().foreignKeys).toBe(true)
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(readAllCareTeamRows(legacyDb)).toEqual(legacyRowsBefore)
    expect(readAllCareTeamRows(legacyDb)).toEqual(freshRows)
    expect(readCareTeamIndexes(legacyDb)).toEqual(legacyIndexesBefore)
    expect(readCareTeamIndexes(legacyDb)).toEqual(freshIndexes)
    expect(canonicalStateHash(legacyDb)).toBe(freshHash)

    // 路径 3：备份与恢复
    const backupPath = join(dir, 'backup.sqlite')
    const restoredPath = join(dir, 'restored.sqlite')
    expect(await backupDatabase(legacyDb, backupPath)).toMatchObject({
      canonicalStateHash: freshHash,
      integrity: 'ok',
      schemaVersion: expectedSchemaVersion(),
    })
    legacyDb.close()
    expect(await restoreDatabase({
      authorityDatabasePath: legacyPath,
      backupPath,
      busyTimeoutMs: 5_000,
      destinationPath: restoredPath,
      expectedSchemaVersion: expectedSchemaVersion(),
    })).toMatchObject({
      canonicalStateHash: freshHash,
      integrity: 'ok',
      schemaVersion: expectedSchemaVersion(),
    })
    const restoredDb = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (restoredDb.driver.open) restoredDb.close() })
    expect(restoredDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(restoredDb.diagnostics().integrity).toBe('ok')
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)

    // 直接写库约束正反例测试
    const insertRow = restoredDb.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id, status,
        readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
        assigned_by_actor_id, assigned_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const ws = 'ws-0150'
    const epoch = 'epoch-1'
    const ts = '2026-12-09T10:00:00.000Z'

    // 正例：五个新来源 + escalation-takeover 均按对应主体类别与成员角色写入成功
    insertRow.run(ws, epoch, 'ok-dc-open-att', 'pat-1', 'diagnostic-closure', 'cl-1', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'diagnostic-closure-open', 'Task/cl-1', null, 'actor-doc-a', ts, null)
    insertRow.run(ws, epoch, 'ok-dc-open-pool', 'pat-1', 'diagnostic-closure', 'cl-2', 'unit-pool', 'dept-cardio', null, null, 'active', null, 'diagnostic-closure-open', 'Task/cl-2', null, 'actor-doc-a', ts, null)
    insertRow.run(ws, epoch, 'ok-orphan-claim', 'pat-1', 'diagnostic-closure', 'cl-3', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'orphan-claim', 'Task/cl-3', null, 'actor-doc-a', ts, null)
    insertRow.run(ws, epoch, 'ok-cp-act-att', 'pat-1', 'care-plan', 'cp-1', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'care-plan-activation', 'CarePlan/cp-1', null, 'actor-doc-a', ts, null)
    insertRow.run(ws, epoch, 'ok-cp-act-nurse', 'pat-1', 'care-plan', 'cp-1', 'followup-nurse', 'dept-cardio', null, 'pr-nurse-1', 'active', null, 'care-plan-activation', 'CarePlan/cp-1', null, 'actor-doc-a', ts, null)
    insertRow.run(ws, epoch, 'ok-cp-act-pool', 'pat-1', 'care-plan', 'cp-1', 'unit-pool', 'dept-cardio', null, null, 'active', null, 'care-plan-activation', 'CarePlan/cp-1', null, 'actor-doc-a', ts, null)
    insertRow.run(ws, epoch, 'ok-fu-claim-cp', 'pat-1', 'care-plan', 'cp-2', 'followup-nurse', 'dept-cardio', null, 'pr-nurse-1', 'active', null, 'followup-claim', 'Task/wi-1', null, 'actor-nurse-1', ts, null)
    insertRow.run(ws, epoch, 'ok-fu-claim-dc', 'pat-1', 'diagnostic-closure', 'cl-1', 'followup-nurse', 'dept-cardio', null, 'pr-nurse-1', 'active', null, 'followup-claim', 'Task/wi-2', null, 'actor-nurse-1', ts, null)
    insertRow.run(ws, epoch, 'ok-fu-claim-pat', 'pat-1', 'patient', 'pat-1', 'followup-nurse', 'dept-cardio', null, 'pr-nurse-1', 'active', null, 'followup-claim', 'Task/wi-3', null, 'actor-nurse-1', ts, null)
    insertRow.run(ws, epoch, 'ok-esc-pool-cp', 'pat-1', 'care-plan', 'cp-3', 'unit-pool', 'dept-cardio', null, null, 'active', null, 'escalation-pool', 'Task/wi-4', null, 'actor-doc-a', ts, null)
    insertRow.run(ws, epoch, 'ok-esc-pool-dc', 'pat-1', 'diagnostic-closure', 'cl-4', 'unit-pool', 'dept-cardio', null, null, 'active', null, 'escalation-pool', 'Task/cl-4', null, 'actor-doc-a', ts, null)
    insertRow.run(ws, epoch, 'ok-esc-pool-pat', 'pat-1', 'patient', 'pat-1', 'unit-pool', 'dept-cardio', null, null, 'active', null, 'escalation-pool', 'Patient/pat-1', null, 'actor-doc-a', ts, null)
    insertRow.run(ws, epoch, 'ok-backup-dc', 'pat-1', 'diagnostic-closure', 'cl-1', 'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'escalation-takeover', 'Task/cl-1', null, 'actor-doc-b', ts, null)
    insertRow.run(ws, epoch, 'ok-backup-cp', 'pat-1', 'care-plan', 'cp-1', 'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'escalation-takeover', 'CarePlan/cp-1', null, 'actor-doc-b', ts, null)
    insertRow.run(ws, epoch, 'ok-backup-pat', 'pat-1', 'patient', 'pat-1', 'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'escalation-takeover', 'Patient/pat-1', null, 'actor-doc-b', ts, null)

    // 反例：来源与主体类别或成员角色不匹配
    const invalidCheckCases: Array<readonly [string, ...unknown[]]> = [
      // diagnostic-closure-open 主体或角色不匹配
      ['bad-dc-open-subject', ws, epoch, 'bad-1', 'pat-1', 'care-plan', 'cp-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'diagnostic-closure-open', null, null, 'actor-doc-a', ts, null],
      ['bad-dc-open-role', ws, epoch, 'bad-2', 'pat-1', 'diagnostic-closure', 'cl-9', 'followup-nurse', 'dept-cardio', null, 'pr-nurse-1', 'active', null, 'diagnostic-closure-open', null, null, 'actor-doc-a', ts, null],
      // orphan-claim 主体或角色不匹配
      ['bad-orphan-subject', ws, epoch, 'bad-3', 'pat-1', 'care-plan', 'cp-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'orphan-claim', null, null, 'actor-doc-a', ts, null],
      ['bad-orphan-role', ws, epoch, 'bad-4', 'pat-1', 'diagnostic-closure', 'cl-9', 'unit-pool', 'dept-cardio', null, null, 'active', null, 'orphan-claim', null, null, 'actor-doc-a', ts, null],
      // care-plan-activation 主体或角色不匹配
      ['bad-cp-act-subject', ws, epoch, 'bad-5', 'pat-1', 'diagnostic-closure', 'cl-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'care-plan-activation', null, null, 'actor-doc-a', ts, null],
      ['bad-cp-act-role', ws, epoch, 'bad-6', 'pat-1', 'care-plan', 'cp-9', 'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'care-plan-activation', null, null, 'actor-doc-a', ts, null],
      // followup-claim 主体或角色不匹配
      ['bad-fu-claim-subject', ws, epoch, 'bad-7', 'pat-1', 'outpatient', 'case-9', 'followup-nurse', 'dept-cardio', null, 'pr-nurse-1', 'active', null, 'followup-claim', null, null, 'actor-nurse-1', ts, null],
      ['bad-fu-claim-role', ws, epoch, 'bad-8', 'pat-1', 'care-plan', 'cp-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'followup-claim', null, null, 'actor-doc-a', ts, null],
      // escalation-pool 带病区、指向具体人员或错误主体/角色
      ['bad-esc-pool-location', ws, epoch, 'bad-9', 'pat-1', 'diagnostic-closure', 'cl-9', 'unit-pool', 'dept-cardio', 'ward-1', null, 'active', null, 'escalation-pool', null, null, 'actor-doc-a', ts, null],
      ['bad-esc-pool-person', ws, epoch, 'bad-10', 'pat-1', 'diagnostic-closure', 'cl-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'escalation-pool', null, null, 'actor-doc-a', ts, null],
      ['bad-esc-pool-unit-with-pr', ws, epoch, 'bad-11', 'pat-1', 'diagnostic-closure', 'cl-9', 'unit-pool', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'escalation-pool', null, null, 'actor-doc-a', ts, null],
      ['bad-esc-pool-subject', ws, epoch, 'bad-12', 'pat-1', 'outpatient', 'case-9', 'unit-pool', 'dept-cardio', null, null, 'active', null, 'escalation-pool', null, null, 'actor-doc-a', ts, null],
      // escalation-takeover 角色非 backup-doctor
      ['bad-takeover-role', ws, epoch, 'bad-13', 'pat-1', 'diagnostic-closure', 'cl-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'escalation-takeover', null, null, 'actor-doc-b', ts, null],
      // backup-doctor 写到门诊或住院主体
      ['bad-backup-outpatient', ws, epoch, 'bad-14', 'pat-1', 'outpatient', 'case-9', 'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'escalation-takeover', null, null, 'actor-doc-b', ts, null],
      ['bad-backup-inpatient', ws, epoch, 'bad-15', 'pat-1', 'inpatient', 'adm-9', 'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'external-sync', null, null, 'actor-doc-b', ts, null],
      // 未知来源取值
      ['bad-unknown-source', ws, epoch, 'bad-16', 'pat-1', 'diagnostic-closure', 'cl-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'unknown-source', null, null, 'actor-doc-a', ts, null],
      // 原有约束照常生效：completed 只限主诊、active 与 ended_at、handed-off-readonly 与 readonly_until、manual-transfer 原岗位
      ['bad-completed-backup', ws, epoch, 'bad-17', 'pat-1', 'diagnostic-closure', 'cl-9', 'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'completed', null, 'escalation-takeover', null, null, 'actor-doc-b', ts, ts],
      ['bad-completed-nurse', ws, epoch, 'bad-18', 'pat-1', 'care-plan', 'cp-9', 'followup-nurse', 'dept-cardio', null, 'pr-nurse-1', 'completed', null, 'followup-claim', null, null, 'actor-nurse-1', ts, ts],
      ['bad-active-with-ended', ws, epoch, 'bad-19', 'pat-1', 'diagnostic-closure', 'cl-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'diagnostic-closure-open', null, null, 'actor-doc-a', ts, ts],
      ['bad-ended-without-ended-at', ws, epoch, 'bad-20', 'pat-1', 'diagnostic-closure', 'cl-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'ended', null, 'diagnostic-closure-open', null, null, 'actor-doc-a', ts, null],
      ['bad-transfer-missing-from', ws, epoch, 'bad-21', 'pat-1', 'outpatient', 'case-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'manual-transfer', null, null, 'actor-doc-a', ts, null],
    ]
    for (const [label, ...params] of invalidCheckCases) {
      expect(() => insertRow.run(...params), `expected CHECK failure for ${label}`).toThrow(/CHECK constraint failed/)
    }

    // 原有唯一索引照常生效：单活跃主诊、单活跃单元池
    expect(() => insertRow.run(
      ws, epoch, 'dup-dc-att', 'pat-1', 'diagnostic-closure', 'cl-1',
      'outpatient-attending', 'dept-cardio', null, 'pr-doc-b', 'active',
      null, 'diagnostic-closure-open', null, null, 'actor-doc-b', ts, null,
    )).toThrow(/UNIQUE constraint failed/)
    expect(() => insertRow.run(
      ws, epoch, 'dup-cp-pool', 'pat-1', 'care-plan', 'cp-1',
      'unit-pool', 'dept-cardio', null, null, 'active',
      null, 'escalation-pool', null, null, 'actor-doc-a', ts, null,
    )).toThrow(/UNIQUE constraint failed/)

    expect(restoredDb.driver.pragma('foreign_key_check')).toEqual([])
  })
})

const ORIGIN = 'http://localhost'
const UTC_Z_ISO_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

async function setupW4Runtime(
  cleanups: Array<() => Promise<void> | void>,
  prefix: string,
) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const password = 'W4-1a-Test-Password-2026!'
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: ORIGIN,
    authSecret: 'w4-1a-auth-secret-with-at-least-32-characters',
    cursorSecret: 'w4-1a-cursor-secret-with-at-least-32-characters',
    dataGovernance: {
      catalogDatabasePath: join(dir, 'catalog.sqlite'),
      runtimeDataDir: dir,
      syncOnBoot: false,
    },
    databasePath: join(dir, 'hospital.sqlite'),
    demoPassword: password,
    imagingAssetDirectory: join(dir, 'imaging-assets'),
    imagingCatalogDirectory: join(dir, 'imaging-catalog'),
    migrationMode: 'apply',
    pathologyAssetDirectory: join(dir, 'pathology-assets'),
    pathologyCatalogDirectory: join(dir, 'pathology-catalog'),
    skipStartupExamVerification: true,
    trustedOrigins: [ORIGIN],
  })
  cleanups.push(() => runtime.close())
  return { dir, password, runtime }
}

async function ensureDepartmentOrganization(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  organizationId: string,
  name: string,
): Promise<void> {
  const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
  if (!runtime.fhir.exists(scope, 'Organization', organizationId)) {
    runtime.fhir.create(scope, {
      resourceType: 'Organization',
      id: organizationId,
      active: true,
      name,
      partOf: { reference: 'Organization/organization-clinmesh' },
    })
  }
}

async function createActivatedStaff(input: {
  readonly runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>
  readonly adminCookie: string
  readonly password: string
  readonly displayName: string
  readonly email: string
  readonly roleCode: 'outpatient-doctor' | 'followup-nurse' | 'inpatient-doctor'
  readonly departmentId: string
  readonly wardId?: string | undefined
}) {
  const adminCtx = await input.runtime.identity.resolveSessionContext(
    new Headers({ cookie: input.adminCookie }),
  )
  const createRes = await input.runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: input.adminCookie,
      'idempotency-key': `w4-1a-staff-${randomUUID()}`,
      origin: ORIGIN,
      [PRACTITIONER_ROLE_HEADER]: adminCtx.actor.practitionerRoleId!,
    },
    body: JSON.stringify({
      input: {
        displayName: input.displayName,
        email: input.email,
        roleAssignments: [
          {
            departmentId: input.departmentId,
            roleCode: input.roleCode,
            ...(input.wardId === undefined ? {} : { wardId: input.wardId }),
          },
        ],
      },
    }),
  })
  expect(createRes.status, await createRes.clone().text()).toBe(200)
  const created = createStaffAccountResponseSchema.parse(await createRes.json()).data
  const activateRes = await input.runtime.app.request('/api/auth/staff-activation/complete', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
    },
    body: JSON.stringify({
      activationCode: created.activationCode!,
      password: input.password,
    }),
  })
  expect(activateRes.status, await activateRes.clone().text()).toBe(200)
  staffActivationCompleteResponseSchema.parse(await activateRes.json())
  const cookie = await signIn(input.runtime, input.email, input.password)
  const session = await input.runtime.identity.resolveSessionContext(
    new Headers({ cookie }),
  )
  return {
    actor: session.actor,
    cookie,
    practitionerRoleId: created.roles[0]!.practitionerRoleId,
    departmentId: created.roles[0]!.departmentId,
  }
}

async function createSyntheticPatient(input: {
  readonly runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>
  readonly registrarCookie: string
  readonly name: string
}) {
  const res = await input.runtime.app.request('/api/his/v1/patients', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: input.registrarCookie,
      'idempotency-key': `w4-1a-pat-${randomUUID()}`,
      origin: ORIGIN,
    },
    body: JSON.stringify({
      expectedVersions: {},
      input: {
        address: '北京市海淀区模拟路 1 号',
        birthDate: '1980-05-12',
        gender: 'male',
        identifier: `W41A-${randomUUID().slice(0, 8)}`,
        name: input.name,
      },
    }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  return createPatientResponseSchema.parse(await res.json()).data.patient
}

async function advanceBusinessClock(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  adminCookie: string,
  targetVirtualTime: string,
): Promise<void> {
  const current = z.object({
    scenarioRunId: z.string(),
    virtualTime: z.string(),
  }).parse(
    await (await runtime.app.request('/api/sim/v1/scenario-runs/current', {
      headers: { cookie: adminCookie },
    })).json(),
  )
  const res = await runtime.app.request(
    `/api/sim/v1/scenario-runs/${current.scenarioRunId}/actions/advance-time`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `w4-1a-clock-${randomUUID()}`,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          expectedVirtualTime: current.virtualTime,
          targetVirtualTime,
        },
      }),
    },
  )
  expect(res.status, await res.clone().text()).toBe(200)
}

describe('W4-1a CareTeamWritePort longitudinal write capabilities', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('writes longitudinal attending, followup nurse, unit pool, backup takeover, restores attending (or conflicts), and closes subjects in business transactions with UTC Z business clock timestamps', async () => {
    const { password, runtime } = await setupW4Runtime(cleanups, 'clinmesh-w4-1a-write-port-')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    await ensureDepartmentOrganization(runtime, 'dept-cardiology', '心内科')
    await ensureDepartmentOrganization(runtime, 'dept-endocrinology', '内分泌科')

    const doctorA = await createActivatedStaff({
      runtime,
      adminCookie,
      password,
      displayName: '心内责任医生甲',
      email: `w41a-doc-a-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      roleCode: 'outpatient-doctor',
      departmentId: 'dept-cardiology',
    })
    const doctorB = await createActivatedStaff({
      runtime,
      adminCookie,
      password,
      displayName: '心内备班医生乙',
      email: `w41a-doc-b-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      roleCode: 'outpatient-doctor',
      departmentId: 'dept-cardiology',
    })
    const nurseA = await createFollowupNurseAccountFixture(runtime, {
      adminCookie,
      departmentId: 'dept-cardiology',
      suffix: `w41a-write-${randomUUID().slice(0, 6)}`,
    })
    const nurseActor = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: nurseA.cookie }),
    )).actor
    const patient = await createSyntheticPatient({
      runtime,
      registrarCookie,
      name: '纵向写入测试患者',
    })

    const writePort = runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)

    // 推进业务时钟为带偏移的时间，验证写入端口自动落库为 UTC Z 格式
    await advanceBusinessClock(runtime, adminCookie, '2026-08-25T10:30:00+08:00')
    const expectedT1Utc = '2026-08-25T02:30:00.000Z'

    // 1-4. 在同一业务事务内写入：闭环主诊、孤儿认领主诊、计划主诊、随访护士（计划生效 & 认领）、纵向单元池（闭环/计划/升级入池）、备班接手
    let closureAttending!: ReturnType<typeof writePort.recordLongitudinalAttending>
    let orphanAttending!: ReturnType<typeof writePort.recordLongitudinalAttending>
    let carePlanAttending!: ReturnType<typeof writePort.recordLongitudinalAttending>
    let planNurse!: ReturnType<typeof writePort.recordFollowupNurse>
    let claimedNurse!: ReturnType<typeof writePort.recordFollowupNurse>
    let closurePool!: ReturnType<typeof writePort.recordLongitudinalUnitPool>
    let carePlanPool!: ReturnType<typeof writePort.recordLongitudinalUnitPool>
    let patientEscalationPool!: ReturnType<typeof writePort.recordLongitudinalUnitPool>
    let backupClosure!: ReturnType<typeof writePort.recordBackupDoctorTakeover>
    let backupPatient!: ReturnType<typeof writePort.recordBackupDoctorTakeover>

    runtime.database.driver.exec('BEGIN IMMEDIATE')
    try {
      closureAttending = writePort.recordLongitudinalAttending(doctorA.actor, {
        subjectKind: 'diagnostic-closure',
        subjectId: 'closure-w1',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        practitionerRoleId: doctorA.practitionerRoleId,
        sourceKind: 'diagnostic-closure-open',
        sourceReference: 'Task/closure-w1',
      })
      // 同一主诊幂等重放返回原记录
      expect(writePort.recordLongitudinalAttending(doctorA.actor, {
        subjectKind: 'diagnostic-closure',
        subjectId: 'closure-w1',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        practitionerRoleId: doctorA.practitionerRoleId,
        sourceKind: 'diagnostic-closure-open',
        sourceReference: 'Task/closure-w1',
      })).toEqual(closureAttending)
      // 已有生效主诊时写入不同主诊报冲突
      expect(() => writePort.recordLongitudinalAttending(doctorB.actor, {
        subjectKind: 'diagnostic-closure',
        subjectId: 'closure-w1',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        practitionerRoleId: doctorB.practitionerRoleId,
        sourceKind: 'orphan-claim',
      })).toThrow(IdentityError)

      orphanAttending = writePort.recordLongitudinalAttending(doctorB.actor, {
        subjectKind: 'diagnostic-closure',
        subjectId: 'closure-orphan-1',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        practitionerRoleId: doctorB.practitionerRoleId,
        sourceKind: 'orphan-claim',
        sourceReference: 'DiagnosticReport/ext-1',
      })

      carePlanAttending = writePort.recordLongitudinalAttending(doctorA.actor, {
        subjectKind: 'care-plan',
        subjectId: 'plan-w1',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        practitionerRoleId: doctorA.practitionerRoleId,
        sourceKind: 'care-plan-activation',
        sourceReference: 'CarePlan/plan-w1',
      })

      planNurse = writePort.recordFollowupNurse(doctorA.actor, {
        subjectKind: 'care-plan',
        subjectId: 'plan-w1',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        practitionerRoleId: nurseA.practitionerRoleId,
        sourceKind: 'care-plan-activation',
        sourceReference: 'CarePlan/plan-w1',
      })
      claimedNurse = writePort.recordFollowupNurse(nurseActor, {
        subjectKind: 'diagnostic-closure',
        subjectId: 'closure-w1',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        practitionerRoleId: nurseA.practitionerRoleId,
        sourceKind: 'followup-claim',
        sourceReference: 'Task/work-item-1',
      })

      closurePool = writePort.recordLongitudinalUnitPool(doctorA.actor, {
        subjectKind: 'diagnostic-closure',
        subjectId: 'closure-w1',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        sourceKind: 'diagnostic-closure-open',
        sourceReference: 'Task/closure-w1',
      })
      carePlanPool = writePort.recordLongitudinalUnitPool(doctorA.actor, {
        subjectKind: 'care-plan',
        subjectId: 'plan-w1',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        sourceKind: 'care-plan-activation',
        sourceReference: 'CarePlan/plan-w1',
      })
      patientEscalationPool = writePort.recordLongitudinalUnitPool(doctorA.actor, {
        subjectKind: 'patient',
        subjectId: patient.id,
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        sourceKind: 'escalation-pool',
        sourceReference: 'Task/escalation-1',
      })

      // 备班接手不改变原责任医生记录
      backupClosure = writePort.recordBackupDoctorTakeover(doctorB.actor, {
        subjectKind: 'diagnostic-closure',
        subjectId: 'closure-w1',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        practitionerRoleId: doctorB.practitionerRoleId,
        sourceReference: 'Task/escalation-closure-w1',
      })
      backupPatient = writePort.recordBackupDoctorTakeover(doctorB.actor, {
        subjectKind: 'patient',
        subjectId: patient.id,
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        practitionerRoleId: doctorB.practitionerRoleId,
        sourceReference: 'Task/escalation-patient-1',
      })
      runtime.database.driver.exec('COMMIT')
    } catch (error) {
      if (runtime.database.driver.inTransaction) runtime.database.driver.exec('ROLLBACK')
      throw error
    }

    expect(closureAttending).toMatchObject({
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-w1',
      teamRole: 'outpatient-attending',
      practitionerRoleId: doctorA.practitionerRoleId,
      locationId: null,
      status: 'active',
      sourceKind: 'diagnostic-closure-open',
      assignedAt: expectedT1Utc,
      endedAt: null,
    })
    expect(closureAttending.assignedAt).toMatch(UTC_Z_ISO_REGEX)
    expect(orphanAttending).toMatchObject({
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-orphan-1',
      teamRole: 'outpatient-attending',
      sourceKind: 'orphan-claim',
      status: 'active',
      assignedAt: expectedT1Utc,
    })
    expect(carePlanAttending).toMatchObject({
      subjectKind: 'care-plan',
      subjectId: 'plan-w1',
      teamRole: 'outpatient-attending',
      sourceKind: 'care-plan-activation',
      status: 'active',
      assignedAt: expectedT1Utc,
    })
    expect(planNurse).toMatchObject({
      subjectKind: 'care-plan',
      subjectId: 'plan-w1',
      teamRole: 'followup-nurse',
      practitionerRoleId: nurseA.practitionerRoleId,
      sourceKind: 'care-plan-activation',
      status: 'active',
      assignedAt: expectedT1Utc,
    })
    expect(claimedNurse).toMatchObject({
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-w1',
      teamRole: 'followup-nurse',
      practitionerRoleId: nurseA.practitionerRoleId,
      sourceKind: 'followup-claim',
      status: 'active',
      assignedAt: expectedT1Utc,
    })
    expect(closurePool).toMatchObject({
      subjectKind: 'diagnostic-closure',
      teamRole: 'unit-pool',
      practitionerRoleId: null,
      locationId: null,
      sourceKind: 'diagnostic-closure-open',
      status: 'active',
      assignedAt: expectedT1Utc,
    })
    expect(carePlanPool).toMatchObject({
      subjectKind: 'care-plan',
      teamRole: 'unit-pool',
      practitionerRoleId: null,
      locationId: null,
      sourceKind: 'care-plan-activation',
      status: 'active',
      assignedAt: expectedT1Utc,
    })
    expect(patientEscalationPool).toMatchObject({
      subjectKind: 'patient',
      subjectId: patient.id,
      teamRole: 'unit-pool',
      practitionerRoleId: null,
      locationId: null,
      sourceKind: 'escalation-pool',
      status: 'active',
      assignedAt: expectedT1Utc,
    })
    expect(backupClosure).toMatchObject({
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-w1',
      teamRole: 'backup-doctor',
      practitionerRoleId: doctorB.practitionerRoleId,
      sourceKind: 'escalation-takeover',
      status: 'active',
      assignedAt: expectedT1Utc,
    })
    expect(backupPatient).toMatchObject({
      subjectKind: 'patient',
      subjectId: patient.id,
      teamRole: 'backup-doctor',
      practitionerRoleId: doctorB.practitionerRoleId,
      sourceKind: 'escalation-takeover',
      status: 'active',
      assignedAt: expectedT1Utc,
    })

    // 5. 已有生效主诊时，restoreLongitudinalAttending 报 409 CARE_TEAM_ASSIGNMENT_CONFLICT 且不新建记录
    let restoreConflictError: unknown
    try {
      writePort.restoreLongitudinalAttending(doctorA.actor, {
        subjectKind: 'diagnostic-closure',
        subjectId: 'closure-w1',
      })
    } catch (error) {
      restoreConflictError = error
    }
    expect(restoreConflictError).toBeInstanceOf(IdentityError)
    expect((restoreConflictError as IdentityError).code).toBe('CARE_TEAM_ASSIGNMENT_CONFLICT')
    expect((restoreConflictError as IdentityError).status).toBe(409)

    // 6. 结束纵向主体：主诊转为 completed（保留只读），其余成员（backup-doctor、followup-nurse）与 unit-pool 转为 ended
    await advanceBusinessClock(runtime, adminCookie, '2026-08-26T16:00:00+08:00')
    const expectedT2Utc = '2026-08-26T08:00:00.000Z'

    const closedClosure = writePort.closeLongitudinalSubject(doctorA.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-w1',
    })
    expect(closedClosure.completedAttendings).toHaveLength(1)
    expect(closedClosure.completedAttendings[0]).toMatchObject({
      assignmentId: closureAttending.assignmentId,
      teamRole: 'outpatient-attending',
      status: 'completed',
      endedAt: expectedT2Utc,
    })
    expect(closedClosure.endedAssignments.map(a => a.assignmentId).toSorted()).toEqual(
      [claimedNurse.assignmentId, closurePool.assignmentId, backupClosure.assignmentId].toSorted(),
    )
    for (const ended of closedClosure.endedAssignments) {
      expect(ended.status).toBe('ended')
      expect(ended.endedAt).toBe(expectedT2Utc)
    }

    // 重复关闭幂等返回空
    expect(writePort.closeLongitudinalSubject(doctorA.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-w1',
    })).toEqual({
      completedAttendings: [],
      endedAssignments: [],
    })

    // 7. 恢复主诊：将最近一条已完成（或已结束）主诊原位恢复为 active，不新建第二条
    const countBeforeRestore = (runtime.database.driver.prepare(
      "SELECT COUNT(*) AS total FROM care_team_assignment WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND subject_kind = 'diagnostic-closure' AND subject_id = 'closure-w1' AND team_role = 'outpatient-attending'",
    ).get() as { total: number }).total
    expect(countBeforeRestore).toBe(1)

    const restored = writePort.restoreLongitudinalAttending(doctorA.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-w1',
    })
    expect(restored).toMatchObject({
      assignmentId: closureAttending.assignmentId,
      teamRole: 'outpatient-attending',
      practitionerRoleId: doctorA.practitionerRoleId,
      status: 'active',
      endedAt: null,
      readonlyUntil: null,
    })
    const countAfterRestore = (runtime.database.driver.prepare(
      "SELECT COUNT(*) AS total FROM care_team_assignment WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND subject_kind = 'diagnostic-closure' AND subject_id = 'closure-w1' AND team_role = 'outpatient-attending'",
    ).get() as { total: number }).total
    expect(countAfterRestore).toBe(1)

    // 无历史主诊记录的主体返回 undefined
    expect(writePort.restoreLongitudinalAttending(doctorA.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-nonexistent',
    })).toBeUndefined()

    // 验证当存在多条历史已完成/已结束主诊时，只恢复最近一条（ended_at 最大）
    runtime.database.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id, status,
        readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
        assigned_by_actor_id, assigned_at, ended_at
      ) VALUES
        ('workspace-demo', 'epoch-1', 'hist-att-older', ?, 'care-plan', 'plan-multi-hist',
         'outpatient-attending', 'dept-cardiology', NULL, ?, 'ended',
         NULL, 'care-plan-activation', NULL, NULL, ?, '2026-08-24T01:00:00.000Z', '2026-08-24T05:00:00.000Z'),
        ('workspace-demo', 'epoch-1', 'hist-att-newer', ?, 'care-plan', 'plan-multi-hist',
         'outpatient-attending', 'dept-cardiology', NULL, ?, 'completed',
         NULL, 'care-plan-activation', NULL, NULL, ?, '2026-08-24T06:00:00.000Z', '2026-08-25T05:00:00.000Z')
    `).run(
      patient.id, doctorA.practitionerRoleId, doctorA.actor.actorId,
      patient.id, doctorB.practitionerRoleId, doctorB.actor.actorId,
    )
    const restoredLatest = writePort.restoreLongitudinalAttending(doctorA.actor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-multi-hist',
    })
    expect(restoredLatest).toMatchObject({
      assignmentId: 'hist-att-newer',
      practitionerRoleId: doctorB.practitionerRoleId,
      status: 'active',
      endedAt: null,
    })
    const olderRow = runtime.database.driver.prepare(
      "SELECT status FROM care_team_assignment WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND assignment_id = 'hist-att-older'",
    ).get() as { status: string }
    expect(olderRow.status).toBe('ended')
  })
})

describe('W4-1a AccessJudgmentPort: backup-doctor personal layer, longitudinal unit pools, and care-team.list', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('grants active backup-doctor read/write on taken-over longitudinal subjects and patient read without affecting attending, and revokes access once ended', async () => {
    const { password, runtime } = await setupW4Runtime(cleanups, 'clinmesh-w4-1a-backup-access-')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    await ensureDepartmentOrganization(runtime, 'dept-cardiology', '心内科')
    await ensureDepartmentOrganization(runtime, 'dept-endocrinology', '内分泌科')

    const attendingDoc = await createActivatedStaff({
      runtime,
      adminCookie,
      password,
      displayName: '心内原责任医生',
      email: `w41a-att-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      roleCode: 'outpatient-doctor',
      departmentId: 'dept-cardiology',
    })
    // 备班医生故意放在不同科室，确保其访问完全来自个人责任层的 backup-doctor 记录而非科室单元池
    const backupDoc = await createActivatedStaff({
      runtime,
      adminCookie,
      password,
      displayName: '跨科备班医生',
      email: `w41a-bak-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      roleCode: 'outpatient-doctor',
      departmentId: 'dept-endocrinology',
    })
    const patient = await createSyntheticPatient({
      runtime,
      registrarCookie,
      name: '备班接手访问测试患者',
    })

    const writePort = runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
    const accessJudgment = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)

    writePort.recordLongitudinalAttending(attendingDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-bak-1',
      patientId: patient.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: attendingDoc.practitionerRoleId,
      sourceKind: 'diagnostic-closure-open',
      sourceReference: 'Task/closure-bak-1',
    })
    writePort.recordLongitudinalAttending(attendingDoc.actor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-bak-other',
      patientId: patient.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: attendingDoc.practitionerRoleId,
      sourceKind: 'care-plan-activation',
      sourceReference: 'CarePlan/plan-bak-other',
    })

    // 接手前：备班医生无权访问闭环、计划或患者
    expect(accessJudgment.evaluateSubjectAccess(backupDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-bak-1',
      patientId: patient.id,
    })).toEqual({
      canRead: false,
      canWrite: false,
      canClaim: false,
      handoffReadonly: false,
      source: 'denied',
    })
    expect(accessJudgment.evaluatePatientAccess(backupDoc.actor, patient.id)).toEqual({
      canRead: false,
      canWrite: false,
      source: 'denied',
    })
    expect((await runtime.app.request(
      '/api/his/v1/care-team/assignments?subjectKind=diagnostic-closure&subjectId=closure-bak-1',
      { headers: { cookie: backupDoc.cookie } },
    )).status).toBe(403)

    // 备班接手闭环
    writePort.recordBackupDoctorTakeover(backupDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-bak-1',
      patientId: patient.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: backupDoc.practitionerRoleId,
      sourceReference: 'Task/esc-1',
    })

    // 生效期间：备班医生可读写对应闭环、读取该患者与照护团队列表，但不可访问未接手的同患者另一计划
    expect(accessJudgment.evaluateSubjectAccess(backupDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-bak-1',
      patientId: patient.id,
    })).toEqual({
      canRead: true,
      canWrite: true,
      canClaim: false,
      handoffReadonly: false,
      source: 'personal-responsibility',
    })
    expect(accessJudgment.evaluatePatientAccess(backupDoc.actor, patient.id).canRead).toBe(true)
    expect(accessJudgment.evaluatePatientAccess(backupDoc.actor, patient.id).source).toBe('personal-responsibility')
    expect((await runtime.app.request(
      `/api/his/v1/patients/${patient.id}/clinical-fact-ledger`,
      { headers: { cookie: backupDoc.cookie } },
    )).status).toBe(200)
    expect(accessJudgment.evaluateSubjectAccess(backupDoc.actor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-bak-other',
      patientId: patient.id,
    })).toEqual({
      canRead: false,
      canWrite: false,
      canClaim: false,
      handoffReadonly: false,
      source: 'denied',
    })

    const listResBackup = await runtime.app.request(
      '/api/his/v1/care-team/assignments?subjectKind=diagnostic-closure&subjectId=closure-bak-1',
      { headers: { cookie: backupDoc.cookie } },
    )
    expect(listResBackup.status).toBe(200)
    const listBackup = listCareTeamAssignmentsResponseSchema.parse(await listResBackup.json())
    expect(listBackup.assignments.map(a => `${a.teamRole}:${a.sourceKind}`).toSorted()).toEqual([
      'backup-doctor:escalation-takeover',
      'outpatient-attending:diagnostic-closure-open',
    ])

    // 原责任医生访问不受影响
    expect(accessJudgment.evaluateSubjectAccess(attendingDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-bak-1',
      patientId: patient.id,
    })).toEqual({
      canRead: true,
      canWrite: true,
      canClaim: false,
      handoffReadonly: false,
      source: 'personal-responsibility',
    })

    // 结束闭环后：备班记录为 ended -> 备班医生失去主体与患者访问；原主诊为 completed -> 保留只读
    writePort.closeLongitudinalSubject(attendingDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-bak-1',
    })
    expect(accessJudgment.evaluateSubjectAccess(backupDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-bak-1',
      patientId: patient.id,
    })).toEqual({
      canRead: false,
      canWrite: false,
      canClaim: false,
      handoffReadonly: false,
      source: 'denied',
    })
    expect(accessJudgment.evaluatePatientAccess(backupDoc.actor, patient.id)).toEqual({
      canRead: false,
      canWrite: false,
      source: 'denied',
    })
    const deniedAfterEnd = await runtime.app.request(
      '/api/his/v1/care-team/assignments?subjectKind=diagnostic-closure&subjectId=closure-bak-1',
      { headers: { cookie: backupDoc.cookie } },
    )
    expect(deniedAfterEnd.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedAfterEnd.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    expect((await runtime.app.request(
      `/api/his/v1/patients/${patient.id}/clinical-fact-ledger`,
      { headers: { cookie: backupDoc.cookie } },
    )).status).toBe(403)

    expect(accessJudgment.evaluateSubjectAccess(attendingDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-bak-1',
      patientId: patient.id,
    })).toEqual({
      canRead: true,
      canWrite: false,
      canClaim: false,
      handoffReadonly: false,
      source: 'personal-responsibility',
    })
  })

  it('enforces longitudinal unit pool rules for same-dept, hospital-root, other-dept, inpatient, followup-nurse isolation, and administrator denial', async () => {
    const { password, runtime } = await setupW4Runtime(cleanups, 'clinmesh-w4-1a-pool-access-')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const inpatientDocCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', password)
    const wardNurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', password)
    await ensureDepartmentOrganization(runtime, 'dept-cardiology', '心内科')
    await ensureDepartmentOrganization(runtime, 'dept-endocrinology', '内分泌科')

    const adminActor = (await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))).actor
    const inpatientDocActor = (await runtime.identity.resolveSessionContext(new Headers({ cookie: inpatientDocCookie }))).actor
    const wardNurseActor = (await runtime.identity.resolveSessionContext(new Headers({ cookie: wardNurseCookie }))).actor

    const cardioDoctor = await createActivatedStaff({
      runtime,
      adminCookie,
      password,
      displayName: '心内门诊医生',
      email: `w41a-cardio-doc-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      roleCode: 'outpatient-doctor',
      departmentId: 'dept-cardiology',
    })
    const endoDoctor = await createActivatedStaff({
      runtime,
      adminCookie,
      password,
      displayName: '内分泌门诊医生',
      email: `w41a-endo-doc-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      roleCode: 'outpatient-doctor',
      departmentId: 'dept-endocrinology',
    })
    const rootDoctor = await createActivatedStaff({
      runtime,
      adminCookie,
      password,
      displayName: '全院本级门诊医生',
      email: `w41a-root-doc-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      roleCode: 'outpatient-doctor',
      departmentId: 'organization-clinmesh',
    })
    const cardioNurse = await createFollowupNurseAccountFixture(runtime, {
      adminCookie,
      departmentId: 'dept-cardiology',
      suffix: `w41a-cardio-fu-${randomUUID().slice(0, 6)}`,
    })
    const cardioNurseActor = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: cardioNurse.cookie }),
    )).actor
    const endoNurse = await createFollowupNurseAccountFixture(runtime, {
      adminCookie,
      departmentId: 'dept-endocrinology',
      suffix: `w41a-endo-fu-${randomUUID().slice(0, 6)}`,
    })
    const endoNurseActor = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: endoNurse.cookie }),
    )).actor
    const rootNurse = await createFollowupNurseAccountFixture(runtime, {
      adminCookie,
      departmentId: 'organization-clinmesh',
      suffix: `w41a-root-fu-${randomUUID().slice(0, 6)}`,
    })
    const rootNurseActor = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: rootNurse.cookie }),
    )).actor

    const patientClosure = await createSyntheticPatient({
      runtime,
      registrarCookie,
      name: '闭环单元池患者',
    })
    const patientPlan = await createSyntheticPatient({
      runtime,
      registrarCookie,
      name: '计划单元池患者',
    })
    const patientEscalation = await createSyntheticPatient({
      runtime,
      registrarCookie,
      name: '患者主体升级池患者',
    })

    const writePort = runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
    const accessJudgment = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)

    // 写入心内科三类纵向单元池 + 一条门诊单元池和住院单元池用于核验随访护士隔离
    writePort.recordLongitudinalUnitPool(cardioDoctor.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-pool-1',
      patientId: patientClosure.id,
      organizationId: 'dept-cardiology',
      sourceKind: 'diagnostic-closure-open',
      sourceReference: 'Task/closure-pool-1',
    })
    writePort.recordLongitudinalUnitPool(cardioDoctor.actor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-pool-1',
      patientId: patientPlan.id,
      organizationId: 'dept-cardiology',
      sourceKind: 'care-plan-activation',
      sourceReference: 'CarePlan/plan-pool-1',
    })
    writePort.recordLongitudinalUnitPool(cardioDoctor.actor, {
      subjectKind: 'patient',
      subjectId: patientEscalation.id,
      patientId: patientEscalation.id,
      organizationId: 'dept-cardiology',
      sourceKind: 'escalation-pool',
      sourceReference: 'Task/esc-pool-1',
    })
    writePort.recordOutpatientUnitPool(cardioDoctor.actor, {
      caseId: 'case-op-isolated',
      patientId: patientPlan.id,
      departmentId: 'dept-cardiology',
      sourceKind: 'registration',
      sourceReference: 'Appointment/reg-isolated',
      assignedAt: '2026-08-24T01:00:00.000Z',
    })
    writePort.recordInpatientAdmissionPool(inpatientDocActor, {
      admissionId: 'adm-ip-isolated',
      patientId: patientPlan.id,
      organizationId: 'dept-cardiology',
      wardId: 'ward-cardio-1',
      sourceReference: 'Encounter/enc-ip-isolated',
      assignedAt: '2026-08-24T01:00:00.000Z',
    })

    const longitudinalTargets = [
      { subjectKind: 'diagnostic-closure' as const, subjectId: 'closure-pool-1', patientId: patientClosure.id, expectedSource: 'diagnostic-closure-open' },
      { subjectKind: 'care-plan' as const, subjectId: 'plan-pool-1', patientId: patientPlan.id, expectedSource: 'care-plan-activation' },
      { subjectKind: 'patient' as const, subjectId: patientEscalation.id, patientId: patientEscalation.id, expectedSource: 'escalation-pool' },
    ]

    // 1. 同科室与医院本级的门诊医生与随访护士：均可读、可认领、不可写，且获患者级只读，care-team.list 200 返回新来源取值
    for (const staff of [
      { label: 'cardioDoctor', actor: cardioDoctor.actor, cookie: cardioDoctor.cookie },
      { label: 'cardioNurse', actor: cardioNurseActor, cookie: cardioNurse.cookie },
      { label: 'rootDoctor', actor: rootDoctor.actor, cookie: rootDoctor.cookie },
      { label: 'rootNurse', actor: rootNurseActor, cookie: rootNurse.cookie },
    ]) {
      for (const target of longitudinalTargets) {
        expect(
          accessJudgment.evaluateSubjectAccess(staff.actor, target),
          `${staff.label} on ${target.subjectKind}`,
        ).toEqual({
          canRead: true,
          canWrite: false,
          canClaim: true,
          handoffReadonly: false,
          source: 'unit-pool',
        })
        expect(accessJudgment.assertSubjectRead(staff.actor, target).canRead).toBe(true)
        expect(accessJudgment.assertSubjectClaimOrWrite(staff.actor, target).canClaim).toBe(true)
        expect(() => accessJudgment.assertSubjectWrite(staff.actor, target)).toThrow(IdentityError)

        expect(
          accessJudgment.evaluatePatientAccess(staff.actor, target.patientId),
          `${staff.label} patient access on ${target.subjectKind}`,
        ).toEqual({
          canRead: true,
          canWrite: false,
          source: 'unit-pool',
        })

        const listRes = await runtime.app.request(
          `/api/his/v1/care-team/assignments?subjectKind=${target.subjectKind}&subjectId=${target.subjectId}`,
          { headers: { cookie: staff.cookie } },
        )
        expect(listRes.status, `${staff.label} care-team.list ${target.subjectKind}`).toBe(200)
        const parsed = listCareTeamAssignmentsResponseSchema.parse(await listRes.json())
        expect(parsed.assignments.map(a => a.sourceKind)).toEqual([target.expectedSource])
      }
    }

    // 2. 其他科室门诊医生与随访护士、住院医生、病区护士、管理员：均被拒（业务接口 403 ROLE_NOT_ALLOWED）
    for (const deniedStaff of [
      { label: 'endoDoctor', actor: endoDoctor.actor, cookie: endoDoctor.cookie },
      { label: 'endoNurse', actor: endoNurseActor, cookie: endoNurse.cookie },
      { label: 'inpatientDoc', actor: inpatientDocActor, cookie: inpatientDocCookie },
      { label: 'wardNurse', actor: wardNurseActor, cookie: wardNurseCookie },
      { label: 'administrator', actor: adminActor, cookie: adminCookie },
    ]) {
      for (const target of longitudinalTargets) {
        expect(
          accessJudgment.evaluateSubjectAccess(deniedStaff.actor, target),
          `${deniedStaff.label} denied on ${target.subjectKind}`,
        ).toEqual({
          canRead: false,
          canWrite: false,
          canClaim: false,
          handoffReadonly: false,
          source: 'denied',
        })
        expect(accessJudgment.evaluatePatientAccess(deniedStaff.actor, target.patientId)).toEqual({
          canRead: false,
          canWrite: false,
          source: 'denied',
        })
        const res = await runtime.app.request(
          `/api/his/v1/care-team/assignments?subjectKind=${target.subjectKind}&subjectId=${target.subjectId}`,
          { headers: { cookie: deniedStaff.cookie } },
        )
        expect(res.status, `${deniedStaff.label} care-team.list denied`).toBe(403)
        expect(apiErrorSchema.parse(await res.json()).error.code).toBe('ROLE_NOT_ALLOWED')
      }
    }

    // 3. 随访护士（同科与医院本级）访问门诊病例与住院记录仍被拒
    for (const nurse of [
      { label: 'cardioNurse', actor: cardioNurseActor, cookie: cardioNurse.cookie },
      { label: 'rootNurse', actor: rootNurseActor, cookie: rootNurse.cookie },
    ]) {
      expect(accessJudgment.evaluateSubjectAccess(nurse.actor, {
        subjectKind: 'outpatient',
        subjectId: 'case-op-isolated',
        patientId: patientPlan.id,
      }), `${nurse.label} denied on outpatient`).toEqual({
        canRead: false,
        canWrite: false,
        canClaim: false,
        handoffReadonly: false,
        source: 'denied',
      })
      expect(accessJudgment.evaluateSubjectAccess(nurse.actor, {
        subjectKind: 'inpatient',
        subjectId: 'adm-ip-isolated',
        patientId: patientPlan.id,
      }), `${nurse.label} denied on inpatient`).toEqual({
        canRead: false,
        canWrite: false,
        canClaim: false,
        handoffReadonly: false,
        source: 'denied',
      })
      expect((await runtime.app.request(
        '/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=case-op-isolated',
        { headers: { cookie: nurse.cookie } },
      )).status).toBe(403)
      expect((await runtime.app.request(
        '/api/his/v1/care-team/assignments?subjectKind=inpatient&subjectId=adm-ip-isolated',
        { headers: { cookie: nurse.cookie } },
      )).status).toBe(403)
    }

    // 4. 认领成为个人成员后获得写权限
    writePort.recordLongitudinalAttending(cardioDoctor.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-pool-1',
      patientId: patientClosure.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: cardioDoctor.practitionerRoleId,
      sourceKind: 'orphan-claim',
      sourceReference: 'Task/closure-pool-1',
    })
    writePort.recordFollowupNurse(cardioNurseActor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-pool-1',
      patientId: patientPlan.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: cardioNurse.practitionerRoleId,
      sourceKind: 'followup-claim',
      sourceReference: 'Task/wi-claim-1',
    })
    expect(accessJudgment.evaluateSubjectAccess(cardioDoctor.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-pool-1',
      patientId: patientClosure.id,
    })).toEqual({
      canRead: true,
      canWrite: true,
      canClaim: false,
      handoffReadonly: false,
      source: 'personal-responsibility',
    })
    expect(accessJudgment.evaluateSubjectAccess(cardioNurseActor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-pool-1',
      patientId: patientPlan.id,
    })).toEqual({
      canRead: true,
      canWrite: true,
      canClaim: false,
      handoffReadonly: false,
      source: 'personal-responsibility',
    })
  })
})

describe('W4-1a SQL pushdown predicates and EXPLAIN QUERY PLAN assertions', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('pushes down backup-doctor and longitudinal unit pools in subject/patient SQL predicates with accurate totals and index-backed query plans', async () => {
    const { password, runtime } = await setupW4Runtime(cleanups, 'clinmesh-w4-1a-sql-pushdown-')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const inpatientDocCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', password)
    await ensureDepartmentOrganization(runtime, 'dept-cardiology', '心内科')
    await ensureDepartmentOrganization(runtime, 'dept-endocrinology', '内分泌科')

    const adminActor = (await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))).actor
    const inpatientDocActor = (await runtime.identity.resolveSessionContext(new Headers({ cookie: inpatientDocCookie }))).actor

    const cardioDoc = await createActivatedStaff({
      runtime,
      adminCookie,
      password,
      displayName: '下推心内医生',
      email: `w41a-sql-cardio-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      roleCode: 'outpatient-doctor',
      departmentId: 'dept-cardiology',
    })
    const endoBackupDoc = await createActivatedStaff({
      runtime,
      adminCookie,
      password,
      displayName: '下推内分泌备班医生',
      email: `w41a-sql-endo-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      roleCode: 'outpatient-doctor',
      departmentId: 'dept-endocrinology',
    })
    const rootDoc = await createActivatedStaff({
      runtime,
      adminCookie,
      password,
      displayName: '下推本级门诊医生',
      email: `w41a-sql-root-doc-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      roleCode: 'outpatient-doctor',
      departmentId: 'organization-clinmesh',
    })
    const cardioNurse = await createFollowupNurseAccountFixture(runtime, {
      adminCookie,
      departmentId: 'dept-cardiology',
      suffix: `w41a-sql-cardio-fu-${randomUUID().slice(0, 6)}`,
    })
    const cardioNurseActor = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: cardioNurse.cookie }),
    )).actor
    const rootNurse = await createFollowupNurseAccountFixture(runtime, {
      adminCookie,
      departmentId: 'organization-clinmesh',
      suffix: `w41a-sql-root-fu-${randomUUID().slice(0, 6)}`,
    })
    const rootNurseActor = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: rootNurse.cookie }),
    )).actor

    // 6 名独立患者覆盖不同主体类别、科室与备班状态
    const patBackupActive = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试甲-备班生效' })
    const patBackupEnded = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试乙-备班已结束' })
    const patCardioClosurePool = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试丙-心内闭环池' })
    const patCardioPlanPool = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试丁-心内计划池' })
    const patEndoEscPool = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试戊-内分泌升级池' })
    const patOutpatientOnly = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试己-仅门诊单元池' })

    const writePort = runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
    const accessJudgment = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)

    // 1. 备班生效闭环（心内主诊 + 内分泌备班）
    writePort.recordLongitudinalAttending(cardioDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'sql-cl-backup-active',
      patientId: patBackupActive.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: cardioDoc.practitionerRoleId,
      sourceKind: 'diagnostic-closure-open',
    })
    writePort.recordBackupDoctorTakeover(endoBackupDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'sql-cl-backup-active',
      patientId: patBackupActive.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: endoBackupDoc.practitionerRoleId,
    })

    // 2. 备班已结束闭环（主诊 completed，备班 ended）
    writePort.recordLongitudinalAttending(cardioDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'sql-cl-backup-ended',
      patientId: patBackupEnded.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: cardioDoc.practitionerRoleId,
      sourceKind: 'diagnostic-closure-open',
    })
    writePort.recordBackupDoctorTakeover(endoBackupDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'sql-cl-backup-ended',
      patientId: patBackupEnded.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: endoBackupDoc.practitionerRoleId,
    })
    writePort.closeLongitudinalSubject(cardioDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'sql-cl-backup-ended',
    })

    // 3. 心内闭环单元池
    writePort.recordLongitudinalUnitPool(cardioDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'sql-cl-cardio-pool',
      patientId: patCardioClosurePool.id,
      organizationId: 'dept-cardiology',
      sourceKind: 'diagnostic-closure-open',
    })

    // 4. 心内计划单元池
    writePort.recordLongitudinalUnitPool(cardioDoc.actor, {
      subjectKind: 'care-plan',
      subjectId: 'sql-cp-cardio-pool',
      patientId: patCardioPlanPool.id,
      organizationId: 'dept-cardiology',
      sourceKind: 'care-plan-activation',
    })

    // 5. 内分泌患者主体升级单元池
    writePort.recordLongitudinalUnitPool(endoBackupDoc.actor, {
      subjectKind: 'patient',
      subjectId: patEndoEscPool.id,
      patientId: patEndoEscPool.id,
      organizationId: 'dept-endocrinology',
      sourceKind: 'escalation-pool',
    })

    // 6. 心内普通门诊单元池（随访护士不可见）
    writePort.recordOutpatientUnitPool(cardioDoc.actor, {
      caseId: 'sql-op-cardio-only',
      patientId: patOutpatientOnly.id,
      departmentId: 'dept-cardiology',
      sourceKind: 'registration',
      sourceReference: 'Appointment/reg-sql-1',
      assignedAt: '2026-08-24T01:00:00.000Z',
    })

    // 构造模拟主体表以验证主体级 SQL 下推（含单主体类型与多态工作项列表）
    runtime.database.driver.exec(`
      CREATE TEMP TABLE temp_w4_subject_list (
        workspace_id TEXT NOT NULL,
        epoch TEXT NOT NULL,
        subject_kind TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        patient_id TEXT NOT NULL
      );
    `)
    const insertSubject = runtime.database.driver.prepare(`
      INSERT INTO temp_w4_subject_list (workspace_id, epoch, subject_kind, subject_id, patient_id)
      VALUES ('workspace-demo', 'epoch-1', ?, ?, ?)
    `)
    insertSubject.run('diagnostic-closure', 'sql-cl-backup-active', patBackupActive.id)
    insertSubject.run('diagnostic-closure', 'sql-cl-backup-ended', patBackupEnded.id)
    insertSubject.run('diagnostic-closure', 'sql-cl-cardio-pool', patCardioClosurePool.id)
    insertSubject.run('care-plan', 'sql-cp-cardio-pool', patCardioPlanPool.id)
    insertSubject.run('patient', patEndoEscPool.id, patEndoEscPool.id)
    insertSubject.run('outpatient', 'sql-op-cardio-only', patOutpatientOnly.id)

    const querySubjectIds = (
      actor: typeof cardioDoc.actor,
      options: {
        readonly subjectKind?: 'diagnostic-closure' | 'care-plan' | 'patient' | undefined
        readonly mode: 'read' | 'write'
      },
    ) => {
      const predicate = accessJudgment.buildSubjectAccessPredicate(
        actor,
        {
          workspaceIdExpr: 's.workspace_id',
          epochExpr: 's.epoch',
          ...(options.subjectKind === undefined ? { subjectKindExpr: 's.subject_kind' } : {}),
          subjectIdExpr: 's.subject_id',
          patientIdExpr: 's.patient_id',
        },
        options,
      )
      const kindFilter = options.subjectKind === undefined ? '' : 'AND s.subject_kind = ?'
      const baseParams = options.subjectKind === undefined ? [] : [options.subjectKind]
      const rows = runtime.database.driver.prepare(`
        SELECT s.subject_id
        FROM temp_w4_subject_list AS s
        WHERE s.workspace_id = 'workspace-demo'
          AND s.epoch = 'epoch-1'
          ${kindFilter}
          AND (${predicate.sql})
        ORDER BY s.subject_id ASC
      `).all(...baseParams, ...predicate.params) as Array<{ subject_id: string }>
      const total = (runtime.database.driver.prepare(`
        SELECT COUNT(*) AS total
        FROM temp_w4_subject_list AS s
        WHERE s.workspace_id = 'workspace-demo'
          AND s.epoch = 'epoch-1'
          ${kindFilter}
          AND (${predicate.sql})
      `).get(...baseParams, ...predicate.params) as { total: number }).total
      const plan = (runtime.database.driver.prepare(`
        EXPLAIN QUERY PLAN
        SELECT s.subject_id
        FROM temp_w4_subject_list AS s
        WHERE s.workspace_id = 'workspace-demo'
          AND s.epoch = 'epoch-1'
          ${kindFilter}
          AND (${predicate.sql})
      `).all(...baseParams, ...predicate.params) as Array<{ detail: string }>).map(row => row.detail)
      expect(total).toBe(rows.length)
      return { ids: rows.map(r => r.subject_id), total, plan }
    }

    // 1. diagnostic-closure 列表下推（read vs write）
    const backupReadClosures = querySubjectIds(endoBackupDoc.actor, { subjectKind: 'diagnostic-closure', mode: 'read' })
    expect(backupReadClosures.ids).toEqual(['sql-cl-backup-active'])
    const backupWriteClosures = querySubjectIds(endoBackupDoc.actor, { subjectKind: 'diagnostic-closure', mode: 'write' })
    expect(backupWriteClosures.ids).toEqual(['sql-cl-backup-active'])

    const cardioReadClosures = querySubjectIds(cardioDoc.actor, { subjectKind: 'diagnostic-closure', mode: 'read' })
    expect(cardioReadClosures.ids).toEqual(['sql-cl-backup-active', 'sql-cl-backup-ended', 'sql-cl-cardio-pool'])
    const cardioWriteClosures = querySubjectIds(cardioDoc.actor, { subjectKind: 'diagnostic-closure', mode: 'write' })
    expect(cardioWriteClosures.ids).toEqual(['sql-cl-backup-active'])

    const cardioNurseReadClosures = querySubjectIds(cardioNurseActor, { subjectKind: 'diagnostic-closure', mode: 'read' })
    expect(cardioNurseReadClosures.ids).toEqual(['sql-cl-cardio-pool'])
    const cardioNurseWriteClosures = querySubjectIds(cardioNurseActor, { subjectKind: 'diagnostic-closure', mode: 'write' })
    expect(cardioNurseWriteClosures.ids).toEqual([])

    const rootNurseReadClosures = querySubjectIds(rootNurseActor, { subjectKind: 'diagnostic-closure', mode: 'read' })
    expect(rootNurseReadClosures.ids).toEqual(['sql-cl-cardio-pool'])

    // 2. 多态主体列表下推（无固定 subjectKind，携带 subjectKindExpr）
    const cardioNursePoly = querySubjectIds(cardioNurseActor, { mode: 'read' })
    expect(cardioNursePoly.ids).toEqual(['sql-cl-cardio-pool', 'sql-cp-cardio-pool'])
    const rootNursePoly = querySubjectIds(rootNurseActor, { mode: 'read' })
    expect(rootNursePoly.ids).toEqual([patEndoEscPool.id, 'sql-cl-cardio-pool', 'sql-cp-cardio-pool'].toSorted())
    const endoBackupPolyRead = querySubjectIds(endoBackupDoc.actor, { mode: 'read' })
    expect(endoBackupPolyRead.ids).toEqual([patEndoEscPool.id, 'sql-cl-backup-active'].toSorted())
    const endoBackupPolyWrite = querySubjectIds(endoBackupDoc.actor, { mode: 'write' })
    expect(endoBackupPolyWrite.ids).toEqual(['sql-cl-backup-active'])
    expect(querySubjectIds(inpatientDocActor, { mode: 'read' }).total).toBe(0)
    expect(querySubjectIds(adminActor, { mode: 'read' }).total).toBe(0)

    // 3. 主体级 EXPLAIN QUERY PLAN 断言：全部命中 care_team_* 索引并按 patient_id 定位，零全表扫描
    for (const [label, plan] of [
      ['endoBackupDoc closures read', backupReadClosures.plan],
      ['cardioDoc closures read', cardioReadClosures.plan],
      ['cardioNurse closures read', cardioNurseReadClosures.plan],
      ['rootNurse closures read', rootNurseReadClosures.plan],
      ['cardioNurse poly read', cardioNursePoly.plan],
      ['rootNurse poly read', rootNursePoly.plan],
      ['rootDoc poly read', querySubjectIds(rootDoc.actor, { mode: 'read' }).plan],
    ] as const) {
      expect(plan.some(line => line.includes('care_team_')), `${label}: ${plan.join(' | ')}`).toBe(true)
      expect(plan.some(line => line.includes('patient_id')), `${label} patient_id lookup: ${plan.join(' | ')}`).toBe(true)
      expect(plan.some(line => line.includes('SCAN care_team_assignment')), `${label} unexpected SCAN: ${plan.join(' | ')}`).toBe(false)
    }

    // 4. 患者级 SQL 下推：经真实患者检索 HTTP 接口验证 total 与可见集合
    const searchPatients = async (cookie: string) => {
      const res = await runtime.app.request(
        `/api/his/v1/patients?query=${encodeURIComponent('下推测试')}&page=1&pageSize=20`,
        { headers: { cookie } },
      )
      expect(res.status, await res.clone().text()).toBe(200)
      return patientSearchSchema.parse(await res.json())
    }

    const endoBackupPatients = await searchPatients(endoBackupDoc.cookie)
    expect(endoBackupPatients.total).toBe(2)
    expect(endoBackupPatients.items.map(p => p.id).toSorted()).toEqual(
      [patBackupActive.id, patEndoEscPool.id].toSorted(),
    )

    const cardioNursePatients = await searchPatients(cardioNurse.cookie)
    expect(cardioNursePatients.total).toBe(2)
    expect(cardioNursePatients.items.map(p => p.id).toSorted()).toEqual(
      [patCardioClosurePool.id, patCardioPlanPool.id].toSorted(),
    )

    const rootNursePatients = await searchPatients(rootNurse.cookie)
    expect(rootNursePatients.total).toBe(3)
    expect(rootNursePatients.items.map(p => p.id).toSorted()).toEqual(
      [patCardioClosurePool.id, patCardioPlanPool.id, patEndoEscPool.id].toSorted(),
    )

    const cardioDocPatients = await searchPatients(cardioDoc.cookie)
    expect(cardioDocPatients.total).toBe(5)
    expect(cardioDocPatients.items.map(p => p.id).toSorted()).toEqual(
      [
        patBackupActive.id,
        patBackupEnded.id,
        patCardioClosurePool.id,
        patCardioPlanPool.id,
        patOutpatientOnly.id,
      ].toSorted(),
    )

    // 5. 患者级 EXPLAIN QUERY PLAN 断言：涵盖科室与医院本级门诊医生及随访护士
    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    for (const [label, actor] of [
      ['endoBackupDoc patient search', endoBackupDoc.actor],
      ['cardioDoc patient search', cardioDoc.actor],
      ['rootDoc patient search', rootDoc.actor],
      ['cardioNurse patient search', cardioNurseActor],
      ['rootNurse patient search', rootNurseActor],
    ] as const) {
      const patientPlan = runtime.fhir.explainSearchPatientsMatchingPlan(scope, {
        normalizedPrefix: '下推测试',
        extraPatientIds: [],
        page: 1,
        pageSize: 20,
        accessFilter: { actor, predicatePort: accessJudgment },
      })
      expect(patientPlan.some(line => line.includes('care_team_member_access_idx')), `${label}: ${patientPlan.join(' | ')}`).toBe(true)
      expect(patientPlan.some(line => line.includes('patient_id')), `${label} patient_id: ${patientPlan.join(' | ')}`).toBe(true)
      expect(patientPlan.some(line => line.includes('SCAN care_team_assignment')), `${label} unexpected SCAN: ${patientPlan.join(' | ')}`).toBe(false)
    }
  })
})
