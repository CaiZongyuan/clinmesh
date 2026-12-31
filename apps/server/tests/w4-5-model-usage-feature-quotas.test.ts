import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PRACTITIONER_ROLE_HEADER,
  apiErrorSchema,
  sessionContextResponseSchema,
} from '@clinmesh/contracts/his'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations'
import {
  modelUsageControlSchema,
  modelUsageFeatureQuotaUpdateResponseSchema,
  modelUsageFeatureQuotasResponseSchema,
  unknownModelTokenUsage,
  type ModelUsageFeature,
  type ModelUsageUrgency,
} from '@clinmesh/contracts/model-usage'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { beginChatCompletionUsage, settleChatCompletionUsage } from '../src/infrastructure/ai/openai-chat-completions.ts'
import {
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  restoreDatabase,
  type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { ModelUsageControlError, ModelUsageService } from '../src/modules/agent-runtime/index.ts'
import { runCli } from '../../cli/src/cli.ts'
import { createRuntimeDependencies } from '../../cli/src/runtime.ts'
import type { HumanProfile, ProfileStore } from '../../cli/src/profile-store.ts'
import { createClinMeshRuntime as createProductionClinMeshRuntime } from '../src/runtime.ts'
import { signIn } from './fixtures/consultation.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const TARGET_MIGRATION = '0149_model-usage-feature-quotas.sql'

const tableNameRowSchema = z.object({ name: z.string() })
const foreignKeyRowSchema = z.object({ table: z.string(), from: z.string(), to: z.string() })
const tableSqlRowSchema = z.object({ sql: z.string() })
const queryPlanRowSchema = z.object({ detail: z.string() })
const controlRowSchema = z.object({
  scope_id: z.string(),
  scope_kind: z.string(),
  workspace_id: z.string().nullable(),
  feature: z.string().nullable(),
  priority: z.string().nullable(),
  concurrency_limit: z.number().int().nullable(),
  background_share_percent: z.number().int().nullable(),
  enabled: z.number().int(),
  request_limit: z.number().int().nullable(),
  automatic_retries: z.number().int(),
  version: z.number().int(),
  requests_started_at: z.string().nullable(),
  used: z.number().int(),
  reserved: z.number().int(),
})
const rejectionRowSchema = z.object({
  workspace_id: z.string(),
  code: z.string(),
  scope: z.string(),
  feature: z.string().nullable(),
  rejected_at: z.string(),
  dimension: z.string().nullable(),
  remaining: z.number().nullable(),
  required: z.number().nullable(),
})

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

function seedLegacyUsageData(
  database: ClinMeshDatabase,
  options: { readonly postRebuild: boolean },
): void {
  const fixedTs = '2026-12-09T09:00:00.000Z'
  const ws = 'ws-0149'
  const epoch = 'epoch-1'
  const wsScope = `workspace:${ws}`

  database.driver.prepare(
    "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000149' WHERE singleton = 1",
  ).run()

  database.driver.prepare(`
    INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
    VALUES (?, '0149 模型配额迁移测试工作区', ?, 1, ?)
  `).run(ws, epoch, fixedTs)

  database.driver.prepare(`
    INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
    VALUES (?, 'actor-clinician-assistant', 'agent', 'active', ?)
    ON CONFLICT (workspace_id, actor_id) DO NOTHING
  `).run(ws, fixedTs)

  database.driver.prepare(`
    UPDATE model_usage_control
    SET enabled = 1, request_limit = 20, automatic_retries = 1, version = 3,
        requests_started_at = ?, used = 4, reserved = 1
    WHERE scope_id = 'deployment'
  `).run(fixedTs)

  if (options.postRebuild) {
    database.driver.prepare(`
      INSERT INTO model_usage_control (
        scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent,
        enabled, request_limit, automatic_retries, version, requests_started_at, used, reserved
      ) VALUES (?, 'workspace', ?, NULL, NULL, NULL, 50, 1, 10, 1, 2, ?, 2, 1)
    `).run(wsScope, ws, fixedTs)
  } else {
    database.driver.prepare(`
      INSERT INTO model_usage_control (
        scope_id, enabled, request_limit, automatic_retries, version, requests_started_at, used, reserved
      ) VALUES (?, 1, 10, 1, 2, ?, 2, 1)
    `).run(wsScope, fixedTs)
  }

  database.driver.prepare(`
    UPDATE model_usage_dimension
    SET limit_value = 50000, started_at = ?, used = 1200
    WHERE scope_id = 'deployment' AND dimension = 'tokens'
  `).run(fixedTs)
  database.driver.prepare(`
    UPDATE model_usage_dimension
    SET limit_value = 5000000, started_at = ?, used = 120000
    WHERE scope_id = 'deployment' AND dimension = 'cny'
  `).run(fixedTs)
  database.driver.prepare(`
    INSERT INTO model_usage_dimension (scope_id, dimension, limit_value, started_at, used)
    VALUES
      (?, 'tokens', 10000, ?, 500),
      (?, 'cny', 1000000, ?, 50000)
  `).run(wsScope, fixedTs, wsScope, fixedTs)

  database.driver.prepare(`
    INSERT INTO model_usage_attempt (
      attempt_id, workspace_id, epoch, case_id, feature, provider, requested_model, actual_model,
      status, started_at, record_json
    ) VALUES (?, ?, ?, NULL, 'patient_persona', 'synthetic', 'model-a', NULL, 'in-flight', ?, '{}')
  `).run('attempt-0149-1', ws, epoch, fixedTs)

  database.driver.prepare(`
    INSERT INTO model_usage_request_reservation (attempt_id, scope_id, state)
    VALUES
      ('attempt-0149-1', 'deployment', 'reserved'),
      ('attempt-0149-1', ?, 'reserved')
  `).run(wsScope)

  database.driver.prepare(`
    INSERT INTO model_usage_dimension_reservation (attempt_id, scope_id, dimension, amount, state)
    VALUES
      ('attempt-0149-1', 'deployment', 'tokens', 300, 'reserved'),
      ('attempt-0149-1', ?, 'tokens', 300, 'reserved'),
      ('attempt-0149-1', 'deployment', 'cny', 30000, 'reserved'),
      ('attempt-0149-1', ?, 'cny', 30000, 'reserved')
  `).run(wsScope, wsScope)

  if (options.postRebuild) {
    database.driver.prepare(`
      INSERT INTO model_usage_control_rejection (
        workspace_id, code, scope, feature, rejected_at, dimension, remaining, required
      ) VALUES (?, 'MODEL_REQUEST_LIMIT', 'workspace', NULL, ?, 'requests', 0, 1)
    `).run(ws, fixedTs)
  } else {
    database.driver.prepare(`
      INSERT INTO model_usage_control_rejection (
        workspace_id, code, scope, rejected_at, dimension, remaining, required
      ) VALUES (?, 'MODEL_REQUEST_LIMIT', 'workspace', ?, 'requests', 0, 1)
    `).run(ws, fixedTs)
  }
}

describe('W4-5 model usage feature quotas migration and STRICT table constraints', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('rebuilds model_usage_control and model_usage_control_rejection as STRICT with deterministic canonicalStateHash across fresh, upgrade, and backup/restore paths and enforces all constraints', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w4-5-migration-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const preDir = join(dir, 'pre-0149')
    await mkdir(preDir)
    const preFiles = (await readdir(DRIZZLE_DIR))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < TARGET_MIGRATION)
      .toSorted()
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(preDir, file))))

    // 路径 1：全新建库
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (freshDb.driver.open) freshDb.close() })

    const freshResult = applyMigrations(freshDb)
    expect(freshResult.applied).toContain(TARGET_MIGRATION)
    expect(freshResult.schemaVersion).toBe(expectedSchemaVersion())
    expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(freshDb.diagnostics().integrity).toBe('ok')
    expect(freshDb.diagnostics().foreignKeys).toBe(true)

    for (const table of ['model_usage_control', 'model_usage_control_rejection'] as const) {
      const ddl = tableSqlRowSchema.parse(
        freshDb.driver.prepare(
          "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?",
        ).get(table),
      ).sql
      expect(ddl, `${table} must be STRICT`).toContain('STRICT')
    }

    // 验证全部引用 model_usage_control 的子表仍指向新表
    expect(findReferencingTables(freshDb, 'model_usage_control')).toEqual([
      'model_usage_dimension',
      'model_usage_request_reservation',
    ])

    // 验证在途尝试计数查询命中部分索引 model_usage_attempt_in_flight_feature
    const plan = z.array(queryPlanRowSchema).parse(
      freshDb.driver.prepare(`
        EXPLAIN QUERY PLAN
        SELECT COUNT(*) FROM model_usage_attempt
        WHERE workspace_id = 'ws-0149' AND feature = 'clinical_digest' AND status = 'in-flight'
      `).all(),
    )
    expect(plan.some(row => row.detail.includes('model_usage_attempt_in_flight_feature'))).toBe(true)

    seedLegacyUsageData(freshDb, { postRebuild: true })
    seedPatientChannelPrincipals(freshDb)
    expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
    const freshHash = canonicalStateHash(freshDb)

    // 校验所有直接写库的 STRICT 类型与 CHECK 反例均被数据库拒绝
    // 1. STRICT 类型拒绝：整型列写入浮点数或字符串
    expect(() => freshDb.driver.exec(
      "UPDATE model_usage_control SET used = 0.5 WHERE scope_id = 'workspace:ws-0149'",
    )).toThrow(/cannot store REAL value in INTEGER column/)
    expect(() => freshDb.driver.exec(
      "UPDATE model_usage_control SET background_share_percent = 'fifty' WHERE scope_id = 'workspace:ws-0149'",
    )).toThrow(/cannot store TEXT value in INTEGER column/)
    expect(() => freshDb.driver.exec(
      "UPDATE model_usage_control_rejection SET remaining = 'bad' WHERE workspace_id = 'ws-0149'",
    )).toThrow(/cannot store TEXT value in REAL column/)

    // 2. 功能范围缺优先级
    expect(() => freshDb.driver.prepare(`
      INSERT INTO model_usage_control (
        scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent
      ) VALUES ('feature:ws-0149:clinical_digest', 'feature', 'ws-0149', 'clinical_digest', NULL, 2, NULL)
    `).run()).toThrow(/CHECK constraint failed/)

    // 3. 功能范围带后台占比
    expect(() => freshDb.driver.prepare(`
      INSERT INTO model_usage_control (
        scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent
      ) VALUES ('feature:ws-0149:clinical_digest', 'feature', 'ws-0149', 'clinical_digest', 'background', 2, 50)
    `).run()).toThrow(/CHECK constraint failed/)

    // 4. 范围编号与工作区或功能不一致
    expect(() => freshDb.driver.prepare(`
      INSERT INTO model_usage_control (
        scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent
      ) VALUES ('feature:ws-other:clinical_digest', 'feature', 'ws-0149', 'clinical_digest', 'background', NULL, NULL)
    `).run()).toThrow(/CHECK constraint failed/)
    expect(() => freshDb.driver.prepare(`
      INSERT INTO model_usage_control (
        scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent
      ) VALUES ('feature:ws-0149:other_feature', 'feature', 'ws-0149', 'clinical_digest', 'background', NULL, NULL)
    `).run()).toThrow(/CHECK constraint failed/)
    expect(() => freshDb.driver.prepare(`
      INSERT INTO model_usage_control (
        scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent
      ) VALUES ('workspace:ws-other', 'workspace', 'ws-0149', NULL, NULL, NULL, 50)
    `).run()).toThrow(/CHECK constraint failed/)

    // 5. 并发上限为 0 或超过 1024 或挂在工作区范围上
    expect(() => freshDb.driver.prepare(`
      INSERT INTO model_usage_control (
        scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent
      ) VALUES ('feature:ws-0149:clinical_digest', 'feature', 'ws-0149', 'clinical_digest', 'background', 0, NULL)
    `).run()).toThrow(/CHECK constraint failed/)
    expect(() => freshDb.driver.prepare(`
      INSERT INTO model_usage_control (
        scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent
      ) VALUES ('feature:ws-0149:clinical_digest', 'feature', 'ws-0149', 'clinical_digest', 'background', 1025, NULL)
    `).run()).toThrow(/CHECK constraint failed/)
    expect(() => freshDb.driver.prepare(`
      UPDATE model_usage_control SET concurrency_limit = 2 WHERE scope_id = 'workspace:ws-0149'
    `).run()).toThrow(/CHECK constraint failed/)

    // 6. 后台占比超过 100、小于 0 或在工作区/部署范围为空
    expect(() => freshDb.driver.prepare(`
      UPDATE model_usage_control SET background_share_percent = 101 WHERE scope_id = 'workspace:ws-0149'
    `).run()).toThrow(/CHECK constraint failed/)
    expect(() => freshDb.driver.prepare(`
      UPDATE model_usage_control SET background_share_percent = -1 WHERE scope_id = 'deployment'
    `).run()).toThrow(/CHECK constraint failed/)
    expect(() => freshDb.driver.prepare(`
      UPDATE model_usage_control SET background_share_percent = NULL WHERE scope_id = 'workspace:ws-0149'
    `).run()).toThrow(/CHECK constraint failed/)

    // 7. 功能范围拒绝记录缺功能
    expect(() => freshDb.driver.prepare(`
      UPDATE model_usage_control_rejection
      SET scope = 'feature', feature = NULL, dimension = 'concurrency'
      WHERE workspace_id = 'ws-0149'
    `).run()).toThrow(/CHECK constraint failed/)

    // 8. 合法的功能范围行与功能拒绝记录写入成功
    freshDb.driver.prepare(`
      INSERT INTO model_usage_control (
        scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent
      ) VALUES ('feature:ws-0149:clinical_digest', 'feature', 'ws-0149', 'clinical_digest', 'background', 2, NULL)
    `).run()
    freshDb.driver.prepare(`
      UPDATE model_usage_control_rejection
      SET code = 'MODEL_CONCURRENCY_LIMIT', scope = 'feature', feature = 'clinical_digest',
          dimension = 'concurrency', remaining = 0, required = 1
      WHERE workspace_id = 'ws-0149'
    `).run()
    freshDb.close()

    // 路径 2：旧库（0149 之前）预置既有配额、维度、预占与拒绝记录，先验失败回滚再验无损升级
    const legacyPath = join(dir, 'legacy.sqlite')
    const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (legacyDb.driver.open) legacyDb.close() })
    expect(applyMigrations(legacyDb, preDir).schemaVersion).toBe(preFiles.length)
    seedLegacyUsageData(legacyDb, { postRebuild: false })

    // 失败回滚守卫：注入失败 SQL 时事务完整回滚且恢复 foreign_keys = ON
    const failingDir = join(dir, 'failing-0149')
    await mkdir(failingDir)
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(failingDir, file))))
    const migrationSql = await readFile(join(DRIZZLE_DIR, TARGET_MIGRATION), 'utf8')
    await writeFile(join(failingDir, TARGET_MIGRATION), `${migrationSql}\nSELECT * FROM nonexistent_w4_5_table;\n`)
    expect(() => applyMigrations(legacyDb, failingDir)).toThrow(/nonexistent_w4_5_table/)
    expect(legacyDb.diagnostics().foreignKeys).toBe(true)
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])

    // 真实升级至最新版本
    const upgradeResult = applyMigrations(legacyDb)
    expect(upgradeResult).toEqual({
      applied: [TARGET_MIGRATION, '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(legacyDb.diagnostics().foreignKeys).toBe(true)
    expect(legacyDb.diagnostics().integrity).toBe('ok')
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])

    // 核对旧行数据原样保留，workspace_id 与 scope_kind 正确拆出，background_share_percent 默认 50
    const deploymentRow = controlRowSchema.parse(
      legacyDb.driver.prepare("SELECT * FROM model_usage_control WHERE scope_id = 'deployment'").get(),
    )
    expect(deploymentRow).toMatchObject({
      scope_id: 'deployment',
      scope_kind: 'deployment',
      workspace_id: null,
      feature: null,
      priority: null,
      concurrency_limit: null,
      background_share_percent: 50,
      enabled: 1,
      request_limit: 20,
      version: 3,
      used: 4,
      reserved: 1,
    })
    const workspaceRow = controlRowSchema.parse(
      legacyDb.driver.prepare("SELECT * FROM model_usage_control WHERE scope_id = 'workspace:ws-0149'").get(),
    )
    expect(workspaceRow).toMatchObject({
      scope_id: 'workspace:ws-0149',
      scope_kind: 'workspace',
      workspace_id: 'ws-0149',
      feature: null,
      priority: null,
      concurrency_limit: null,
      background_share_percent: 50,
      enabled: 1,
      request_limit: 10,
      version: 2,
      used: 2,
      reserved: 1,
    })
    const rejectionRow = rejectionRowSchema.parse(
      legacyDb.driver.prepare("SELECT * FROM model_usage_control_rejection WHERE workspace_id = 'ws-0149'").get(),
    )
    expect(rejectionRow).toMatchObject({
      workspace_id: 'ws-0149',
      code: 'MODEL_REQUEST_LIMIT',
      scope: 'workspace',
      feature: null,
      dimension: 'requests',
      remaining: 0,
      required: 1,
    })

    // 删除被子表引用的配额行仍受外键保护
    expect(() => legacyDb.driver.prepare(
      "DELETE FROM model_usage_control WHERE scope_id = 'workspace:ws-0149'",
    ).run()).toThrow(/FOREIGN KEY constraint failed/)

    const upgradedHash = canonicalStateHash(legacyDb)
    expect(upgradedHash).toBe(freshHash)

    // 路径 3：备份与恢复，canonicalStateHash 确定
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
})

