import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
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
import {
  careTeamSubjectKindSchema,
  listCareTeamAssignmentsResponseSchema,
} from '@clinmesh/contracts/care-team'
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
  ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import {
  ClinicalRequestContextRepository,
  FhirRepository,
  type ActorContext,
  type SystemActorScope,
} from '../src/kernel/index.ts'
import { instrumentSqliteDriver } from '../src/infrastructure/sqlite/performance-observer.ts'
import {
  ACCESS_JUDGMENT_PORT,
  CARE_TEAM_WRITE_PORT,
  AccessJudgmentService,
  CareTeamService,
  IdentityError,
  type IdentityErrorCode,
} from '../src/modules/identity/index.ts'
import { createFollowupNurseAccountFixture } from './fixtures/followup-nurse.ts'
import { signIn } from './fixtures/consultation.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const TARGET_MIGRATION = '0153_care-team-longitudinal-sources.sql'
const ORIGIN = 'http://localhost'
const UTC_Z_ISO_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const indexSchemaRowSchema = z.object({
  name: z.string(),
  sql: z.string(),
})
const tableSqlRowSchema = z.object({ sql: z.string() })
const countRowSchema = z.object({ total: z.number().int() })
const statusRowSchema = z.object({ status: z.string() })
const queryPlanRowSchema = z.object({ detail: z.string() })
const migrationIdRowSchema = z.object({ migration_id: z.string() })
const subjectListRowSchema = z.object({
  subject_kind: careTeamSubjectKindSchema,
  subject_id: z.string(),
  patient_id: z.string(),
})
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

function expectIdentityError(
  fn: () => unknown,
  expectedCode: IdentityErrorCode,
  expectedStatus: IdentityError['status'],
): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(IdentityError)
  if (!(caught instanceof IdentityError)) {
    throw new Error('Expected IdentityError')
  }
  expect(caught.code).toBe(expectedCode)
  expect(caught.status).toBe(expectedStatus)
}

function assertCareTeamQueryPlanUsesIndex(
  plan: readonly string[],
  label: string,
  options: { readonly binding: 'patient_id' | 'patient_or_subject_id' },
): void {
  const planSummary = plan.join(' | ')
  // 覆盖表名和全部子查询别名（cta / done_cta），严禁出现任何全表扫描
  const scanRegex = /\bSCAN\s+(?:care_team_assignment|cta|done_cta)\b/i
  expect(
    plan.some(line => scanRegex.test(line)),
    `${label}: unexpected SCAN on care_team_assignment or alias: ${planSummary}`,
  ).toBe(false)

  const careTeamLines = plan.filter(line =>
    /\b(?:care_team_assignment|cta|done_cta)\b/i.test(line) || line.includes('care_team_'),
  )
  expect(careTeamLines.length, `${label}: expected care_team plan lines: ${planSummary}`).toBeGreaterThan(0)

  const searchIndexRegex = /\bSEARCH\s+(?:care_team_assignment|cta|done_cta)\b.*USING\s+(?:COVERING\s+)?INDEX\s+care_team_/i
  const keyBindingRegex = options.binding === 'patient_id'
    ? /\bpatient_id=\?/
    : /\b(?:patient_id|subject_id)=\?/
  for (const line of careTeamLines) {
    expect(line, `${label}: care_team plan line must use care_team_* index: ${line}`).toMatch(searchIndexRegex)
    expect(
      line,
      `${label}: care_team SEARCH line must bind ${options.binding} on the same plan row: ${line}`,
    ).toMatch(keyBindingRegex)
  }
}

