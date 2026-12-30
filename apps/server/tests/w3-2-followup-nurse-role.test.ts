import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apiErrorSchema, roleCodeSchema, sessionContextSchema } from '@clinmesh/contracts/his'
import { launchableRoleCodeSchema } from '@clinmesh/contracts/launch'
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
import { syntheticAccounts } from '../src/modules/identity/domain/accounts.ts'
import {
  LAUNCH_WORKBENCH_PATH_BY_ROLE,
  matchLaunchPractitionerRoles,
} from '../src/modules/identity/domain/launch-context.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import {
  createFollowupNurseAccountFixture,
  seedFollowupNurseRoleFixture,
} from './fixtures/followup-nurse.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const TARGET_MIGRATION = '0146_practitioner-role-followup-nurse.sql'

const tableNameRowSchema = z.object({ name: z.string() })
const foreignKeyRowSchema = z.object({ table: z.string(), from: z.string(), to: z.string() })
const countRowSchema = z.object({ total: z.number().int() })
const roleCodeRowSchema = z.object({ role_code: z.string() })
const tableSqlRowSchema = z.object({ sql: z.string() })

function findReferencingTables(database: ClinMeshDatabase, targetTable: string): string[] {
  const tables = z.array(tableNameRowSchema).parse(
    database.driver.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all(),
  )
  const referencing: string[] = []
  for (const { name } of tables) {
    const fks = z.array(foreignKeyRowSchema).parse(
      database.driver.pragma(`foreign_key_list("${name}")`),
    )
    if (fks.some(fk => fk.table === targetTable)) {
      referencing.push(name)
    }
  }
  return referencing
}