describe('W4-5 model usage 3-tier admission, concurrency limits, background share protection, and admin catalog operations', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  const ORIGIN = 'http://localhost'

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setupRuntime(extra: Partial<Parameters<typeof createTestClinMeshRuntime>[0]> = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w4-5-runtime-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'synthetic-w4-5-auth-secret-at-least-32-chars',
      cursorSecret: 'synthetic-w4-5-cursor-secret-at-least-32-chars',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: 'Synthetic-Demo-Password-2026!',
      migrationMode: 'apply',
      trustedOrigins: [ORIGIN],
      ...extra,
    })
    cleanups.push(() => runtime.close())
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    return { runtime, adminCookie, doctorCookie }
  }

  async function setupProductionRuntime(extra: Partial<Parameters<typeof createProductionClinMeshRuntime>[0]> = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w4-5-prod-runtime-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const password = `Synthetic-Prod-${randomUUID()}-Aa1!`
    const runtime = await createProductionClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'synthetic-w4-5-auth-secret-at-least-32-chars',
      cursorSecret: 'synthetic-w4-5-cursor-secret-at-least-32-chars',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: [ORIGIN],
      ...extra,
    })
    cleanups.push(() => runtime.close())
    const login = async (email: string) => {
      const response = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ email, password }),
      })
      expect(response.status).toBe(200)
      const cookie = response.headers.get('set-cookie')?.split(';', 1)[0]
      expect(cookie).toBeTruthy()
      const contextRes = await runtime.app.request('/api/auth/context', {
        headers: { cookie: cookie! },
      })
      expect(contextRes.status).toBe(200)
      const contextBody = sessionContextResponseSchema.parse(await contextRes.json())
      expect(contextBody.actor.practitionerRoleId).toBeTruthy()
      return {
        cookie: cookie!,
        practitionerRoleId: contextBody.actor.practitionerRoleId!,
      }
    }
    const admin = await login('admin@demo.clinmesh.local')
    const doctor = await login('doctor@demo.clinmesh.local')
    return { runtime, admin, doctor }
  }

  function makeUsageContext(taskId = randomUUID()) {
    return {
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      taskId,
      stage: 'w4-5-test',
      trigger: 'automatic' as const,
      sources: [],
    }
  }

  async function updateWorkspaceControl(
    runtime: Awaited<ReturnType<typeof createProductionClinMeshRuntime>>,
    adminCookie: string,
    patch: {
      enabled?: boolean
      requests?: number | null
      tokens?: number | null
      cny?: number | null
      automaticRetries?: boolean
      backgroundSharePercent?: number
    },
  ) {
    const readRes = await runtime.app.request('/api/model-usage/control', {
      headers: { cookie: adminCookie },
    })
    expect(readRes.status).toBe(200)
    const current = modelUsageControlSchema.parse(await readRes.json())
    const putRes = await runtime.app.request('/api/model-usage/control', {
      method: 'PUT',
      headers: {
        cookie: adminCookie,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersion: current.workspace.version,
        enabled: current.workspace.enabled,
        requests: current.workspace.requests,
        automaticRetries: current.workspace.automaticRetries,
        ...patch,
      }),
    })
    expect(putRes.status).toBe(200)
    return modelUsageControlSchema.parse(await putRes.json())
  }

  async function updateFeatureQuota(
    runtime: Awaited<ReturnType<typeof createProductionClinMeshRuntime>>,
    adminCookie: string,
    feature: ModelUsageFeature,
    body: Record<string, unknown>,
    idempotencyKey = randomUUID(),
    practitionerRoleId?: string,
  ) {
    return runtime.app.request(`/api/his/v1/admin/model-usage/feature-quotas/${feature}`, {
      method: 'PUT',
      headers: {
        cookie: adminCookie,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
        ...(practitionerRoleId === undefined ? {} : { [PRACTITIONER_ROLE_HEADER]: practitionerRoleId }),
      },
      body: JSON.stringify(body),
    })
  }

  function requireModelUsage(runtime: Awaited<ReturnType<typeof createProductionClinMeshRuntime>>): ModelUsageService {
    const service = runtime.agentRuntime.modelUsage
    if (!(service instanceof ModelUsageService)) {
      throw new Error('Expected concrete ModelUsageService on runtime.agentRuntime')
    }
    return service
  }

  function beginAndSettleCall(
    runtime: Awaited<ReturnType<typeof createProductionClinMeshRuntime>>,
    feature: ModelUsageFeature,
    options: {
      urgency?: ModelUsageUrgency
      inputTokens?: number
      outputTokens?: number
      settle?: boolean
    } = {},
  ): string {
    const modelUsage = requireModelUsage(runtime)
    const attemptId = modelUsage.begin({
      context: makeUsageContext(),
      feature,
      provider: 'synthetic',
      model: 'bounded-synthetic',
      outputLimit: options.outputTokens ?? null,
      kind: 'initial',
      ...(options.urgency === undefined ? {} : { urgency: options.urgency }),
      ...(options.inputTokens !== undefined && options.outputTokens !== undefined
        ? {
            reservationBoundary: {
              adapter: 'openai-chat',
              version: 'synthetic-v1',
              inputTokens: options.inputTokens,
              outputTokens: options.outputTokens,
              reason: null,
            },
          }
        : {}),
    })
    if (options.settle !== false) {
      const totalTokens = options.inputTokens !== undefined && options.outputTokens !== undefined
        ? options.inputTokens + options.outputTokens
        : null
      modelUsage.settle(attemptId, {
        status: 'succeeded',
        dispatch: 'dispatched',
        usage: {
          ...unknownModelTokenUsage,
          ...(options.inputTokens === undefined ? {} : { inputTokens: options.inputTokens }),
          ...(options.outputTokens === undefined ? {} : { outputTokens: options.outputTokens }),
          ...(totalTokens === null ? {} : { totalTokens }),
          mapping: totalTokens === null ? 'unknown' : 'openai-v1',
        },
      })
    }
    return attemptId
  }

  it('enforces feature request/token/cny/disabled quotas without auto-creating rows or impacting interactive features', async () => {
    const { runtime, adminCookie } = await setupRuntime({
      modelPricing: {
        prices: [{
          provider: 'synthetic',
          model: 'bounded-synthetic',
          version: 'synthetic-v1',
          currency: 'CNY',
          rates: { input: 10_000, output: 10_000 },
        }],
        exchangeRates: [],
      },
    })

    // 未配置功能时不自动建行，查询返回全部 27 个功能及默认优先级
    const initialListRes = await runtime.app.request('/api/his/v1/admin/model-usage/feature-quotas', {
      headers: { cookie: adminCookie },
    })
    expect(initialListRes.status).toBe(200)
    const initialList = modelUsageFeatureQuotasResponseSchema.parse(await initialListRes.json())
    expect(initialList.items).toHaveLength(27)
    expect(initialList.items.some(item => item.feature === 'previsit_patient')).toBe(true)
    expect(initialList.items.every(item => !item.configured && item.version === 0)).toBe(true)
    expect(initialList.items.find(item => item.feature === 'clinical_digest')).toMatchObject({
      priority: 'background',
      defaultPriority: 'background',
      enabled: true,
      requests: null,
      concurrencyLimit: null,
    })
    expect(initialList.items.find(item => item.feature === 'clinician_assistant')).toMatchObject({
      priority: 'interactive',
      defaultPriority: 'interactive',
    })
    const featureRowCountBefore = z.object({ count: z.number().int() }).parse(
      runtime.database.driver.prepare(
        "SELECT COUNT(*) AS count FROM model_usage_control WHERE scope_kind = 'feature'",
      ).get(),
    ).count
    expect(featureRowCountBefore).toBe(0)

    // 即使调用未配置的功能也不自动建行
    beginAndSettleCall(runtime, 'previsit_intake')
    const featureRowCountAfterCall = z.object({ count: z.number().int() }).parse(
      runtime.database.driver.prepare(
        "SELECT COUNT(*) AS count FROM model_usage_control WHERE scope_kind = 'feature'",
      ).get(),
    ).count
    expect(featureRowCountAfterCall).toBe(0)

    // 为 clinical_digest 设置请求上限 2
    const setRes = await updateFeatureQuota(runtime, adminCookie, 'clinical_digest', {
      expectedVersion: 0,
      requests: 2,
    })
    expect(setRes.status).toBe(200)
    const setData = modelUsageFeatureQuotaUpdateResponseSchema.parse(await setRes.json())
    expect(setData.data).toMatchObject({
      feature: 'clinical_digest',
      configured: true,
      priority: 'background',
      enabled: true,
      requests: 2,
      version: 1,
      used: 0,
      reserved: 0,
      remaining: 2,
    })

    // 前 2 次放行，第 3 次被拒（MODEL_REQUEST_LIMIT，范围为 feature）
    beginAndSettleCall(runtime, 'clinical_digest')
    beginAndSettleCall(runtime, 'clinical_digest')
    let caught: unknown
    try {
      beginAndSettleCall(runtime, 'clinical_digest')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ModelUsageControlError)
    expect(caught).toMatchObject({
      code: 'MODEL_REQUEST_LIMIT',
      scope: 'feature',
      feature: 'clinical_digest',
      dimension: 'requests',
      remaining: 0,
      required: 1,
    })

    // 拒绝记录持久化了新范围与功能名
    const controlAfterReject = modelUsageControlSchema.parse(await (
      await runtime.app.request('/api/model-usage/control', { headers: { cookie: adminCookie } })
    ).json())
    expect(controlAfterReject.lastRejection).toMatchObject({
      code: 'MODEL_REQUEST_LIMIT',
      scope: 'feature',
      feature: 'clinical_digest',
      dimension: 'requests',
      remaining: 0,
      required: 1,
    })

    // 前台功能不受其他功能配额影响
    expect(() => beginAndSettleCall(runtime, 'clinician_assistant')).not.toThrow()

    // 功能级 Token / CNY 维度上限与开关同样生效
    const dimRes = await updateFeatureQuota(runtime, adminCookie, 'followup_agent', {
      expectedVersion: 0,
      tokens: 100,
      cny: 2,
    })
    expect(dimRes.status).toBe(200)
    beginAndSettleCall(runtime, 'followup_agent', { inputTokens: 40, outputTokens: 20 })
    expect(() => beginAndSettleCall(runtime, 'followup_agent', { inputTokens: 30, outputTokens: 20 }))
      .toThrow(expect.objectContaining({
        code: 'MODEL_TOKEN_LIMIT',
        scope: 'feature',
        feature: 'followup_agent',
        dimension: 'tokens',
        remaining: 40,
        required: 50,
      }))

    const cnyLimitRes = await updateFeatureQuota(runtime, adminCookie, 'followup_agent', {
      expectedVersion: 1,
      tokens: 500,
      cny: 1,
    })
    expect(cnyLimitRes.status).toBe(200)
    expect(() => beginAndSettleCall(runtime, 'followup_agent', { inputTokens: 30, outputTokens: 20 }))
      .toThrow(expect.objectContaining({
        code: 'MODEL_CNY_LIMIT',
        scope: 'feature',
        feature: 'followup_agent',
        dimension: 'cny',
        remaining: 0.4,
        required: 0.5,
      }))

    const disableRes = await updateFeatureQuota(runtime, adminCookie, 'followup_agent', {
      expectedVersion: 2,
      enabled: false,
    })
    expect(disableRes.status).toBe(200)
    expect(() => beginAndSettleCall(runtime, 'followup_agent', { inputTokens: 10, outputTokens: 10 }))
      .toThrow(expect.objectContaining({
        code: 'MODEL_DISABLED',
        scope: 'feature',
        feature: 'followup_agent',
      }))
    // 禁用 followup_agent 不影响其他功能
    expect(() => beginAndSettleCall(runtime, 'clinician_assistant')).not.toThrow()
  })

  it('enforces feature concurrency limit using controllable hanging stubs without timing reliance and recovers after settlement', async () => {
    const { runtime, adminCookie } = await setupRuntime()

    const setRes = await updateFeatureQuota(runtime, adminCookie, 'background_draft', {
      expectedVersion: 0,
      concurrencyLimit: 2,
    })
    expect(setRes.status).toBe(200)

    const releases: Array<() => void> = []
    const runHangingCall = (feature: ModelUsageFeature) => {
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let started!: () => void
      const admitted = new Promise<void>(resolve => { started = resolve })

      const promise = (async () => {
        const input = {
          usageContext: makeUsageContext(),
          usageRecorder: requireModelUsage(runtime),
          schemaName: feature,
        }
        const attemptId = beginChatCompletionUsage(input, {
          provider: 'synthetic',
          model: 'bounded-synthetic',
          outputLimit: null,
          kind: 'initial',
        })
        started()
        await gate
        settleChatCompletionUsage(input, attemptId, {
          status: 'succeeded',
          dispatch: 'dispatched',
          usage: unknownModelTokenUsage,
        })
      })()

      releases.push(release)
      return { admitted, promise, release }
    }

    const first = runHangingCall('background_draft')
    await first.admitted
    const second = runHangingCall('background_draft')
    await second.admitted

    // 查询功能配额可观察到在途数 = 2
    const midList = modelUsageFeatureQuotasResponseSchema.parse(await (
      await runtime.app.request('/api/his/v1/admin/model-usage/feature-quotas', {
        headers: { cookie: adminCookie },
      })
    ).json())
    expect(midList.items.find(item => item.feature === 'background_draft')).toMatchObject({
      concurrencyLimit: 2,
      inFlight: 2,
    })

    // 第 3 个并发调用被 MODEL_CONCURRENCY_LIMIT 拒绝（范围为 feature，维度为 concurrency）
    let thirdError: unknown
    try {
      beginAndSettleCall(runtime, 'background_draft')
    } catch (error) {
      thirdError = error
    }
    expect(thirdError).toBeInstanceOf(ModelUsageControlError)
    expect(thirdError).toMatchObject({
      code: 'MODEL_CONCURRENCY_LIMIT',
      scope: 'feature',
      feature: 'background_draft',
      dimension: 'concurrency',
      remaining: 0,
      required: 1,
    })

    const controlAfterConcurrency = modelUsageControlSchema.parse(await (
      await runtime.app.request('/api/model-usage/control', { headers: { cookie: adminCookie } })
    ).json())
    expect(controlAfterConcurrency.lastRejection).toMatchObject({
      code: 'MODEL_CONCURRENCY_LIMIT',
      scope: 'feature',
      feature: 'background_draft',
      dimension: 'concurrency',
      remaining: 0,
      required: 1,
    })

    // 其他功能并发不受影响
    expect(() => beginAndSettleCall(runtime, 'previsit_intake')).not.toThrow()

    // 释放 1 个在途调用后立即恢复放行
    first.release()
    await first.promise
    expect(() => beginAndSettleCall(runtime, 'background_draft')).not.toThrow()

    second.release()
    await second.promise
  })

  it('protects interactive headroom via workspace and deployment background share percent and respects urgency and priority overrides', async () => {
    const { runtime, adminCookie } = await setupRuntime({
      modelUsageControl: {
        enabled: true,
        requests: 20,
        automaticRetries: true,
        backgroundSharePercent: 50,
      },
      modelPricing: {
        prices: [{
          provider: 'synthetic',
          model: 'bounded-synthetic',
          version: 'synthetic-v1',
          currency: 'CNY',
          rates: { input: 10_000, output: 10_000 },
        }],
        exchangeRates: [],
      },
    })

    // 工作区请求上限 10，默认后台占比 50%
    const wsControl = await updateWorkspaceControl(runtime, adminCookie, { requests: 10 })
    expect(wsControl.workspace.backgroundSharePercent).toBe(50)
    expect(wsControl.deployment?.backgroundSharePercent).toBe(50)

    // routine 后台调用前 5 次放行
    for (let i = 0; i < 5; i++) {
      beginAndSettleCall(runtime, 'clinical_digest', { urgency: 'routine' })
    }

    // 第 6 次 routine 后台调用被 MODEL_BACKGROUND_SHARE_LIMIT 拒绝
    let sixthError: unknown
    try {
      beginAndSettleCall(runtime, 'clinical_digest', { urgency: 'routine' })
    } catch (error) {
      sixthError = error
    }
    expect(sixthError).toBeInstanceOf(ModelUsageControlError)
    expect(sixthError).toMatchObject({
      code: 'MODEL_BACKGROUND_SHARE_LIMIT',
      scope: 'workspace',
      feature: 'clinical_digest',
      dimension: 'requests',
      remaining: 0,
      required: 1,
    })

    // urgent 后台调用与前台调用仍可用到第 10 次
    beginAndSettleCall(runtime, 'clinical_digest', { urgency: 'urgent' }) // 6
    beginAndSettleCall(runtime, 'followup_agent', { urgency: 'urgent' }) // 7
    beginAndSettleCall(runtime, 'clinician_assistant') // 8
    beginAndSettleCall(runtime, 'patient_dialogue_reply', { urgency: 'routine' }) // 9（前台忽略紧急度）
    beginAndSettleCall(runtime, 'external_document_extraction', { urgency: 'urgent' }) // 10

    // 第 11 次触发完整上限 MODEL_REQUEST_LIMIT
    expect(() => beginAndSettleCall(runtime, 'clinician_assistant'))
      .toThrow(expect.objectContaining({
        code: 'MODEL_REQUEST_LIMIT',
        scope: 'workspace',
        feature: 'clinician_assistant',
      }))

    // 放宽工作区请求上限至 20 且把工作区后台占比设为 80%，此时触发部署级（上限 20、占比 50% => 10）拦截
    const updatedWs = await updateWorkspaceControl(runtime, adminCookie, {
      requests: 20,
      backgroundSharePercent: 80,
    })
    expect(updatedWs.workspace.backgroundSharePercent).toBe(80)
    expect(() => beginAndSettleCall(runtime, 'clinical_digest', { urgency: 'routine' }))
      .toThrow(expect.objectContaining({
        code: 'MODEL_BACKGROUND_SHARE_LIMIT',
        scope: 'deployment',
        feature: 'clinical_digest',
        dimension: 'requests',
      }))

    // 管理员把 clinical_digest 优先级改为 interactive 后，不受后台占比约束
    const promoteRes = await updateFeatureQuota(runtime, adminCookie, 'clinical_digest', {
      expectedVersion: 0,
      priority: 'interactive',
    })
    expect(promoteRes.status).toBe(200)
    expect(() => beginAndSettleCall(runtime, 'clinical_digest', { urgency: 'routine' })).not.toThrow()

    // 管理员把既有功能 patient_persona 改为 background 后，受后台占比约束
    const demoteRes = await updateFeatureQuota(runtime, adminCookie, 'patient_persona', {
      expectedVersion: 0,
      priority: 'background',
    })
    expect(demoteRes.status).toBe(200)
    expect(() => beginAndSettleCall(runtime, 'patient_persona', { urgency: 'routine' }))
      .toThrow(expect.objectContaining({
        code: 'MODEL_BACKGROUND_SHARE_LIMIT',
        scope: 'deployment',
        feature: 'patient_persona',
      }))

    // Token / CNY 维度同样遵守后台占比上限（未配置上限时不生效）
    await updateWorkspaceControl(runtime, adminCookie, {
      requests: null,
      tokens: 100,
      backgroundSharePercent: 50,
    })
    // 清除部署请求限制影响，新建独立 runtime 测 Token 占比最干净
    const tokenRuntime = await setupRuntime({
      modelPricing: {
        prices: [{
          provider: 'synthetic',
          model: 'bounded-synthetic',
          version: 'synthetic-v1',
          currency: 'CNY',
          rates: { input: 10_000, output: 10_000 },
        }],
        exchangeRates: [],
      },
    })
    await updateWorkspaceControl(tokenRuntime.runtime, tokenRuntime.adminCookie, {
      requests: null,
      tokens: 100,
      backgroundSharePercent: 50,
    })
    // 40+10 = 50 <= 50 -> 放行
    beginAndSettleCall(tokenRuntime.runtime, 'clinical_digest', {
      urgency: 'routine',
      inputTokens: 40,
      outputTokens: 10,
    })
    // 再用 10 token -> 60 > 50 -> 拒绝 MODEL_BACKGROUND_SHARE_LIMIT
    expect(() => beginAndSettleCall(tokenRuntime.runtime, 'clinical_digest', {
      urgency: 'routine',
      inputTokens: 5,
      outputTokens: 5,
    })).toThrow(expect.objectContaining({
      code: 'MODEL_BACKGROUND_SHARE_LIMIT',
      scope: 'workspace',
      feature: 'clinical_digest',
      dimension: 'tokens',
      remaining: 0,
      required: 10,
    }))
    // urgent 后台调用仍可用剩余 50 token
    expect(() => beginAndSettleCall(tokenRuntime.runtime, 'clinical_digest', {
      urgency: 'urgent',
      inputTokens: 25,
      outputTokens: 25,
    })).not.toThrow()
  })

  it('rejects zero-bound routine background calls when occupancy already exceeds backgroundSharePercent across deployment/workspace scopes and token/cny dimensions', async () => {
    const modelPricing = {
      prices: [{
        provider: 'synthetic',
        model: 'bounded-synthetic',
        version: 'synthetic-v1',
        currency: 'CNY' as const,
        rates: { input: 10_000, output: 10_000 },
      }],
      exchangeRates: [],
    }

    // 1. 部署级 Token 维度：上限 100、占比 50%（上限 50），交互功能已占 60 -> 预占为 0 的 routine 后台调用仍被拒
    const depToken = await setupRuntime({
      modelUsageControl: {
        enabled: true,
        requests: null,
        tokens: 100,
        cny: null,
        automaticRetries: true,
        backgroundSharePercent: 50,
      },
      modelPricing,
    })
    beginAndSettleCall(depToken.runtime, 'patient_persona', { inputTokens: 30, outputTokens: 30 })
    expect(() => beginAndSettleCall(depToken.runtime, 'clinical_digest', {
      urgency: 'routine',
      inputTokens: 0,
      outputTokens: 0,
    })).toThrow(expect.objectContaining({
      code: 'MODEL_BACKGROUND_SHARE_LIMIT',
      scope: 'deployment',
      feature: 'clinical_digest',
      dimension: 'tokens',
      remaining: 0,
      required: 0,
    }))
    expect(() => beginAndSettleCall(depToken.runtime, 'clinical_digest', {
      urgency: 'urgent',
      inputTokens: 0,
      outputTokens: 0,
    })).not.toThrow()

    // 2. 部署级 CNY 维度：上限 1.0 CNY、占比 50%（上限 0.5 CNY），交互功能已占 0.6 CNY（60 token）-> 预占为 0 的 routine 后台调用仍被拒
    const depCny = await setupRuntime({
      modelUsageControl: {
        enabled: true,
        requests: null,
        tokens: null,
        cny: 1,
        automaticRetries: true,
        backgroundSharePercent: 50,
      },
      modelPricing,
    })
    beginAndSettleCall(depCny.runtime, 'patient_persona', { inputTokens: 30, outputTokens: 30 })
    expect(() => beginAndSettleCall(depCny.runtime, 'clinical_digest', {
      urgency: 'routine',
      inputTokens: 0,
      outputTokens: 0,
    })).toThrow(expect.objectContaining({
      code: 'MODEL_BACKGROUND_SHARE_LIMIT',
      scope: 'deployment',
      feature: 'clinical_digest',
      dimension: 'cny',
      remaining: 0,
      required: 0,
    }))
    expect(() => beginAndSettleCall(depCny.runtime, 'clinical_digest', {
      urgency: 'urgent',
      inputTokens: 0,
      outputTokens: 0,
    })).not.toThrow()

    // 3. 工作区级 Token 维度：上限 100、占比 50%（上限 50），交互功能已占 60 -> 预占为 0 的 routine 后台调用仍被拒
    const wsToken = await setupRuntime({ modelPricing })
    await updateWorkspaceControl(wsToken.runtime, wsToken.adminCookie, {
      requests: null,
      tokens: 100,
      cny: null,
      backgroundSharePercent: 50,
    })
    beginAndSettleCall(wsToken.runtime, 'patient_persona', { inputTokens: 30, outputTokens: 30 })
    expect(() => beginAndSettleCall(wsToken.runtime, 'clinical_digest', {
      urgency: 'routine',
      inputTokens: 0,
      outputTokens: 0,
    })).toThrow(expect.objectContaining({
      code: 'MODEL_BACKGROUND_SHARE_LIMIT',
      scope: 'workspace',
      feature: 'clinical_digest',
      dimension: 'tokens',
      remaining: 0,
      required: 0,
    }))

    // 4. 工作区级 CNY 维度：上限 1.0 CNY、占比 50%（上限 0.5 CNY），交互功能已占 0.6 CNY -> 预占为 0 的 routine 后台调用仍被拒
    const wsCny = await setupRuntime({ modelPricing })
    await updateWorkspaceControl(wsCny.runtime, wsCny.adminCookie, {
      requests: null,
      tokens: null,
      cny: 1,
      backgroundSharePercent: 50,
    })
    beginAndSettleCall(wsCny.runtime, 'patient_persona', { inputTokens: 30, outputTokens: 30 })
    expect(() => beginAndSettleCall(wsCny.runtime, 'clinical_digest', {
      urgency: 'routine',
      inputTokens: 0,
      outputTokens: 0,
    })).toThrow(expect.objectContaining({
      code: 'MODEL_BACKGROUND_SHARE_LIMIT',
      scope: 'workspace',
      feature: 'clinical_digest',
      dimension: 'cny',
      remaining: 0,
      required: 0,
    }))
  })

  it('preserves caller-known feature on persisted rejections across assertAdmissible pre-checks and corrupted workspace ledger branches', async () => {
    const { runtime, adminCookie } = await setupRuntime()
    const modelUsage = requireModelUsage(runtime)

    // 1. assertAdmissible 预检路径遇到工作区限额拒绝时，保留 scope='workspace' 且写入 feature
    await updateWorkspaceControl(runtime, adminCookie, { requests: 0 })
    expect(() => modelUsage.assertAdmissible({
      workspaceId: 'workspace-demo',
      kind: 'initial',
      provider: 'synthetic',
      model: 'bounded-synthetic',
      feature: 'clinical_digest',
      urgency: 'routine',
    })).toThrow(expect.objectContaining({
      code: 'MODEL_REQUEST_LIMIT',
      scope: 'workspace',
      feature: 'clinical_digest',
    }))
    const precheckRejection = rejectionRowSchema.parse(
      runtime.database.driver.prepare(
        'SELECT workspace_id, code, scope, feature, rejected_at, dimension, remaining, required FROM model_usage_control_rejection WHERE workspace_id = ?',
      ).get('workspace-demo'),
    )
    expect(precheckRejection).toMatchObject({
      code: 'MODEL_REQUEST_LIMIT',
      scope: 'workspace',
      feature: 'clinical_digest',
    })

    // 2. 工作区账本计数器损坏（超出安全整数）时，begin 与 assertAdmissible 均保留原 scope='workspace' 并补齐调用方已知 feature
    runtime.database.driver.prepare(
      "UPDATE model_usage_control SET used = 9007199254740992 WHERE scope_id = 'workspace:workspace-demo'",
    ).run()

    expect(() => modelUsage.begin({
      context: makeUsageContext(),
      feature: 'background_draft',
      provider: 'synthetic',
      model: 'bounded-synthetic',
      outputLimit: null,
      kind: 'initial',
    })).toThrow(expect.objectContaining({
      code: 'MODEL_LEDGER_UNAVAILABLE',
      scope: 'workspace',
      feature: 'background_draft',
    }))
    const beginCorruptRejection = rejectionRowSchema.parse(
      runtime.database.driver.prepare(
        'SELECT workspace_id, code, scope, feature, rejected_at, dimension, remaining, required FROM model_usage_control_rejection WHERE workspace_id = ?',
      ).get('workspace-demo'),
    )
    expect(beginCorruptRejection).toMatchObject({
      code: 'MODEL_LEDGER_UNAVAILABLE',
      scope: 'workspace',
      feature: 'background_draft',
    })

    expect(() => modelUsage.assertAdmissible({
      workspaceId: 'workspace-demo',
      kind: 'initial',
      provider: 'synthetic',
      model: 'bounded-synthetic',
      feature: 'followup_agent',
      urgency: 'routine',
    })).toThrow(expect.objectContaining({
      code: 'MODEL_LEDGER_UNAVAILABLE',
      scope: 'workspace',
      feature: 'followup_agent',
    }))
    const assertCorruptRejection = rejectionRowSchema.parse(
      runtime.database.driver.prepare(
        'SELECT workspace_id, code, scope, feature, rejected_at, dimension, remaining, required FROM model_usage_control_rejection WHERE workspace_id = ?',
      ).get('workspace-demo'),
    )
    expect(assertCorruptRejection).toMatchObject({
      code: 'MODEL_LEDGER_UNAVAILABLE',
      scope: 'workspace',
      feature: 'followup_agent',
    })
  })

  it('restricts both admin feature-quota catalog operations to administrator humans, enforces expectedVersion 409, and records command receipts and audit logs', async () => {
    const { runtime, admin, doctor } = await setupProductionRuntime()

    // 1. 未认证 -> 401
    const unauthRead = await runtime.app.request('/api/his/v1/admin/model-usage/feature-quotas')
    expect(unauthRead.status).toBe(401)
    apiErrorSchema.parse(await unauthRead.json())

    const unauthWrite = await runtime.app.request('/api/his/v1/admin/model-usage/feature-quotas/clinical_digest', {
      method: 'PUT',
      headers: { origin: ORIGIN, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ expectedVersion: 0, requests: 5 }),
    })
    expect(unauthWrite.status).toBe(401)
    apiErrorSchema.parse(await unauthWrite.json())

    // 2. 非管理员（门诊医生，显式传真实岗位头）-> 403 ROLE_NOT_ALLOWED
    const doctorRead = await runtime.app.request('/api/his/v1/admin/model-usage/feature-quotas', {
      headers: {
        cookie: doctor.cookie,
        [PRACTITIONER_ROLE_HEADER]: doctor.practitionerRoleId,
      },
    })
    expect(doctorRead.status).toBe(403)
    expect(apiErrorSchema.parse(await doctorRead.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    const doctorWrite = await updateFeatureQuota(
      runtime,
      doctor.cookie,
      'clinical_digest',
      { expectedVersion: 0, requests: 5 },
      randomUUID(),
      doctor.practitionerRoleId,
    )
    expect(doctorWrite.status).toBe(403)
    expect(apiErrorSchema.parse(await doctorWrite.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 3. 任何智能体授权（含 assist 与 sandbox evaluation）签发这两个操作都被 403 OPERATION_IDENTITY_NOT_ALLOWED 阻断
    const createClientRes = await runtime.app.request('/api/agent/v1/clients', {
      method: 'POST',
      headers: {
        cookie: admin.cookie,
        [PRACTITIONER_ROLE_HEADER]: admin.practitionerRoleId,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({ name: 'W4-5 Test Agent' }),
    })
    expect(createClientRes.status).toBe(200)
    const { agentClientId } = z.object({ agentClientId: z.string() }).parse(await createClientRes.json())

    for (const opId of ['admin.model-usage.feature-quotas.read', 'admin.model-usage.feature-quotas.update'] as const) {
      for (const purpose of ['assist', 'evaluation'] as const) {
        const grantRes = await runtime.app.request('/api/agent/v1/grants', {
          method: 'POST',
          headers: {
            cookie: admin.cookie,
            [PRACTITIONER_ROLE_HEADER]: admin.practitionerRoleId,
            origin: ORIGIN,
            'content-type': 'application/json',
            'idempotency-key': randomUUID(),
          },
          body: JSON.stringify({
            agentClientId,
            operationIds: [opId],
            practitionerRoleId: admin.practitionerRoleId,
            purpose,
            ttlSeconds: 3600,
          }),
        })
        expect(grantRes.status, `${opId} (${purpose})`).toBe(403)
        expect(apiErrorSchema.parse(await grantRes.json()).error.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')
      }
    }

    // 持有其他合法操作授权的智能体令牌尝试直调这两个接口同样被 403 拒绝
    const validGrantRes = await runtime.app.request('/api/agent/v1/grants', {
      method: 'POST',
      headers: {
        cookie: admin.cookie,
        [PRACTITIONER_ROLE_HEADER]: admin.practitionerRoleId,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        agentClientId,
        operationIds: ['workspace.clock.read'],
        practitionerRoleId: admin.practitionerRoleId,
        purpose: 'assist',
        ttlSeconds: 3600,
      }),
    })
    expect(validGrantRes.status).toBe(200)
    const { token } = z.object({ token: z.string() }).parse(await validGrantRes.json())

    const agentReadRes = await runtime.app.request('/api/his/v1/admin/model-usage/feature-quotas', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(agentReadRes.status).toBe(403)
    apiErrorSchema.parse(await agentReadRes.json())

    const agentWriteRes = await runtime.app.request('/api/his/v1/admin/model-usage/feature-quotas/clinical_digest', {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        origin: ORIGIN,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({ expectedVersion: 0, requests: 5 }),
    })
    expect(agentWriteRes.status).toBe(403)
    apiErrorSchema.parse(await agentWriteRes.json())

    // 4. 预期版本冲突返回 409
    const wrongInitialVersion = await updateFeatureQuota(
      runtime,
      admin.cookie,
      'clinical_digest',
      { expectedVersion: 1, requests: 5 },
      randomUUID(),
      admin.practitionerRoleId,
    )
    expect(wrongInitialVersion.status).toBe(409)
    expect(apiErrorSchema.parse(await wrongInitialVersion.json()).error.code).toBe('EXPECTED_VERSION_CONFLICT')

    // 5. 首次合法写入（version 0 -> 1）+ 幂等重放 + 同键异参冲突 + 命令回执 + 审计日志
    const idemKey = randomUUID()
    const payload = {
      expectedVersion: 0,
      priority: 'background' as const,
      enabled: true,
      requests: 8,
      tokens: 4000,
      cny: 2.5,
      concurrencyLimit: 3,
    }
    const firstWrite = await updateFeatureQuota(
      runtime,
      admin.cookie,
      'clinical_digest',
      payload,
      idemKey,
      admin.practitionerRoleId,
    )
    expect(firstWrite.status).toBe(200)
    const firstBody = modelUsageFeatureQuotaUpdateResponseSchema.parse(await firstWrite.json())
    expect(firstBody.data).toMatchObject({
      feature: 'clinical_digest',
      configured: true,
      priority: 'background',
      enabled: true,
      requests: 8,
      tokens: 4000,
      cny: 2.5,
      concurrencyLimit: 3,
      version: 1,
    })

    // 管理员读取功能配额列表（显式传真实岗位头）
    const adminRead = await runtime.app.request('/api/his/v1/admin/model-usage/feature-quotas', {
      headers: {
        cookie: admin.cookie,
        [PRACTITIONER_ROLE_HEADER]: admin.practitionerRoleId,
      },
    })
    expect(adminRead.status).toBe(200)
    const adminList = modelUsageFeatureQuotasResponseSchema.parse(await adminRead.json())
    expect(adminList.items.find(item => item.feature === 'clinical_digest')).toMatchObject({
      configured: true,
      version: 1,
      requests: 8,
      concurrencyLimit: 3,
    })

    // 幂等重放返回完全相同回执
    const replayWrite = await updateFeatureQuota(
      runtime,
      admin.cookie,
      'clinical_digest',
      payload,
      idemKey,
      admin.practitionerRoleId,
    )
    expect(replayWrite.status).toBe(200)
    const replayBody = modelUsageFeatureQuotaUpdateResponseSchema.parse(await replayWrite.json())
    expect(replayBody.auditId).toBe(firstBody.auditId)
    expect(replayBody.data).toEqual(firstBody.data)

    // 同键不同参数返回 409
    const conflictIdem = await updateFeatureQuota(
      runtime,
      admin.cookie,
      'clinical_digest',
      { ...payload, requests: 9 },
      idemKey,
      admin.practitionerRoleId,
    )
    expect(conflictIdem.status).toBe(409)
    apiErrorSchema.parse(await conflictIdem.json())

    // 旧版本号（0）再次更新返回 409
    const staleVersion = await updateFeatureQuota(
      runtime,
      admin.cookie,
      'clinical_digest',
      { expectedVersion: 0, requests: 12 },
      randomUUID(),
      admin.practitionerRoleId,
    )
    expect(staleVersion.status).toBe(409)
    expect(apiErrorSchema.parse(await staleVersion.json()).error.code).toBe('EXPECTED_VERSION_CONFLICT')

    // 查询命令回执与审计日志
    const receiptRes = await runtime.app.request(
      `/api/his/v1/command-receipts?operationId=admin.model-usage.feature-quotas.update&idempotencyKey=${encodeURIComponent(idemKey)}`,
      {
        headers: {
          cookie: admin.cookie,
          [PRACTITIONER_ROLE_HEADER]: admin.practitionerRoleId,
        },
      },
    )
    expect(receiptRes.status).toBe(200)
    const receipt = commandReceiptLookupSchema.parse(await receiptRes.json())
    expect(receipt.operationId).toBe('admin.model-usage.feature-quotas.update')
    expect(receipt.idempotencyKey).toBe(idemKey)

    const auditCount = z.object({ count: z.number().int() }).parse(
      runtime.database.driver.prepare(
        "SELECT COUNT(*) AS count FROM audit_log WHERE operation = 'admin.model-usage.feature-quotas.update'",
      ).get(),
    ).count
    expect(auditCount).toBeGreaterThanOrEqual(1)
  })

  it('executes both feature-quota catalog operations through real CLI commands against the server runtime and blocks agent CLI mode', async () => {
    const { runtime, adminCookie } = await setupRuntime()
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w4-5-cli-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const savedProfiles = new Map<string, HumanProfile>([
      ['admin', { cookie: adminCookie, serverUrl: ORIGIN }],
    ])
    const profiles: ProfileStore = {
      load: async (name: string) => savedProfiles.get(name),
      remove: async (name: string) => { savedProfiles.delete(name) },
      save: async (name: string, profile: HumanProfile) => { savedProfiles.set(name, profile) },
    }
    const runtimeFetch: typeof globalThis.fetch = async (input, init) => (
      runtime.app.fetch(input instanceof Request && init === undefined ? input : new Request(input, init))
    )
    const runHumanCli = async (argv: readonly string[]) => {
      let stdout = ''
      let stderr = ''
      const exitCode = await runCli(argv, {
        stdout: { write: chunk => { stdout += chunk } },
        stderr: { write: chunk => { stderr += chunk } },
      }, {
        ...createRuntimeDependencies({
          env: { CLINMESH_PROFILE: 'admin' },
          fetch: runtimeFetch,
          profiles,
        }),
        cwd: dir,
      })
      return { exitCode, stdout, stderr }
    }

    // 1. CLI 查询功能配额
    const getResult = await runHumanCli(['--output', 'json', 'admin', 'model-usage', 'feature-quotas', 'get'])
    expect(getResult.exitCode, getResult.stderr).toBe(0)
    const getEnvelope = z.object({
      ok: z.literal(true),
      data: modelUsageFeatureQuotasResponseSchema,
    }).parse(JSON.parse(getResult.stdout))
    expect(getEnvelope.data.items).toHaveLength(27)
    expect(getEnvelope.data.items.find(item => item.feature === 'external_document_extraction')).toMatchObject({
      configured: false,
      version: 0,
      priority: 'background',
    })

    // 2. CLI 通过 --input @file.json 写入功能配额
    const payloadPath = join(dir, 'feature-quota.json')
    await writeFile(payloadPath, JSON.stringify({
      feature: 'external_document_extraction',
      expectedVersion: 0,
      priority: 'background',
      enabled: true,
      requests: 12,
      tokens: null,
      cny: null,
      concurrencyLimit: 3,
    }))
    const cliIdemKey = `w4-5-cli-${randomUUID()}`
    const updateResult = await runHumanCli([
      '--output', 'json',
      'admin', 'model-usage', 'feature-quotas', 'update',
      '--input', `@${payloadPath}`,
      '--idempotency-key', cliIdemKey,
    ])
    expect(updateResult.exitCode, updateResult.stderr).toBe(0)
    const updateEnvelope = z.object({
      ok: z.literal(true),
      data: modelUsageFeatureQuotaUpdateResponseSchema,
    }).parse(JSON.parse(updateResult.stdout))
    expect(updateEnvelope.data.data).toMatchObject({
      feature: 'external_document_extraction',
      configured: true,
      version: 1,
      requests: 12,
      concurrencyLimit: 3,
    })

    // 3. CLI 查询命令回执
    const receiptResult = await runHumanCli([
      '--output', 'json',
      'command', 'receipt', 'get',
      '--operation-id', 'admin.model-usage.feature-quotas.update',
      '--idempotency-key', cliIdemKey,
    ])
    expect(receiptResult.exitCode, receiptResult.stderr).toBe(0)
    const receiptEnvelope = z.object({
      ok: z.literal(true),
      data: commandReceiptLookupSchema,
    }).parse(JSON.parse(receiptResult.stdout))
    expect(receiptEnvelope.data.operationId).toBe('admin.model-usage.feature-quotas.update')
    expect(receiptEnvelope.data.idempotencyKey).toBe(cliIdemKey)

    // 4. Agent 模式 CLI 调用被本地预检拦截（exit code 3, OPERATION_IDENTITY_NOT_ALLOWED）
    for (const argv of [
      ['--output', 'json', 'admin', 'model-usage', 'feature-quotas', 'get'],
      ['--output', 'json', 'admin', 'model-usage', 'feature-quotas', 'update', '--input', `@${payloadPath}`, '--idempotency-key', `w4-5-agent-${randomUUID()}`],
    ] as const) {
      let stdout = ''
      let stderr = ''
      const exitCode = await runCli(argv, {
        stdout: { write: chunk => { stdout += chunk } },
        stderr: { write: chunk => { stderr += chunk } },
      }, {
        authMode: 'agent',
        cwd: dir,
        execute: async () => {
          throw new Error('Agent CLI call must be rejected before executing HTTP request')
        },
        readContext: async () => ({
          actor: {
            actorId: 'agent-actor',
            epoch: 'epoch-1',
            locationId: 'location-administrator',
            organizationId: 'organization-clinmesh',
            practitionerId: 'practitioner-administrator',
            practitionerRoleId: 'practitioner-role-administrator',
            roleCode: 'administrator',
            scenarioRunId: 'run-1',
            workspaceId: 'workspace-demo',
          },
          agent: {
            agentClientId: '00000000-0000-4000-8000-000000000001',
            name: 'W4-5 Agent',
          },
          grant: {
            expiresAt: '2026-12-10T00:00:00.000Z',
            grantId: '00000000-0000-4000-8000-000000000002',
            operationIds: ['admin.model-usage.feature-quotas.read', 'admin.model-usage.feature-quotas.update'],
            policyVersion: 1,
            purpose: 'evaluation',
          },
          purpose: 'evaluation',
          worldMode: 'sandbox',
        }),
      })
      expect(exitCode, stderr).toBe(3)
      expect(JSON.parse(stderr)).toMatchObject({
        ok: false,
        error: { code: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      })
    }
  })
})