function seedPre0153CareTeamData(
  database: ClinMeshDatabase,
  options: { readonly postRebuild: boolean },
): void {
  const ws = 'ws-0153'
  const epoch = 'epoch-1'
  const ts = '2026-12-09T08:00:00.000Z'

  database.driver.prepare(
    "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000153' WHERE singleton = 1",
  ).run()

  database.driver.prepare(`
    INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
    VALUES (?, '0153 照护团队重建测试工作区', ?, 1, ?)
  `).run(ws, epoch, ts)

  database.driver.prepare(`
    INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
    VALUES (?, ?, 'active', 'scenario-0153', ?, ?)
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

  // 1. 常规存量记录：升级后必须逐列原样保留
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

  // 2. 0148 时期合法但被 0153 新约束收紧的旧边界组合：验证升级无损且确定性转换
  if (options.postRebuild) {
    // 门诊/住院主体上的 backup-doctor 收敛至对应 patient 纵向主体
    insert.run(
      ws, epoch, 'legacy-backup-op', 'pat-6', 'patient', 'pat-6',
      'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'active',
      null, 'escalation-takeover', 'Encounter/enc-bak-6', null, 'actor-doc-b', ts, null,
    )
    insert.run(
      ws, epoch, 'legacy-backup-ip', 'pat-7', 'patient', 'pat-7',
      'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'ended',
      null, 'external-sync', 'Encounter/enc-bak-7', null, 'actor-doc-b', ts, '2026-12-09T09:30:00.000Z',
    )
    // 非 backup-doctor 携带 escalation-takeover 来源归一化为 external-sync
    insert.run(
      ws, epoch, 'legacy-att-takeover', 'pat-8', 'outpatient', 'case-8',
      'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active',
      null, 'external-sync', 'Encounter/enc-8', null, 'actor-doc-a', ts, null,
    )
  } else {
    insert.run(
      ws, epoch, 'legacy-backup-op', 'pat-6', 'outpatient', 'case-bak-6',
      'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'active',
      null, 'escalation-takeover', 'Encounter/enc-bak-6', null, 'actor-doc-b', ts, null,
    )
    insert.run(
      ws, epoch, 'legacy-backup-ip', 'pat-7', 'inpatient', 'adm-bak-7',
      'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'ended',
      null, 'external-sync', 'Encounter/enc-bak-7', null, 'actor-doc-b', ts, '2026-12-09T09:30:00.000Z',
    )
    insert.run(
      ws, epoch, 'legacy-att-takeover', 'pat-8', 'outpatient', 'case-8',
      'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active',
      null, 'escalation-takeover', 'Encounter/enc-8', null, 'actor-doc-a', ts, null,
    )
  }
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

describe('W4-1a care_team_assignment rebuild migration, legacy compatibility, pre-commit FK check, and CHECK constraints', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('rebuilds care_team_assignment with deterministic canonicalStateHash across fresh, upgrade, and backup/restore paths while converting 0148 boundary rows, running pre-commit foreign_key_check, and enforcing all constraints', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w4-1a-migration-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const preDir = join(dir, 'pre-0153')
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

    seedPre0153CareTeamData(freshDb, { postRebuild: true })
    seedPatientChannelPrincipals(freshDb)
    const freshRows = readAllCareTeamRows(freshDb)
    const freshHash = canonicalStateHash(freshDb)
    freshDb.close()

    // 路径 2：旧库（0153 之前）含常规存量行与 0148 合法边界行，验证回滚、提交前全量 FK 检查、无损升级与哈希一致
    const legacyPath = join(dir, 'legacy.sqlite')
    const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (legacyDb.driver.open) legacyDb.close() })
    expect(applyMigrations(legacyDb, preDir).schemaVersion).toBe(preFiles.length)
    seedPre0153CareTeamData(legacyDb, { postRebuild: false })
    const legacyRowsBefore = readAllCareTeamRows(legacyDb)
    const legacyIndexesBefore = readCareTeamIndexes(legacyDb)

    // 2a. 提交前全量 foreign_key_check 门禁测试：独立副本注入孤立外键引用后，升级 0153 必须在提交前失败并回滚
    const corruptPath = join(dir, 'corrupt-fk.sqlite')
    legacyDb.close()
    await copyFile(legacyPath, corruptPath)
    const corruptDb = openClinMeshDatabase({ databasePath: corruptPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (corruptDb.driver.open) corruptDb.close() })
    corruptDb.driver.pragma('foreign_keys = OFF')
    corruptDb.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id, status,
        readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
        assigned_by_actor_id, assigned_at, ended_at
      ) VALUES (
        'ws-0153', 'epoch-1', 'corrupt-fk-row', 'pat-fk', 'outpatient', 'case-fk',
        'unit-pool', 'dept-cardio', NULL, NULL, 'active',
        NULL, 'registration', NULL, NULL, 'missing-actor', '2026-12-09T08:00:00.000Z', NULL
      )
    `).run()
    corruptDb.driver.pragma('foreign_keys = ON')
    expect(() => applyMigrations(corruptDb)).toThrow(/FOREIGN KEY constraint failed|Migration violated foreign keys/)
    expect(corruptDb.diagnostics().foreignKeys).toBe(true)
    const appliedInCorrupt = z.array(migrationIdRowSchema).parse(
      corruptDb.driver.prepare('SELECT migration_id FROM schema_migration').all(),
    ).map(row => row.migration_id)
    expect(appliedInCorrupt).not.toContain(TARGET_MIGRATION)
    corruptDb.close()

    // 重新打开正常旧库继续升级测试
    const legacyDbReopened = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (legacyDbReopened.driver.open) legacyDbReopened.close() })

    // 2b. 注入失败 SQL 验证单事务回滚
    const failingDir = join(dir, 'failing-0153')
    await mkdir(failingDir)
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(failingDir, file))))
    const migrationSql = await readFile(join(DRIZZLE_DIR, TARGET_MIGRATION), 'utf8')
    await writeFile(join(failingDir, TARGET_MIGRATION), `${migrationSql}\nSELECT * FROM nonexistent_w4_1a_table;\n`)
    expect(() => applyMigrations(legacyDbReopened, failingDir)).toThrow(/nonexistent_w4_1a_table/)
    expect(legacyDbReopened.diagnostics().foreignKeys).toBe(true)
    expect(legacyDbReopened.driver.pragma('foreign_key_check')).toEqual([])
    expect(readAllCareTeamRows(legacyDbReopened)).toEqual(legacyRowsBefore)

    // 2c. 正式升级：外键全程开启，提交前全量 FK 检查通过，6 条常规存量行逐列不变，3 条旧边界行按规则转换且零丢行
    const upgradeResult = applyMigrations(legacyDbReopened)
    expect(upgradeResult).toEqual({
      applied: [TARGET_MIGRATION, '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(legacyDbReopened.diagnostics().integrity).toBe('ok')
    expect(legacyDbReopened.diagnostics().foreignKeys).toBe(true)
    expect(legacyDbReopened.driver.pragma('foreign_key_check')).toEqual([])

    const upgradedRows = readAllCareTeamRows(legacyDbReopened)
    expect(upgradedRows).toHaveLength(legacyRowsBefore.length)
    expect(upgradedRows).toEqual(freshRows)
    const regularIds = new Set([
      'legacy-op-pool',
      'legacy-op-handoff',
      'legacy-op-transfer',
      'legacy-op-completed',
      'legacy-ip-pool',
      'legacy-fu-patient',
    ])
    expect(upgradedRows.filter(row => regularIds.has(row.assignment_id))).toEqual(
      legacyRowsBefore.filter(row => regularIds.has(row.assignment_id)),
    )
    expect(upgradedRows.find(row => row.assignment_id === 'legacy-backup-op')).toMatchObject({
      subject_kind: 'patient',
      subject_id: 'pat-6',
      team_role: 'backup-doctor',
      source_kind: 'escalation-takeover',
    })
    expect(upgradedRows.find(row => row.assignment_id === 'legacy-backup-ip')).toMatchObject({
      subject_kind: 'patient',
      subject_id: 'pat-7',
      team_role: 'backup-doctor',
      source_kind: 'external-sync',
      status: 'ended',
    })
    expect(upgradedRows.find(row => row.assignment_id === 'legacy-att-takeover')).toMatchObject({
      subject_kind: 'outpatient',
      subject_id: 'case-8',
      team_role: 'outpatient-attending',
      source_kind: 'external-sync',
    })
    expect(readCareTeamIndexes(legacyDbReopened)).toEqual(legacyIndexesBefore)
    expect(readCareTeamIndexes(legacyDbReopened)).toEqual(freshIndexes)
    expect(canonicalStateHash(legacyDbReopened)).toBe(freshHash)

    // 路径 3：备份与恢复
    const backupPath = join(dir, 'backup.sqlite')
    const restoredPath = join(dir, 'restored.sqlite')
    expect(await backupDatabase(legacyDbReopened, backupPath)).toMatchObject({
      canonicalStateHash: freshHash,
      integrity: 'ok',
      schemaVersion: expectedSchemaVersion(),
    })
    legacyDbReopened.close()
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
    const ws = 'ws-0153'
    const epoch = 'epoch-1'
    const ts = '2026-12-09T10:00:00.000Z'

    // 正例：五个新来源 + escalation-takeover + 带地点的闭环/计划单元池
    insertRow.run(ws, epoch, 'ok-dc-open-att', 'pat-1', 'diagnostic-closure', 'cl-1', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'diagnostic-closure-open', 'Task/cl-1', null, 'actor-doc-a', ts, null)
    insertRow.run(ws, epoch, 'ok-dc-open-pool', 'pat-1', 'diagnostic-closure', 'cl-2', 'unit-pool', 'dept-cardio', 'loc-op', null, 'active', null, 'diagnostic-closure-open', 'Task/cl-2', null, 'actor-doc-a', ts, null)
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

    // 反例：来源与主体类别或成员角色不匹配、备班写到门诊/住院、升级池带病区或人员、未知来源与既有约束
    const invalidCheckCases: Array<readonly [string, ...unknown[]]> = [
      ['bad-dc-open-subject', ws, epoch, 'bad-1', 'pat-1', 'care-plan', 'cp-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'diagnostic-closure-open', null, null, 'actor-doc-a', ts, null],
      ['bad-dc-open-role', ws, epoch, 'bad-2', 'pat-1', 'diagnostic-closure', 'cl-9', 'followup-nurse', 'dept-cardio', null, 'pr-nurse-1', 'active', null, 'diagnostic-closure-open', null, null, 'actor-doc-a', ts, null],
      ['bad-orphan-subject', ws, epoch, 'bad-3', 'pat-1', 'care-plan', 'cp-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'orphan-claim', null, null, 'actor-doc-a', ts, null],
      ['bad-orphan-role', ws, epoch, 'bad-4', 'pat-1', 'diagnostic-closure', 'cl-9', 'unit-pool', 'dept-cardio', null, null, 'active', null, 'orphan-claim', null, null, 'actor-doc-a', ts, null],
      ['bad-cp-act-subject', ws, epoch, 'bad-5', 'pat-1', 'diagnostic-closure', 'cl-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'care-plan-activation', null, null, 'actor-doc-a', ts, null],
      ['bad-cp-act-role', ws, epoch, 'bad-6', 'pat-1', 'care-plan', 'cp-9', 'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'care-plan-activation', null, null, 'actor-doc-a', ts, null],
      ['bad-fu-claim-subject', ws, epoch, 'bad-7', 'pat-1', 'outpatient', 'case-9', 'followup-nurse', 'dept-cardio', null, 'pr-nurse-1', 'active', null, 'followup-claim', null, null, 'actor-nurse-1', ts, null],
      ['bad-fu-claim-role', ws, epoch, 'bad-8', 'pat-1', 'care-plan', 'cp-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'followup-claim', null, null, 'actor-doc-a', ts, null],
      ['bad-esc-pool-location', ws, epoch, 'bad-9', 'pat-1', 'diagnostic-closure', 'cl-9', 'unit-pool', 'dept-cardio', 'ward-1', null, 'active', null, 'escalation-pool', null, null, 'actor-doc-a', ts, null],
      ['bad-esc-pool-person', ws, epoch, 'bad-10', 'pat-1', 'diagnostic-closure', 'cl-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'escalation-pool', null, null, 'actor-doc-a', ts, null],
      ['bad-esc-pool-unit-with-pr', ws, epoch, 'bad-11', 'pat-1', 'diagnostic-closure', 'cl-9', 'unit-pool', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'escalation-pool', null, null, 'actor-doc-a', ts, null],
      ['bad-esc-pool-subject', ws, epoch, 'bad-12', 'pat-1', 'outpatient', 'case-9', 'unit-pool', 'dept-cardio', null, null, 'active', null, 'escalation-pool', null, null, 'actor-doc-a', ts, null],
      ['bad-takeover-role', ws, epoch, 'bad-13', 'pat-1', 'diagnostic-closure', 'cl-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'escalation-takeover', null, null, 'actor-doc-b', ts, null],
      ['bad-backup-outpatient', ws, epoch, 'bad-14', 'pat-1', 'outpatient', 'case-9', 'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'escalation-takeover', null, null, 'actor-doc-b', ts, null],
      ['bad-backup-inpatient', ws, epoch, 'bad-15', 'pat-1', 'inpatient', 'adm-9', 'backup-doctor', 'dept-cardio', null, 'pr-doc-b', 'active', null, 'external-sync', null, null, 'actor-doc-b', ts, null],
      ['bad-unknown-source', ws, epoch, 'bad-16', 'pat-1', 'diagnostic-closure', 'cl-9', 'outpatient-attending', 'dept-cardio', null, 'pr-doc-a', 'active', null, 'unknown-source', null, null, 'actor-doc-a', ts, null],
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

describe('W4-1a CareTeamWritePort longitudinal write capabilities, source transitions, and strict business clock', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('writes longitudinal assignments in transactions with UTC Z business clock, records source transitions without swallowing, rejects missing business clock, restores attending or conflicts, and closes subjects', async () => {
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

    // 业务时钟不可用时必须抛出领域错误，绝不回退系统时间
    const serviceWithoutClock = new CareTeamService({
      database: runtime.database,
      fhir: runtime.fhir,
      commands: runtime.commands,
      businessClock: undefined,
    })
    expectIdentityError(() => serviceWithoutClock.recordLongitudinalAttending(doctorA.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-no-clock',
      patientId: patient.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: doctorA.practitionerRoleId,
      sourceKind: 'diagnostic-closure-open',
    }), 'CARE_TEAM_BUSINESS_CLOCK_UNAVAILABLE', 503)
    expectIdentityError(() => serviceWithoutClock.closeLongitudinalSubject(doctorA.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-no-clock',
    }), 'CARE_TEAM_BUSINESS_CLOCK_UNAVAILABLE', 503)
    expectIdentityError(() => writePort.recordLongitudinalUnitPool(
      { ...doctorA.actor, scenarioRunId: 'missing-run-no-clock' },
      {
        subjectKind: 'diagnostic-closure',
        subjectId: 'closure-no-run',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        sourceKind: 'diagnostic-closure-open',
      },
    ), 'CARE_TEAM_BUSINESS_CLOCK_UNAVAILABLE', 503)

    // 推进业务时钟为带偏移的时间，验证写入端口自动落库为 UTC Z 格式
    await advanceBusinessClock(runtime, adminCookie, '2026-08-25T10:30:00+08:00')
    const expectedT1Utc = '2026-08-25T02:30:00.000Z'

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
      // 同一主诊同一事件幂等重放返回原记录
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
      expectIdentityError(() => writePort.recordLongitudinalAttending(doctorB.actor, {
        subjectKind: 'diagnostic-closure',
        subjectId: 'closure-w1',
        patientId: patient.id,
        organizationId: 'dept-cardiology',
        practitionerRoleId: doctorB.practitionerRoleId,
        sourceKind: 'orphan-claim',
      }), 'CARE_TEAM_ASSIGNMENT_CONFLICT', 409)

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
    expect(orphanAttending.sourceKind).toBe('orphan-claim')
    expect(carePlanAttending.sourceKind).toBe('care-plan-activation')
    expect(planNurse.sourceKind).toBe('care-plan-activation')
    expect(claimedNurse.sourceKind).toBe('followup-claim')
    expect(closurePool.sourceKind).toBe('diagnostic-closure-open')
    expect(carePlanPool.sourceKind).toBe('care-plan-activation')
    expect(patientEscalationPool.sourceKind).toBe('escalation-pool')
    expect(backupClosure.sourceKind).toBe('escalation-takeover')
    expect(backupPatient.sourceKind).toBe('escalation-takeover')

    // 来源转换不吞来源：
    // 1) 已有 care-plan-activation 单元池 -> 升级写入 escalation-pool 时，结束旧池并建立新活跃池（满足单活跃池约束）
    // 2) 随访护士已有 care-plan-activation 行 -> 认领工作项写入 followup-claim 时，结束旧行并建立新活跃 followup-claim 行
    await advanceBusinessClock(runtime, adminCookie, '2026-08-25T14:00:00+08:00')
    const expectedTransitionUtc = '2026-08-25T06:00:00.000Z'

    const escalatedPlanPool = writePort.recordLongitudinalUnitPool(doctorA.actor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-w1',
      patientId: patient.id,
      organizationId: 'dept-cardiology',
      sourceKind: 'escalation-pool',
      sourceReference: 'Task/escalation-plan-w1',
    })
    expect(escalatedPlanPool.assignmentId).not.toBe(carePlanPool.assignmentId)
    expect(escalatedPlanPool).toMatchObject({
      teamRole: 'unit-pool',
      sourceKind: 'escalation-pool',
      sourceReference: 'Task/escalation-plan-w1',
      status: 'active',
      assignedAt: expectedTransitionUtc,
    })
    // 同一 escalation-pool 事件重放保持幂等
    expect(writePort.recordLongitudinalUnitPool(doctorA.actor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-w1',
      patientId: patient.id,
      organizationId: 'dept-cardiology',
      sourceKind: 'escalation-pool',
      sourceReference: 'Task/escalation-plan-w1',
    })).toEqual(escalatedPlanPool)
    const previousPlanPoolRow = careTeamDbRowSchema.parse(
      runtime.database.driver.prepare(
        "SELECT * FROM care_team_assignment WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND assignment_id = ?",
      ).get(carePlanPool.assignmentId),
    )
    expect(previousPlanPoolRow.status).toBe('ended')
    expect(previousPlanPoolRow.ended_at).toBe(expectedTransitionUtc)
    expect(previousPlanPoolRow.source_kind).toBe('care-plan-activation')

    const claimedPlanNurse = writePort.recordFollowupNurse(nurseActor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-w1',
      patientId: patient.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: nurseA.practitionerRoleId,
      sourceKind: 'followup-claim',
      sourceReference: 'Task/work-item-plan-w1',
    })
    expect(claimedPlanNurse.assignmentId).not.toBe(planNurse.assignmentId)
    expect(claimedPlanNurse).toMatchObject({
      teamRole: 'followup-nurse',
      sourceKind: 'followup-claim',
      sourceReference: 'Task/work-item-plan-w1',
      status: 'active',
      assignedAt: expectedTransitionUtc,
    })
    const previousPlanNurseRow = careTeamDbRowSchema.parse(
      runtime.database.driver.prepare(
        "SELECT * FROM care_team_assignment WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND assignment_id = ?",
      ).get(planNurse.assignmentId),
    )
    expect(previousPlanNurseRow.status).toBe('ended')
    expect(previousPlanNurseRow.ended_at).toBe(expectedTransitionUtc)
    expect(previousPlanNurseRow.source_kind).toBe('care-plan-activation')

    // 已有生效主诊时，restoreLongitudinalAttending 报 409 CARE_TEAM_ASSIGNMENT_CONFLICT 且不新建记录
    expectIdentityError(() => writePort.restoreLongitudinalAttending(doctorA.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-w1',
    }), 'CARE_TEAM_ASSIGNMENT_CONFLICT', 409)

    // 结束纵向主体：主诊转为 completed（保留只读），其余成员（backup-doctor、followup-nurse）与 unit-pool 转为 ended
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

    // 恢复主诊：将最近一条已完成（或已结束）主诊原位恢复为 active，不新建第二条
    const countBeforeRestore = countRowSchema.parse(
      runtime.database.driver.prepare(
        "SELECT COUNT(*) AS total FROM care_team_assignment WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND subject_kind = 'diagnostic-closure' AND subject_id = 'closure-w1' AND team_role = 'outpatient-attending'",
      ).get(),
    ).total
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
    const countAfterRestore = countRowSchema.parse(
      runtime.database.driver.prepare(
        "SELECT COUNT(*) AS total FROM care_team_assignment WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND subject_kind = 'diagnostic-closure' AND subject_id = 'closure-w1' AND team_role = 'outpatient-attending'",
      ).get(),
    ).total
    expect(countAfterRestore).toBe(1)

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
    const olderRow = statusRowSchema.parse(
      runtime.database.driver.prepare(
        "SELECT status FROM care_team_assignment WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND assignment_id = 'hist-att-older'",
      ).get(),
    )
    expect(olderRow.status).toBe('ended')
  })
})

describe('W4-1a AccessJudgmentPort: backup-doctor write scoping, longitudinal unit pools, and care-team.list', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('scopes backup-doctor write strictly to the taken-over subject (never patient-wide write for closure/care-plan takeover) and revokes access once ended', async () => {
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
      name: '备班闭环访问患者',
    })
    const patientDirectTakeover = await createSyntheticPatient({
      runtime,
      registrarCookie,
      name: '备班患者主体接手患者',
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

    // 备班接手闭环（非患者主体）
    writePort.recordBackupDoctorTakeover(backupDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-bak-1',
      patientId: patient.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: backupDoc.practitionerRoleId,
      sourceReference: 'Task/esc-1',
    })

    // 生效期间：对所接手闭环可读可写；对患者仅获患者级只读（canWrite 必须为 false，assertPatientWrite 被拒！）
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
    expect(accessJudgment.evaluatePatientAccess(backupDoc.actor, patient.id)).toEqual({
      canRead: true,
      canWrite: false,
      source: 'personal-responsibility',
    })
    expect(accessJudgment.evaluateSubjectAccess(backupDoc.actor, {
      subjectKind: 'patient',
      subjectId: patient.id,
    })).toEqual({
      canRead: true,
      canWrite: false,
      canClaim: false,
      handoffReadonly: false,
      source: 'personal-responsibility',
    })
    expectIdentityError(() => accessJudgment.assertPatientWrite(backupDoc.actor, patient.id), 'ROLE_NOT_ALLOWED', 403)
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

    // 备班接手照护计划（非患者主体）：同样仅对该计划可写，患者级写入仍被拒
    writePort.recordBackupDoctorTakeover(backupDoc.actor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-bak-other',
      patientId: patient.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: backupDoc.practitionerRoleId,
      sourceReference: 'Task/esc-plan-1',
    })
    expect(accessJudgment.evaluateSubjectAccess(backupDoc.actor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-bak-other',
      patientId: patient.id,
    })).toEqual({
      canRead: true,
      canWrite: true,
      canClaim: false,
      handoffReadonly: false,
      source: 'personal-responsibility',
    })
    expect(accessJudgment.evaluatePatientAccess(backupDoc.actor, patient.id)).toEqual({
      canRead: true,
      canWrite: false,
      source: 'personal-responsibility',
    })
    expectIdentityError(() => accessJudgment.assertPatientWrite(backupDoc.actor, patient.id), 'ROLE_NOT_ALLOWED', 403)

    // 正例：备班直接接手 patient 纵向主体（如下游退回升级）时，对该 patient 主体获得写权限
    writePort.recordBackupDoctorTakeover(backupDoc.actor, {
      subjectKind: 'patient',
      subjectId: patientDirectTakeover.id,
      patientId: patientDirectTakeover.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: backupDoc.practitionerRoleId,
      sourceReference: 'Task/esc-patient-1',
    })
    expect(accessJudgment.evaluateSubjectAccess(backupDoc.actor, {
      subjectKind: 'patient',
      subjectId: patientDirectTakeover.id,
    })).toEqual({
      canRead: true,
      canWrite: true,
      canClaim: false,
      handoffReadonly: false,
      source: 'personal-responsibility',
    })
    expect(accessJudgment.assertPatientWrite(backupDoc.actor, patientDirectTakeover.id)).toEqual({
      canRead: true,
      canWrite: true,
      source: 'personal-responsibility',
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

    // 原责任医生访问不受影响（仍具有主诊写权限与患者级写权限）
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
    expect(accessJudgment.assertPatientWrite(attendingDoc.actor, patient.id).canWrite).toBe(true)

    // 结束闭环与计划后：备班记录为 ended -> 失去全部访问；原主诊为 completed -> 保留只读
    writePort.closeLongitudinalSubject(attendingDoc.actor, {
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-bak-1',
    })
    writePort.closeLongitudinalSubject(attendingDoc.actor, {
      subjectKind: 'care-plan',
      subjectId: 'plan-bak-other',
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

  it('enforces longitudinal unit pool rules including non-null location_id rows, hospital-root coverage, role isolation, and administrator denial', async () => {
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

    const patientClosure = await createSyntheticPatient({ runtime, registrarCookie, name: '闭环单元池患者' })
    const patientPlan = await createSyntheticPatient({ runtime, registrarCookie, name: '计划单元池患者' })
    const patientEscalation = await createSyntheticPatient({ runtime, registrarCookie, name: '患者主体升级池患者' })
    const patientWithLocationPool = await createSyntheticPatient({ runtime, registrarCookie, name: '带地点纵向单元池患者' })

    const writePort = runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
    const accessJudgment = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)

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
    // DDL 合法的带 location_id 闭环建立单元池：同科室按组织放行，不得因 location_id 非空被拒
    runtime.database.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id, status,
        readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
        assigned_by_actor_id, assigned_at, ended_at
      ) VALUES (
        'workspace-demo', 'epoch-1', 'pool-with-loc-1', ?, 'diagnostic-closure', 'closure-pool-with-loc',
        'unit-pool', 'dept-cardiology', 'loc-cardio-clinic-2', NULL, 'active',
        NULL, 'diagnostic-closure-open', 'Task/closure-pool-with-loc', NULL,
        ?, '2026-08-24T01:00:00.000Z', NULL
      )
    `).run(patientWithLocationPool.id, cardioDoctor.actor.actorId)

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
      { subjectKind: 'diagnostic-closure' as const, subjectId: 'closure-pool-with-loc', patientId: patientWithLocationPool.id, expectedSource: 'diagnostic-closure-open' },
    ]

    for (const staff of [
      { label: 'cardioDoctor', actor: cardioDoctor.actor, cookie: cardioDoctor.cookie },
      { label: 'cardioNurse', actor: cardioNurseActor, cookie: cardioNurse.cookie },
      { label: 'rootDoctor', actor: rootDoctor.actor, cookie: rootDoctor.cookie },
      { label: 'rootNurse', actor: rootNurseActor, cookie: rootNurse.cookie },
    ]) {
      for (const target of longitudinalTargets) {
        expect(
          accessJudgment.evaluateSubjectAccess(staff.actor, target),
          `${staff.label} on ${target.subjectId}`,
        ).toEqual({
          canRead: true,
          canWrite: false,
          canClaim: true,
          handoffReadonly: false,
          source: 'unit-pool',
        })
        expect(accessJudgment.assertSubjectRead(staff.actor, target).canRead).toBe(true)
        expect(accessJudgment.assertSubjectClaimOrWrite(staff.actor, target).canClaim).toBe(true)
        expectIdentityError(() => accessJudgment.assertSubjectWrite(staff.actor, target), 'ROLE_NOT_ALLOWED', 403)

        expect(
          accessJudgment.evaluatePatientAccess(staff.actor, target.patientId),
          `${staff.label} patient access on ${target.subjectId}`,
        ).toEqual({
          canRead: true,
          canWrite: false,
          source: 'unit-pool',
        })

        const listRes = await runtime.app.request(
          `/api/his/v1/care-team/assignments?subjectKind=${target.subjectKind}&subjectId=${target.subjectId}`,
          { headers: { cookie: staff.cookie } },
        )
        expect(listRes.status, `${staff.label} care-team.list ${target.subjectId}`).toBe(200)
        const parsed = listCareTeamAssignmentsResponseSchema.parse(await listRes.json())
        expect(parsed.assignments.map(a => a.sourceKind)).toEqual([target.expectedSource])
      }
    }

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
          `${deniedStaff.label} denied on ${target.subjectId}`,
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

    // 随访护士（同科与医院本级）访问门诊病例与住院记录仍被拒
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

    // 认领成为个人成员后获得写权限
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

describe('W4-1a SQL pushdown parity vs per-item judgment and strict EXPLAIN QUERY PLAN assertions', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('matches patient and polymorphic SQL judgments for encounter-scoped system actors and task-linked staff without cross-kind access', async () => {
    const { password, runtime } = await setupW4Runtime(cleanups, 'clinmesh-w4-1a-system-patient-')
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const registrar = (await runtime.identity.resolveSessionContext(new Headers({ cookie: registrarCookie }))).actor
    const outpatientPatient = await createSyntheticPatient({ runtime, registrarCookie, name: '系统门诊患者' })
    const inpatientPatient = await createSyntheticPatient({ runtime, registrarCookie, name: '系统住院患者' })
    const unrelatedPatient = await createSyntheticPatient({ runtime, registrarCookie, name: '系统范围外患者' })
    const catalog = runtime.workflow.registrationCatalog(registrar)
    const registered = runtime.workflow.register({
      context: registrar,
      expectedVersions: { [`Patient/${outpatientPatient.id}`]: outpatientPatient.versionId! },
      idempotencyKey: randomUUID(),
      registration: {
        patientId: outpatientPatient.id,
        departmentId: catalog.departments[0]!.id,
        locationId: catalog.locations[0]!.id,
        visitTypeId: catalog.visitTypes[0]!.id,
        visitDate: catalog.virtualDate,
      },
    }).data
    const requestContexts = new ClinicalRequestContextRepository(runtime.database)
    const outpatientContext = requestContexts.findByEncounterId(registrar, registered.encounterId)
    expect(outpatientContext).toBeDefined()
    const admissionResponse = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: {
        cookie: registrarCookie,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({ input: {
        expectedEpoch: registrar.epoch,
        patientId: inpatientPatient.id,
        patientVersion: inpatientPatient.versionId,
        admissionRoute: 'direct',
        wardId: 'ward-general',
        depositFen: 0,
      } }),
    })
    expect(admissionResponse.status, await admissionResponse.clone().text()).toBe(200)
    const admission = inpatientCommandResponseSchema.parse(await admissionResponse.json()).data.admission
    const access = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)
    const baseActor: ActorContext = {
      workspaceId: registrar.workspaceId,
      epoch: registrar.epoch,
      scenarioRunId: registrar.scenarioRunId,
      actorId: 'actor-system-background',
      actorKind: 'system',
      roleCode: 'system-background',
    }
    const cases: ReadonlyArray<{
      readonly scope: SystemActorScope | undefined
      readonly allowedPatientIds: readonly string[]
    }> = [
      { scope: { subjectKind: 'outpatient', subjectId: outpatientContext!.case_id }, allowedPatientIds: [outpatientPatient.id] },
      { scope: { subjectKind: 'inpatient', subjectId: admission.id }, allowedPatientIds: [inpatientPatient.id] },
      { scope: { subjectId: outpatientContext!.case_id }, allowedPatientIds: [outpatientPatient.id] },
      { scope: { subjectId: admission.id }, allowedPatientIds: [inpatientPatient.id] },
      { scope: { patientId: unrelatedPatient.id }, allowedPatientIds: [unrelatedPatient.id] },
      { scope: { subjectId: outpatientContext!.case_id, patientId: inpatientPatient.id }, allowedPatientIds: [outpatientPatient.id, inpatientPatient.id] },
      { scope: { subjectKind: 'outpatient', subjectId: 'missing-case' }, allowedPatientIds: [] },
      { scope: { subjectKind: 'patient', subjectId: unrelatedPatient.id }, allowedPatientIds: [] },
      { scope: { subjectKind: 'care-plan', subjectId: 'shared-longitudinal-id' }, allowedPatientIds: [] },
      { scope: { subjectKind: 'diagnostic-closure', subjectId: 'shared-longitudinal-id' }, allowedPatientIds: [] },
      { scope: undefined, allowedPatientIds: [] },
    ]
    const subjectFixtures: ReadonlyArray<z.infer<typeof subjectListRowSchema>> = [
      ...[outpatientPatient, inpatientPatient, unrelatedPatient].map(patient => ({
        subject_kind: 'patient' as const, subject_id: patient.id, patient_id: patient.id,
      })),
      { subject_kind: 'outpatient', subject_id: outpatientContext!.case_id, patient_id: outpatientPatient.id },
      { subject_kind: 'inpatient', subject_id: admission.id, patient_id: inpatientPatient.id },
      { subject_kind: 'diagnostic-closure', subject_id: outpatientContext!.case_id, patient_id: unrelatedPatient.id },
      { subject_kind: 'care-plan', subject_id: 'shared-longitudinal-id', patient_id: unrelatedPatient.id },
      { subject_kind: 'diagnostic-closure', subject_id: 'shared-longitudinal-id', patient_id: unrelatedPatient.id },
    ]
    runtime.database.driver.exec(`
      CREATE TEMP TABLE temp_w4_system_subjects (
        workspace_id TEXT, epoch TEXT, subject_kind TEXT, subject_id TEXT, patient_id TEXT
      )
    `)
    for (const row of subjectFixtures) {
      runtime.database.driver.prepare('INSERT INTO temp_w4_system_subjects VALUES (?, ?, ?, ?, ?)').run(
        registrar.workspaceId, registrar.epoch, row.subject_kind, row.subject_id, row.patient_id,
      )
    }
    const actors: Array<{ readonly actor: ActorContext; readonly allowedPatientIds: readonly string[] }> = cases.map(({ scope, allowedPatientIds }) => ({
      actor: { ...baseActor, systemScope: scope }, allowedPatientIds,
    }))
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const cashier = (await runtime.identity.resolveSessionContext(new Headers({ cookie: cashierCookie }))).actor
    const cashierPatientIds = [outpatientPatient, inpatientPatient, unrelatedPatient]
      .filter(patient => access.evaluatePatientAccess(cashier, patient.id).canWrite).map(patient => patient.id)
    expect(cashierPatientIds).toContain(inpatientPatient.id)
    expect(cashierPatientIds).not.toContain(unrelatedPatient.id)
    actors.push({ actor: cashier, allowedPatientIds: cashierPatientIds })
    for (const { actor, allowedPatientIds } of actors) {
      const expectedIds = [...allowedPatientIds].toSorted()
      for (const mode of ['read', 'write'] as const) {
        const perItemIds = [outpatientPatient, inpatientPatient, unrelatedPatient]
          .filter(patient => {
            const decision = access.evaluateSubjectAccess(actor, { subjectKind: 'patient', subjectId: patient.id })
            return mode === 'read' ? decision.canRead : decision.canWrite
          })
          .map(patient => patient.id).toSorted()
        expect(perItemIds).toEqual(expectedIds)
        for (const polymorphic of [false, true]) {
          const predicate = access.buildSubjectAccessPredicate(actor, {
            workspaceIdExpr: 's.workspace_id',
            epochExpr: 's.epoch',
            subjectIdExpr: 's.subject_id',
            ...(polymorphic ? { subjectKindExpr: 's.subject_kind', patientIdExpr: 's.patient_id' } : {}),
          }, { ...(polymorphic ? {} : { subjectKind: 'patient' as const }), mode })
          const expectedKeys = subjectFixtures
            .filter(row => polymorphic || row.subject_kind === 'patient')
            .filter(row => {
              const decision = access.evaluateSubjectAccess(actor, {
                subjectKind: row.subject_kind, subjectId: row.subject_id, patientId: row.patient_id,
              })
              return mode === 'read' ? decision.canRead : decision.canWrite
            }).map(row => `${row.subject_kind}:${row.subject_id}`).toSorted()
          const rows = z.array(subjectListRowSchema).parse(runtime.database.driver.prepare(`
            SELECT s.subject_kind, s.subject_id, s.patient_id FROM temp_w4_system_subjects AS s
            WHERE s.workspace_id = ? AND s.epoch = ?
              ${polymorphic ? '' : "AND s.subject_kind = 'patient'"}
              AND (${predicate.sql})
            ORDER BY s.subject_kind, s.subject_id
          `).all(actor.workspaceId, actor.epoch, ...predicate.params))
          expect(
            rows.map(row => `${row.subject_kind}:${row.subject_id}`),
            `actor=${actor.roleCode} scope=${JSON.stringify(actor.systemScope)} mode=${mode} polymorphic=${polymorphic}`,
          ).toEqual(expectedKeys)
        }
      }
    }
  })

  it('uses one organization lookup and one combined patient unit-pool query per judgment', async () => {
    const { password, runtime } = await setupW4Runtime(cleanups, 'clinmesh-w4-1a-pool-queries-')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const actor = (await runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor
    const queries: string[] = []
    const database = new ClinMeshDatabase(
      instrumentSqliteDriver(runtime.database.driver, {
        observeStatement: measurement => { if (measurement.kind === 'query') queries.push(measurement.sql) },
        observeTransaction: () => {},
      }),
      runtime.database,
    )
    const access = new AccessJudgmentService({ database, fhir: new FhirRepository(database) })
    expect(access.evaluatePatientAccess(actor, 'patient-without-assignments')).toEqual({
      canRead: false, canWrite: false, source: 'denied',
    })
    expect(queries.filter(sql => sql.includes('FROM care_team_assignment'))).toHaveLength(2)
    expect(queries.filter(sql => sql.includes('FROM fhir_resource'))).toHaveLength(1)
    queries.length = 0
    access.buildPatientAccessPredicate(actor, {
      workspaceIdExpr: 'p.workspace_id', epochExpr: 'p.epoch', patientIdExpr: 'p.resource_id',
    })
    expect(queries).toHaveLength(1)
  })

  it('matches per-item evaluateSubjectAccess and evaluatePatientAccess identically across all roles/modes/subjectKinds and uses care_team_* indexes with patient_id lookup and zero SCAN on table or aliases', async () => {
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

    const patBackupActive = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试甲-备班生效' })
    const patBackupEnded = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试乙-备班已结束' })
    const patCardioClosurePool = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试丙-心内闭环池' })
    const patCardioPlanPool = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试丁-心内计划池' })
    const patEndoEscPool = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试戊-内分泌升级池' })
    const patOutpatientOnly = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试己-仅门诊单元池' })
    const patWithLocationPool = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试庚-带地点闭环池' })
    const patDirectBackup = await createSyntheticPatient({ runtime, registrarCookie, name: '下推测试辛-备班直管患者' })

    const allPatients = [
      patBackupActive,
      patBackupEnded,
      patCardioClosurePool,
      patCardioPlanPool,
      patEndoEscPool,
      patOutpatientOnly,
      patWithLocationPool,
      patDirectBackup,
    ]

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

    // 3. 心内闭环单元池（该患者没有直接 patient 单元池，用于核验 patient 主体逐条裁决与 SQL 一致）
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

    // 7. 带非空 location_id 的心内闭环单元池
    runtime.database.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id, status,
        readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
        assigned_by_actor_id, assigned_at, ended_at
      ) VALUES (
        'workspace-demo', 'epoch-1', 'sql-pool-loc-1', ?, 'diagnostic-closure', 'sql-cl-cardio-loc-pool',
        'unit-pool', 'dept-cardiology', 'loc-cardio-3', NULL, 'active',
        NULL, 'diagnostic-closure-open', 'Task/sql-cl-cardio-loc-pool', NULL,
        ?, '2026-08-24T01:00:00.000Z', NULL
      )
    `).run(patWithLocationPool.id, cardioDoc.actor.actorId)

    // 8. 备班直接接手 patient 主体
    writePort.recordBackupDoctorTakeover(endoBackupDoc.actor, {
      subjectKind: 'patient',
      subjectId: patDirectBackup.id,
      patientId: patDirectBackup.id,
      organizationId: 'dept-cardiology',
      practitionerRoleId: endoBackupDoc.practitionerRoleId,
    })

    // 构造涵盖全部主体类别（包含仅有闭环/计划单元池患者的 patient 主体行）的模拟主体表
    runtime.database.driver.exec(`
      CREATE TEMP TABLE temp_w4_subject_list (
        workspace_id TEXT NOT NULL,
        epoch TEXT NOT NULL,
        subject_kind TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        patient_id TEXT NOT NULL
      );
    `)
    const subjectFixtures: ReadonlyArray<z.infer<typeof subjectListRowSchema>> = [
      { subject_kind: 'diagnostic-closure', subject_id: 'sql-cl-backup-active', patient_id: patBackupActive.id },
      { subject_kind: 'diagnostic-closure', subject_id: 'sql-cl-backup-ended', patient_id: patBackupEnded.id },
      { subject_kind: 'diagnostic-closure', subject_id: 'sql-cl-cardio-pool', patient_id: patCardioClosurePool.id },
      { subject_kind: 'diagnostic-closure', subject_id: 'sql-cl-cardio-loc-pool', patient_id: patWithLocationPool.id },
      { subject_kind: 'care-plan', subject_id: 'sql-cp-cardio-pool', patient_id: patCardioPlanPool.id },
      { subject_kind: 'patient', subject_id: patBackupActive.id, patient_id: patBackupActive.id },
      { subject_kind: 'patient', subject_id: patCardioClosurePool.id, patient_id: patCardioClosurePool.id },
      { subject_kind: 'patient', subject_id: patCardioPlanPool.id, patient_id: patCardioPlanPool.id },
      { subject_kind: 'patient', subject_id: patEndoEscPool.id, patient_id: patEndoEscPool.id },
      { subject_kind: 'patient', subject_id: patWithLocationPool.id, patient_id: patWithLocationPool.id },
      { subject_kind: 'patient', subject_id: patDirectBackup.id, patient_id: patDirectBackup.id },
      { subject_kind: 'outpatient', subject_id: 'sql-op-cardio-only', patient_id: patOutpatientOnly.id },
    ]
    const insertSubject = runtime.database.driver.prepare(`
      INSERT INTO temp_w4_subject_list (workspace_id, epoch, subject_kind, subject_id, patient_id)
      VALUES ('workspace-demo', 'epoch-1', ?, ?, ?)
    `)
    for (const row of subjectFixtures) {
      insertSubject.run(row.subject_kind, row.subject_id, row.patient_id)
    }

    const runSubjectQuery = (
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
      const rows = z.array(subjectListRowSchema).parse(
        runtime.database.driver.prepare(`
          SELECT s.subject_kind, s.subject_id, s.patient_id
          FROM temp_w4_subject_list AS s
          WHERE s.workspace_id = 'workspace-demo'
            AND s.epoch = 'epoch-1'
            ${kindFilter}
            AND (${predicate.sql})
          ORDER BY s.subject_kind ASC, s.subject_id ASC
        `).all(...baseParams, ...predicate.params),
      )
      const total = countRowSchema.parse(
        runtime.database.driver.prepare(`
          SELECT COUNT(*) AS total
          FROM temp_w4_subject_list AS s
          WHERE s.workspace_id = 'workspace-demo'
            AND s.epoch = 'epoch-1'
            ${kindFilter}
            AND (${predicate.sql})
        `).get(...baseParams, ...predicate.params),
      ).total
      const plan = z.array(queryPlanRowSchema).parse(
        runtime.database.driver.prepare(`
          EXPLAIN QUERY PLAN
          SELECT s.subject_kind, s.subject_id, s.patient_id
          FROM temp_w4_subject_list AS s
          WHERE s.workspace_id = 'workspace-demo'
            AND s.epoch = 'epoch-1'
            ${kindFilter}
            AND (${predicate.sql})
        `).all(...baseParams, ...predicate.params),
      ).map(row => row.detail)
      expect(total).toBe(rows.length)
      return {
        keys: rows.map(r => `${r.subject_kind}:${r.subject_id}`),
        total,
        plan,
      }
    }

    // 1. 逐条裁决 vs SQL 下推全矩阵精确对照（覆盖全部 7 个岗位 × 2 种模式 × 4 种主体查询）
    const actorsToVerify = [
      { label: 'cardioDoc', actor: cardioDoc.actor, hasCareTeamClauses: true },
      { label: 'endoBackupDoc', actor: endoBackupDoc.actor, hasCareTeamClauses: true },
      { label: 'rootDoc', actor: rootDoc.actor, hasCareTeamClauses: true },
      { label: 'cardioNurse', actor: cardioNurseActor, hasCareTeamClauses: true },
      { label: 'rootNurse', actor: rootNurseActor, hasCareTeamClauses: true },
      { label: 'inpatientDoc', actor: inpatientDocActor, hasCareTeamClauses: true },
      { label: 'administrator', actor: adminActor, hasCareTeamClauses: false },
    ] as const

    for (const { label, actor, hasCareTeamClauses } of actorsToVerify) {
      for (const mode of ['read', 'write'] as const) {
        for (const subjectKind of [undefined, 'diagnostic-closure', 'care-plan', 'patient'] as const) {
          const sqlResult = runSubjectQuery(actor, { subjectKind, mode })
          const expectedKeys = subjectFixtures
            .filter(row => subjectKind === undefined || row.subject_kind === subjectKind)
            .filter((row) => {
              const decision = accessJudgment.evaluateSubjectAccess(actor, {
                subjectKind: row.subject_kind,
                subjectId: row.subject_id,
                patientId: row.patient_id,
              })
              return mode === 'read' ? decision.canRead : decision.canWrite
            })
            .map(row => `${row.subject_kind}:${row.subject_id}`)
            .toSorted()

          expect(
            sqlResult.keys,
            `SQL vs evaluateSubjectAccess mismatch for ${label} mode=${mode} kind=${subjectKind ?? 'polymorphic'}`,
          ).toEqual(expectedKeys)
          expect(sqlResult.total).toBe(expectedKeys.length)

          if (hasCareTeamClauses) {
            assertCareTeamQueryPlanUsesIndex(
              sqlResult.plan,
              `${label} mode=${mode} kind=${subjectKind ?? 'polymorphic'}`,
              { binding: subjectKind === 'patient' ? 'patient_id' : 'patient_or_subject_id' },
            )
          }
        }
      }
    }

    // 显式核验关键边界：
    // - cardioNurse 对仅有闭环/计划单元池（含非空 location_id）的患者，patient 主体列表与逐条裁决均可见
    expect(runSubjectQuery(cardioNurseActor, { subjectKind: 'patient', mode: 'read' }).keys).toEqual([
      `patient:${patCardioClosurePool.id}`,
      `patient:${patCardioPlanPool.id}`,
      `patient:${patWithLocationPool.id}`,
    ].toSorted())
    // - endoBackupDoc 在 patient 写列表只看到直接接手的 patDirectBackup，不包含仅接手闭环的 patBackupActive
    expect(runSubjectQuery(endoBackupDoc.actor, { subjectKind: 'patient', mode: 'write' }).keys).toEqual([
      `patient:${patDirectBackup.id}`,
    ])

    // 2. 患者级 SQL 下推（经真实 HTTP 患者检索接口）与 evaluatePatientAccess 精确对照
    const searchPatients = async (cookie: string) => {
      const res = await runtime.app.request(
        `/api/his/v1/patients?query=${encodeURIComponent('下推测试')}&page=1&pageSize=20`,
        { headers: { cookie } },
      )
      expect(res.status, await res.clone().text()).toBe(200)
      return patientSearchSchema.parse(await res.json())
    }

    for (const { label, actor, cookie } of [
      { label: 'endoBackupDoc', actor: endoBackupDoc.actor, cookie: endoBackupDoc.cookie },
      { label: 'cardioNurse', actor: cardioNurseActor, cookie: cardioNurse.cookie },
      { label: 'rootNurse', actor: rootNurseActor, cookie: rootNurse.cookie },
      { label: 'cardioDoc', actor: cardioDoc.actor, cookie: cardioDoc.cookie },
      { label: 'rootDoc', actor: rootDoc.actor, cookie: rootDoc.cookie },
    ]) {
      const searchResult = await searchPatients(cookie)
      const expectedPatientIds = allPatients
        .filter(patient => accessJudgment.evaluatePatientAccess(actor, patient.id).canRead)
        .map(patient => patient.id)
        .toSorted()
      expect(searchResult.total, `${label} patient search total`).toBe(expectedPatientIds.length)
      expect(searchResult.items.map(p => p.id).toSorted(), `${label} patient search items`).toEqual(expectedPatientIds)

      // 3. 患者级 EXPLAIN QUERY PLAN 断言：每条照护团队子查询行均命中 care_team_* 索引并同行为 patient_id=?
      const patientPlan = runtime.fhir.explainSearchPatientsMatchingPlan(
        { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
        {
          normalizedPrefix: '下推测试',
          extraPatientIds: [],
          page: 1,
          pageSize: 20,
          accessFilter: { actor, predicatePort: accessJudgment },
        },
      )
      assertCareTeamQueryPlanUsesIndex(patientPlan, `${label} patient search`, {
        binding: 'patient_id',
      })
    }
  })
})