function seedBaselineWithAllReferencingTables(
  database: ClinMeshDatabase,
  options: { readonly includeFollowupNurseRole: boolean },
): void {
  const fixedTs = '2026-12-08T10:00:00.000Z'
  const fixedMs = Date.parse(fixedTs)
  const ws = 'ws-0146'
  const epoch = 'epoch-1'

  database.driver.prepare(
    "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000146' WHERE singleton = 1",
  ).run()

  database.driver.prepare(`
    INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
    VALUES (?, '0146 随访护士岗位迁移验证', ?, 1, ?)
  `).run(ws, epoch, fixedTs)

  database.driver.prepare(`
    INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
    VALUES (?, ?, 'active', 'scenario-0146', ?, ?)
  `).run(ws, epoch, fixedTs, fixedTs)

  database.driver.prepare(`
    INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
    VALUES (?, ?, 'run-0146', 'scenario-0146', 'active', ?)
  `).run(ws, epoch, fixedTs)

  database.driver.prepare(`
    INSERT INTO scenario_epoch_state (
      workspace_id, epoch, scenario_run_id, scenario_id,
      deterministic_seed, virtual_time, clock_revision, initial_state_hash
    ) VALUES (?, ?, 'run-0146', 'scenario-0146', 42, ?, 1, ?)
  `).run(ws, epoch, fixedTs, '0'.repeat(64))

  database.driver.prepare(`
    INSERT INTO outpatient_catalog (
      workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen, version, active, config_json
    ) VALUES (?, ?, 'dept-cardio', 'department', 'CARDIO', '心内科', 'Cardiology', 0, 1, 1, '{}')
  `).run(ws, epoch)

  // 基础账号与岗位绑定（覆盖已有岗位）
  database.driver.prepare(`
    INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at)
    VALUES
      ('user-doc-0146', '王医生', 'doc-0146@test.local', 1, NULL, ?, ?),
      ('user-admin-0146', '陈管理员', 'admin-0146@test.local', 1, NULL, ?, ?)
  `).run(fixedMs, fixedMs, fixedMs, fixedMs)

  database.driver.prepare(`
    INSERT INTO workspace_membership (membership_id, workspace_id, user_id, actor_id, status, created_at)
    VALUES
      ('mem-doc-0146', ?, 'user-doc-0146', 'actor-doc-0146', 'active', ?),
      ('mem-admin-0146', ?, 'user-admin-0146', 'actor-admin-0146', 'active', ?)
  `).run(ws, fixedTs, ws, fixedTs)

  database.driver.prepare(`
    INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
    VALUES (?, 'actor-clinician-assistant', 'agent', 'active', ?)
    ON CONFLICT (workspace_id, actor_id) DO NOTHING
  `).run(ws, fixedTs)

  database.driver.prepare(`
    INSERT INTO practitioner_role_binding (
      workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active
    ) VALUES
      (?, 'pr-doc-0146', 'prac-doc-0146', 'outpatient-doctor', 'dept-cardio', 'loc-doc-0146', 1),
      (?, 'pr-admin-0146', 'prac-admin-0146', 'administrator', 'org-hospital', 'loc-admin-0146', 1)
  `).run(ws, ws)

  // 引用表 1：membership_practitioner_role（及下游 auth_session_context）
  database.driver.prepare(`
    INSERT INTO membership_practitioner_role (membership_id, workspace_id, practitioner_role_id)
    VALUES
      ('mem-doc-0146', ?, 'pr-doc-0146'),
      ('mem-admin-0146', ?, 'pr-admin-0146')
  `).run(ws, ws)

  database.driver.prepare(`
    INSERT INTO session (id, expires_at, token, created_at, updated_at, ip_address, user_agent, user_id)
    VALUES ('sess-doc-0146', ?, 'tok-doc-0146', ?, ?, NULL, NULL, 'user-doc-0146')
  `).run(fixedMs + 3_600_000, fixedMs, fixedMs)

  database.driver.prepare(`
    INSERT INTO auth_session_context (session_id, membership_id, practitioner_role_id, updated_at)
    VALUES ('sess-doc-0146', 'mem-doc-0146', 'pr-doc-0146', ?)
  `).run(fixedTs)

  // 门诊病例（两条：一条走处方与撤回，一条走无需用药结论）
  database.driver.prepare(`
    INSERT INTO outpatient_case (
      workspace_id, epoch, case_id, scenario_run_id, patient_id, registration_id,
      encounter_id, account_id, department_id, location_id, initial_task_id,
      status, version, arrived_at, updated_at
    ) VALUES
      (?, ?, 'case-rx-0146', 'run-0146', 'pat-1', 'reg-1', 'enc-1', 'acct-1', 'dept-cardio', 'loc-doc-0146', 'task-init-1', 'first-visit', 1, ?, ?),
      (?, ?, 'case-nomed-0146', 'run-0146', 'pat-2', 'reg-2', 'enc-2', 'acct-2', 'dept-cardio', 'loc-doc-0146', 'task-init-2', 'first-visit', 1, ?, ?)
  `).run(ws, epoch, fixedTs, fixedTs, ws, epoch, fixedTs, fixedTs)

  // 引用表 2：outpatient_case_responsibility
  database.driver.prepare(`
    INSERT INTO outpatient_case_responsibility (
      workspace_id, epoch, case_id, practitioner_role_id, assigned_at
    ) VALUES
      (?, ?, 'case-rx-0146', 'pr-doc-0146', ?),
      (?, ?, 'case-nomed-0146', 'pr-doc-0146', ?)
  `).run(ws, epoch, fixedTs, ws, epoch, fixedTs)

  // 处方 + 引用表 3：prescription_authorship + 引用表 4：prescription_withdrawal
  if (options.includeFollowupNurseRole) {
    // 0203 在旧库升级时会自动回填 batch_id = COALESCE(batch_id, prescription_id)；
    // 全新建库路径在此写入等价 batch_id，保持 canonicalStateHash 一致。
    database.driver.prepare(`
      INSERT INTO prescription (
        workspace_id, epoch, prescription_id, case_id, prescription_number,
        status, version, authored_by, authored_at, signed_at, batch_id
      ) VALUES (?, ?, 'rx-0146', 'case-rx-0146', 'RX-20261208-0001', 'withdrawn', 1, 'actor-doc-0146', ?, ?, 'rx-0146')
    `).run(ws, epoch, fixedTs, fixedTs)
  } else {
    database.driver.prepare(`
      INSERT INTO prescription (
        workspace_id, epoch, prescription_id, case_id, prescription_number,
        status, version, authored_by, authored_at, signed_at
      ) VALUES (?, ?, 'rx-0146', 'case-rx-0146', 'RX-20261208-0001', 'signed', 1, 'actor-doc-0146', ?, ?)
    `).run(ws, epoch, fixedTs, fixedTs)
  }

  database.driver.prepare(`
    INSERT INTO prescription_authorship (
      workspace_id, epoch, prescription_id, authored_by_actor_id, authored_by_practitioner_role_id
    ) VALUES (?, ?, 'rx-0146', 'actor-doc-0146', 'pr-doc-0146')
  `).run(ws, epoch)

  database.driver.prepare(`
    INSERT INTO prescription_withdrawal (
      workspace_id, epoch, withdrawal_id, prescription_id, version,
      withdrawn_by_actor_id, withdrawn_by_practitioner_role_id, withdrawn_at
    ) VALUES (?, ?, 'rx-wd-0146', 'rx-0146', 1, 'actor-doc-0146', 'pr-doc-0146', ?)
  `).run(ws, epoch, fixedTs)

  // 引用表 5：no_medication_conclusion
  database.driver.prepare(`
    INSERT INTO no_medication_conclusion (
      workspace_id, epoch, conclusion_id, case_id, version,
      authored_by_actor_id, authored_by_practitioner_role_id, authored_at
    ) VALUES (?, ?, 'nomed-0146', 'case-nomed-0146', 1, 'actor-doc-0146', 'pr-doc-0146', ?)
  `).run(ws, epoch, fixedTs)

  // 引用表 6：agent_capability_grant
  database.driver.prepare(`
    INSERT INTO agent_client (
      workspace_id, agent_client_id, actor_id, name, status, created_by_actor_id, created_at
    ) VALUES (?, 'agent-client-0146', 'actor-agent-0146', 'Test Agent', 'active', 'actor-admin-0146', ?)
  `).run(ws, fixedTs)

  database.driver.prepare(`
    INSERT INTO agent_capability_grant (
      workspace_id, epoch, grant_id, token_hash, agent_client_id, scenario_run_id,
      practitioner_role_id, catalog_hash, policy_version, expires_at, revoked_at,
      created_by_actor_id, created_at, purpose
    ) VALUES (
      ?, ?, 'grant-0146', ?, 'agent-client-0146', 'run-0146',
      'pr-doc-0146', ?, 1, '2026-12-09T10:00:00.000Z', NULL,
      'actor-admin-0146', ?, 'assist'
    )
  `).run(ws, epoch, 'a'.repeat(64), 'b'.repeat(64), fixedTs)

  // 引用表 7：clinical_finding_link（覆盖 practitioner_role_id 与 revoked_by_practitioner_role_id 两条外键）
  database.driver.prepare(`
    INSERT INTO clinical_finding_link (
      workspace_id, epoch, link_id, patient_id, body_site_concept_code,
      earlier_observation_id, later_observation_id, earlier_source_ref, later_source_ref,
      decision, status, supersedes_link_id, note,
      actor_id, practitioner_id, practitioner_role_id, decided_at,
      revoked_at, revoked_by_actor_id, revoked_by_practitioner_role_id, updated_at
    ) VALUES
      (?, ?, 'lnk-active-0146', 'pat-1', '44029006',
       'obs-1', 'obs-2', 'DiagnosticReport/dr-1', 'DiagnosticReport/dr-2',
       'confirmed-same', 'active', NULL, '病灶对照确认',
       'actor-doc-0146', 'prac-doc-0146', 'pr-doc-0146', ?,
       NULL, NULL, NULL, ?),
      (?, ?, 'lnk-revoked-0146', 'pat-1', '44029006',
       'obs-3', 'obs-4', 'DiagnosticReport/dr-3', 'DiagnosticReport/dr-4',
       'confirmed-same', 'revoked', NULL, '已撤销病灶对照',
       'actor-doc-0146', 'prac-doc-0146', 'pr-doc-0146', ?,
       ?, 'actor-admin-0146', 'pr-admin-0146', ?)
  `).run(
    ws, epoch, fixedTs, fixedTs,
    ws, epoch, fixedTs, fixedTs, fixedTs,
  )

  if (options.includeFollowupNurseRole) {
    // 0148 在旧库升级时会自动回填上述 2 条已认领门诊病例的 unit-pool 与 outpatient-attending；
    // 全新建库路径在此写入完全等价的 4 条记录以覆盖第 8 张引用表并保持 canonicalStateHash 一致。
    database.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id,
        status, readonly_until, source_kind, source_reference,
        transferred_from_practitioner_role_id, assigned_by_actor_id, assigned_at, ended_at
      ) VALUES
        (?, ?, 'cta-backfill-op-pool-case-rx-0146', 'pat-1', 'outpatient', 'case-rx-0146',
         'unit-pool', 'dept-cardio', NULL, NULL,
         'ended', NULL, 'registration', 'Registration/reg-1',
         NULL, 'actor-admin-0146', ?, ?),
        (?, ?, 'cta-backfill-op-pool-case-nomed-0146', 'pat-2', 'outpatient', 'case-nomed-0146',
         'unit-pool', 'dept-cardio', NULL, NULL,
         'ended', NULL, 'registration', 'Registration/reg-2',
         NULL, 'actor-admin-0146', ?, ?),
        (?, ?, 'cta-backfill-op-attending-case-rx-0146', 'pat-1', 'outpatient', 'case-rx-0146',
         'outpatient-attending', 'dept-cardio', NULL, 'pr-doc-0146',
         'active', NULL, 'outpatient-claim', 'Encounter/enc-1',
         NULL, 'actor-doc-0146', ?, NULL),
        (?, ?, 'cta-backfill-op-attending-case-nomed-0146', 'pat-2', 'outpatient', 'case-nomed-0146',
         'outpatient-attending', 'dept-cardio', NULL, 'pr-doc-0146',
         'active', NULL, 'outpatient-claim', 'Encounter/enc-2',
         NULL, 'actor-doc-0146', ?, NULL)
    `).run(
      ws, epoch, fixedTs, fixedTs,
      ws, epoch, fixedTs, fixedTs,
      ws, epoch, fixedTs,
      ws, epoch, fixedTs,
    )

    seedFollowupNurseRoleFixture(database, {
      createdAt: fixedTs,
      displayName: '李随访护士',
      email: 'followup-nurse-0146@test.local',
      epoch,
      locationId: 'loc-followup-0146',
      locationName: '慢病随访工作区',
      organizationId: 'dept-cardio',
      suffix: '0146',
      workspaceId: ws,
    })
  }
}

describe('W3-2 & W4-24a followup-nurse role migration, contract, seeding, launch routing, and privilege boundary', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('rebuilds practitioner_role_binding with followup-nurse, preserves all referencing tables and FK checks, rolls back cleanly on failure, and keeps canonicalStateHash deterministic across fresh, upgrade, and backup/restore paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-2-followup-migration-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const preDir = join(dir, 'pre-0146')
    await mkdir(preDir)
    const preFiles = (await readdir(DRIZZLE_DIR))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < TARGET_MIGRATION)
      .toSorted()
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(preDir, file))))

    // 路径 1：全新建库，校验精确 DDL、CHECK 枚举约束与 STRICT 属性
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (freshDb.driver.open) freshDb.close() })

    const freshResult = applyMigrations(freshDb)
    expect(freshResult.applied).toContain(TARGET_MIGRATION)
    expect(freshResult.schemaVersion).toBe(expectedSchemaVersion())
    expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(freshDb.diagnostics().integrity).toBe('ok')
    expect(freshDb.diagnostics().foreignKeys).toBe(true)

    const tableSql = tableSqlRowSchema.parse(
      freshDb.driver.prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'practitioner_role_binding'",
      ).get(),
    ).sql
    expect(tableSql).toContain('STRICT')
    expect(tableSql).toContain("'followup-nurse'")

    // 验证全部引用 practitioner_role_binding 的既有表均纳入覆盖（含原有 6 张表、0142 clinical_finding_link、0148 care_team_assignment 与 0149 clinical_changeset_group / clinical_directive_receipt）
    const referencingTables = findReferencingTables(freshDb, 'practitioner_role_binding')
    expect(referencingTables).toEqual([
      'agent_capability_grant',
      'care_outreach_attempt',
      'care_plan',
      'care_plan_revision',
      'care_team_assignment',
      'care_work_item',
      'clinical_changeset_group',
      'clinical_directive_receipt',
      'clinical_finding_link',
      'diagnostic_closure',
      'diagnostic_closure_report_link',
      'duty_roster_entry',
      'membership_practitioner_role',
      'no_medication_conclusion',
      'no_medication_conclusion_withdrawal',
      'outpatient_case_responsibility',
      'prescription_authorship',
      'prescription_withdrawal',
    ])

    seedBaselineWithAllReferencingTables(freshDb, { includeFollowupNurseRole: true })
    seedPatientChannelPrincipals(freshDb)
    expect(freshDb.driver.prepare("SELECT status FROM prescription WHERE prescription_id = 'rx-0146'").get()).toEqual({ status: 'withdrawn' })

    // 拒绝非法岗位编码（含系统主体编码与未知编码）
    for (const invalidRole of ['followup-care-system', 'unknown-role', 'FOLLOWUP-NURSE']) {
      expect(() => freshDb.driver.prepare(`
        INSERT INTO practitioner_role_binding (
          workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active
        ) VALUES ('ws-0146', ?, 'prac-invalid', ?, 'dept-cardio', 'loc-invalid', 1)
      `).run(`pr-invalid-${invalidRole}`, invalidRole)).toThrow(/CHECK constraint failed/)
    }

    // 所有 11 个契约岗位均被数据库 CHECK 接受
    const insertedFollowupRow = roleCodeRowSchema.parse(
      freshDb.driver.prepare(
        "SELECT role_code FROM practitioner_role_binding WHERE workspace_id = 'ws-0146' AND practitioner_role_id = 'practitioner-role-followup-nurse-0146'",
      ).get(),
    )
    expect(insertedFollowupRow.role_code).toBe('followup-nurse')
    expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
    const freshHash = canonicalStateHash(freshDb)
    freshDb.close()

    // 路径 2：旧库（0146 之前）预置既有岗位绑定与全部 7 张引用表数据，先验失败回滚再验无损升级
    const legacyPath = join(dir, 'legacy.sqlite')
    const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (legacyDb.driver.open) legacyDb.close() })
    expect(applyMigrations(legacyDb, preDir).schemaVersion).toBe(preFiles.length)
    seedBaselineWithAllReferencingTables(legacyDb, { includeFollowupNurseRole: false })

    // 升级前拒绝 followup-nurse
    expect(() => legacyDb.driver.prepare(`
      INSERT INTO practitioner_role_binding (
        workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active
      ) VALUES ('ws-0146', 'pr-pre-reject', 'prac-pre', 'followup-nurse', 'dept-cardio', 'loc-pre', 1)
    `).run()).toThrow(/CHECK constraint failed/)

    // 失败回滚守卫：注入失败 SQL 时事务完整回滚且恢复 foreign_keys = ON
    const failingDir = join(dir, 'failing-0146')
    await mkdir(failingDir)
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(failingDir, file))))
    const migrationSql = await readFile(join(DRIZZLE_DIR, TARGET_MIGRATION), 'utf8')
    await writeFile(join(failingDir, TARGET_MIGRATION), `${migrationSql}\nSELECT * FROM nonexistent_w3_2_table;\n`)
    expect(() => applyMigrations(legacyDb, failingDir)).toThrow(/nonexistent_w3_2_table/)
    expect(legacyDb.diagnostics().foreignKeys).toBe(true)
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(countRowSchema.parse(
      legacyDb.driver.prepare('SELECT COUNT(*) AS total FROM practitioner_role_binding').get(),
    ).total).toBe(2)

    // 真实升级至最新版本
    const upgradeResult = applyMigrations(legacyDb)
    expect(upgradeResult).toEqual({
      applied: [TARGET_MIGRATION, '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(legacyDb.diagnostics().foreignKeys).toBe(true)
    expect(legacyDb.diagnostics().integrity).toBe('ok')
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])

    // 确认升级前预置的引用表（含 0148 自动回填的 care_team_assignment）数据完整无损，
    // 后续新增表在旧库升级后保持空表，且删除被引用的岗位行仍受外键保护
    const post0148EmptyTables = new Set([
      'no_medication_conclusion_withdrawal',
      'clinical_changeset_group', 'clinical_directive_receipt', 'duty_roster_entry',
      'diagnostic_closure', 'diagnostic_closure_report_link',
      'care_plan', 'care_plan_revision', 'care_work_item', 'care_outreach_attempt',
    ])
    for (const table of referencingTables) {
      const count = countRowSchema.parse(
        legacyDb.driver.prepare(`SELECT COUNT(*) AS total FROM "${table}"`).get(),
      ).total
      if (post0148EmptyTables.has(table)) {
        expect(count, `table ${table} introduced after 0148 should start empty after upgrade`).toBe(0)
      } else {
        expect(count, `table ${table} should retain seeded rows after rebuild`).toBeGreaterThanOrEqual(1)
      }
    }
    expect(countRowSchema.parse(
      legacyDb.driver.prepare('SELECT COUNT(*) AS total FROM auth_session_context').get(),
    ).total).toBe(1)
    expect(() => legacyDb.driver.prepare(
      "DELETE FROM practitioner_role_binding WHERE workspace_id = 'ws-0146' AND practitioner_role_id = 'pr-doc-0146'",
    ).run()).toThrow(/FOREIGN KEY constraint failed/)

    // 升级后插入与全新建库完全相同的随访护士岗位记录，比较 canonicalStateHash
    seedFollowupNurseRoleFixture(legacyDb, {
      createdAt: '2026-12-08T10:00:00.000Z',
      displayName: '李随访护士',
      email: 'followup-nurse-0146@test.local',
      epoch: 'epoch-1',
      locationId: 'loc-followup-0146',
      locationName: '慢病随访工作区',
      organizationId: 'dept-cardio',
      suffix: '0146',
      workspaceId: 'ws-0146',
    })
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(legacyDb.driver.prepare("SELECT status FROM prescription WHERE prescription_id = 'rx-0146'").get()).toEqual({ status: 'withdrawn' })
    const upgradedHash = canonicalStateHash(legacyDb)
    expect(upgradedHash).toBe(freshHash)

    // 路径 3：备份与恢复，canonicalStateHash 与外键一致性完全确定
    const backupPath = join(dir, 'backup.sqlite')
    const restoredPath = join(dir, 'restored.sqlite')
    expect(await backupDatabase(legacyDb, backupPath)).toMatchObject({
      canonicalStateHash: upgradedHash,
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
      canonicalStateHash: upgradedHash,
      integrity: 'ok',
      schemaVersion: expectedSchemaVersion(),
    })

    const restoredDb = openClinMeshDatabase({ databasePath: restoredPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (restoredDb.driver.open) restoredDb.close() })
    expect(restoredDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(restoredDb.diagnostics().integrity).toBe('ok')
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
    expect(canonicalStateHash(restoredDb)).toBe(upgradedHash)
  })

  it('provisions followup-nurse synthetic account, FHIR resources, conditional SSO launch routing, and privilege isolation in W4', async () => {
    // 契约枚举与合成演示账号边界（11 个合成账号含随访护士）
    expect(roleCodeSchema.options).toContain('followup-nurse')
    expect(roleCodeSchema.options).toHaveLength(11)
    expect(syntheticAccounts.some(account => account.roleCode === 'followup-nurse' && account.email === 'followup@demo.clinmesh.local')).toBe(true)
    expect(syntheticAccounts).toHaveLength(11)

    // 诊间拉起边界：W4-24a 启用 longitudinal-care 时开放 followup-nurse 落至 /care-operations；模块关闭时拦截
    expect(launchableRoleCodeSchema.safeParse('followup-nurse').success).toBe(true)
    expect(LAUNCH_WORKBENCH_PATH_BY_ROLE['followup-nurse']).toBe('/care-operations')
    const followupCandidate = {
      actorId: 'actor-followup-only',
      departmentId: 'organization-clinmesh',
      epoch: 'epoch-1',
      membershipId: 'membership-followup-only',
      practitionerId: 'practitioner-followup-only',
      practitionerName: '随访护士',
      practitionerRoleId: 'practitioner-role-followup-only',
      roleCode: 'followup-nurse' as const,
      scenarioRunId: 'run-1',
      wardId: 'location-followup-only',
      worldMode: 'sandbox' as const,
      workspaceId: 'workspace-demo',
    }
    expect(matchLaunchPractitionerRoles({
      candidates: [followupCandidate],
      longitudinalCareEnabled: true,
    })).toEqual({
      kind: 'selected',
      role: expect.objectContaining({
        practitionerRoleId: 'practitioner-role-followup-only',
        roleCode: 'followup-nurse',
      }),
    })
    expect(() => matchLaunchPractitionerRoles({
      candidates: [followupCandidate],
      longitudinalCareEnabled: false,
    })).toThrow(/No active launchable practitioner role|LAUNCH_ROLE_NOT_MATCHED/)

    const multiRoleDisabledLongitudinal = matchLaunchPractitionerRoles({
      candidates: [
        {
          actorId: 'actor-multi',
          departmentId: 'organization-clinmesh',
          epoch: 'epoch-1',
          membershipId: 'membership-multi',
          practitionerId: 'practitioner-multi',
          practitionerName: '兼职随访医生',
          practitionerRoleId: 'pr-followup',
          roleCode: 'followup-nurse',
          scenarioRunId: 'run-1',
          wardId: 'loc-followup',
          worldMode: 'sandbox',
          workspaceId: 'workspace-demo',
        },
        {
          actorId: 'actor-multi',
          departmentId: 'organization-clinmesh',
          epoch: 'epoch-1',
          membershipId: 'membership-multi',
          practitionerId: 'practitioner-multi',
          practitionerName: '兼职随访医生',
          practitionerRoleId: 'pr-outpatient',
          roleCode: 'outpatient-doctor',
          scenarioRunId: 'run-1',
          wardId: 'loc-outpatient',
          worldMode: 'sandbox',
          workspaceId: 'workspace-demo',
        },
      ],
      longitudinalCareEnabled: false,
    })
    expect(multiRoleDisabledLongitudinal).toEqual({
      kind: 'selected',
      role: expect.objectContaining({
        practitionerRoleId: 'pr-outpatient',
        roleCode: 'outpatient-doctor',
      }),
    })

    // 启动真实 full-hospital × sandbox 运行时验证 seedSyntheticAccounts 包含 followup-nurse 及 FHIR 资源
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-2-runtime-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const demoPassword = `Demo-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'w3-2-test-auth-secret-at-least-32-chars',
      cursorSecret: 'w3-2-test-cursor-secret-at-least-32-chars',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => runtime.close())

    const seededRoles = z.array(roleCodeRowSchema).parse(
      runtime.database.driver.prepare(
        "SELECT role_code FROM practitioner_role_binding WHERE workspace_id = 'workspace-demo'",
      ).all(),
    )
    expect(seededRoles.map(row => row.role_code)).toContain('followup-nurse')
    expect(seededRoles).toHaveLength(11)
    expect(runtime.fhir.exists({ epoch: 'epoch-1', workspaceId: 'workspace-demo' }, 'Practitioner', 'practitioner-followup-nurse')).toBe(true)
    expect(runtime.fhir.exists({ epoch: 'epoch-1', workspaceId: 'workspace-demo' }, 'PractitionerRole', 'practitioner-role-followup-nurse')).toBe(true)
    expect(runtime.fhir.exists({ epoch: 'epoch-1', workspaceId: 'workspace-demo' }, 'Location', 'location-followup-nurse')).toBe(true)

    // 合成随访护士账号可直接登录并进入随访工作项队列，同时被隔离在门诊/住院/临床签批外
    const seededSignIn = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ email: 'followup@demo.clinmesh.local', password: demoPassword }),
    })
    expect(seededSignIn.status).toBe(200)
    const seededCookie = seededSignIn.headers.get('set-cookie')?.split(';', 1)[0]
    expect(seededCookie).toBeDefined()
    const seededWorkItemsRes = await runtime.app.request('/api/his/v1/longitudinal/work-items', {
      headers: { cookie: seededCookie!, 'x-clinmesh-practitioner-role': 'practitioner-role-followup-nurse' },
    })
    expect(seededWorkItemsRes.status).toBe(200)
    for (const forbiddenPath of ['/api/his/v1/triage/queue', '/api/his/v1/doctor/queue', '/api/his/v1/inpatient/admissions']) {
      const forbiddenRes = await runtime.app.request(forbiddenPath, {
        headers: { cookie: seededCookie!, 'x-clinmesh-practitioner-role': 'practitioner-role-followup-nurse' },
      })
      expect(forbiddenRes.status).toBe(403)
      expect(apiErrorSchema.parse(await forbiddenRes.json())).toMatchObject({ error: { code: 'ROLE_NOT_ALLOWED' } })
    }

    // 1. 直接库 + FHIR 测试夹具（供 W3-3 / W3-4b 快速复用）
    const dbFixture = seedFollowupNurseRoleFixture(runtime.database, {
      displayName: '随访护士甲',
      fhir: runtime.fhir,
      suffix: 'a',
    })
    expect(dbFixture.roleCode).toBe('followup-nurse')
    expect(runtime.fhir.exists({ epoch: 'epoch-1', workspaceId: 'workspace-demo' }, 'Practitioner', dbFixture.practitionerId)).toBe(true)
    expect(runtime.fhir.exists({ epoch: 'epoch-1', workspaceId: 'workspace-demo' }, 'PractitionerRole', dbFixture.practitionerRoleId)).toBe(true)
    expect(runtime.fhir.exists({ epoch: 'epoch-1', workspaceId: 'workspace-demo' }, 'Location', dbFixture.locationId)).toBe(true)
    expect(runtime.database.driver.pragma('foreign_key_check')).toEqual([])

    // 2. 完整 HTTP 职工创建 + 激活 + 登录测试夹具（供需要会话 Cookie 的 W3-4b / W4 测试复用）
    const httpFixture = await createFollowupNurseAccountFixture(runtime, {
      adminPassword: demoPassword,
      displayName: '随访护士乙',
      suffix: 'b',
    })
    expect(httpFixture.roleCode).toBe('followup-nurse')
    expect(httpFixture.cookie.length).toBeGreaterThan(0)

    const contextResponse = await runtime.app.request('/api/auth/context', {
      headers: { cookie: httpFixture.cookie },
    })
    expect(contextResponse.status).toBe(200)
    const context = sessionContextSchema.parse(await contextResponse.json())
    expect(context.actor.roleCode).toBe('followup-nurse')
    expect(context.actor.practitionerRoleId).toBe(httpFixture.practitionerRoleId)
    expect(context.availableRoles).toEqual([
      expect.objectContaining({
        code: 'followup-nurse',
        id: httpFixture.practitionerRoleId,
        practitionerId: httpFixture.practitionerId,
      }),
    ])

    // 通用全岗位只读接口可正常解析 followup-nurse 身份
    const clockResponse = await runtime.app.request('/api/his/v1/workspace/clock', {
      headers: { cookie: httpFixture.cookie },
    })
    expect(clockResponse.status).toBe(200)

    // 未授权业务接口仍按既有岗位守卫拒绝（403 ROLE_NOT_ALLOWED）
    const deniedResponse = await runtime.app.request('/api/his/v1/triage/queue', {
      headers: { cookie: httpFixture.cookie },
    })
    expect(deniedResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedResponse.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })
  })
})
