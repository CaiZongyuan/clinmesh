import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  adoptClinicalChangesetResponseSchema,
  dismissClinicalChangesetResponseSchema,
  restoreClinicalChangesetResponseSchema,
  editClinicalChangesetResponseSchema,
  proposeClinicalChangesetResponseSchema,
  readClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  apiErrorSchema,
  clinicalCatalogSchema,
  createPatientResponseSchema,
  doctorCaseDetailSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import {
  createStaffAccountResponseSchema,
  staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  NON_AUTHORITATIVE_STATE_TABLES,
  openClinMeshDatabase,
  restoreDatabase,
  type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  AuditQuery,
  DEFAULT_ENABLED_MODULE_IDS,
  RuntimeAssemblyStore,
  createDefaultRuntimeAssemblyProfile,
  getTableOwner,
  getTablesByOwner,
  verifyTableOwnershipCoverage,
} from '../src/kernel/index.ts'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/ports.ts'
import { DIAGNOSTICS_PORT, DIAGNOSTICS_REPORT_PUBLISHED_HOOK } from '../src/modules/diagnostics/ports.ts'
import { OUTPATIENT_PORT } from '../src/modules/outpatient/ports.ts'
import { PHARMACY_PORT } from '../src/modules/pharmacy/ports.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider,
  commandHeaders,
  createTriagedCase,
  signIn,
  startSyntheticPatientConsultation,
  structuredClinicalDocument,
  type TestRuntime,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const TARGET_MIGRATION = '0150_clinical-changeset.sql'
const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'ClinMesh-W3-5-Synthetic-Password-Aa1!'
const SHA64_A = 'a'.repeat(64)
const SHA64_B = 'b'.repeat(64)

function seedMinimalMigrationFixtures(db: ClinMeshDatabase): {
  readonly ws: string
  readonly epoch: string
  readonly actorId: string
  readonly roleId: string
  readonly now: string
} {
  const ws = 'ws-0148'
  const epoch = 'epoch-1'
  const actorId = 'actor-doc-1'
  const roleId = 'role-doc-1'
  const now = '2026-12-09T08:00:00.000Z'

  db.driver.prepare(
    "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000148' WHERE singleton = 1",
  ).run()
  db.driver.prepare(`
    INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
    VALUES (?, '0148 待签批变更验证', ?, 1, ?)
  `).run(ws, epoch, now)
  db.driver.prepare(`
    INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
    VALUES (?, ?, 'active', 'scenario-0148', ?, ?)
  `).run(ws, epoch, now, now)
  db.driver.prepare(`
    INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
    VALUES
      (?, ?, 'human', 'active', ?),
      (?, 'actor-clinician-assistant', 'agent', 'active', ?)
    ON CONFLICT (workspace_id, actor_id) DO NOTHING
  `).run(ws, actorId, now, ws, now)
  db.driver.prepare(`
    INSERT INTO practitioner_role_binding (
      workspace_id, practitioner_role_id, practitioner_id, role_code,
      organization_id, location_id, active
    ) VALUES (?, ?, 'prac-doc-1', 'outpatient-doctor', 'org-internal', 'loc-op-1', 1)
  `).run(ws, roleId)

  return { ws, epoch, actorId, roleId, now }
}

async function createChangesetEnabledRuntime(
  cleanups: Array<() => Promise<void>>,
): Promise<TestRuntime> {
  const runtime = await createClinMeshRuntime({
    authBaseUrl: ORIGIN,
    authSecret: 'test-w3-5-auth-secret-with-at-least-32-chars',
    chatCompletionsProvider: new QueuePersonaProvider(),
    consultationModel: 'fake-consultation-model',
    cursorSecret: 'test-w3-5-cursor-secret-with-at-least-32-chars',
    databasePath: ':memory:',
    demoPassword: TEST_PASSWORD,
    enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
    investigationModel: 'fake-investigation-model',
    migrationMode: 'apply',
    patientPersonaModel: 'fake-persona-model',
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [ORIGIN],
  })
  cleanups.push(async () => { await runtime.close() })
  return runtime
}

async function fetchSessionContext(runtime: TestRuntime, cookie: string) {
  const res = await runtime.app.request('/api/auth/context', { headers: { cookie } })
  expect(res.status).toBe(200)
  return sessionContextSchema.parse(await res.json())
}

async function ensureDepartmentOrganization(runtime: TestRuntime, departmentId: string, name: string) {
  const repoCtx = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
  if (!runtime.fhir.exists(repoCtx, 'Organization', departmentId)) {
    runtime.fhir.create(repoCtx, {
      resourceType: 'Organization',
      id: departmentId,
      active: true,
      name,
      partOf: { reference: 'Organization/organization-clinmesh' },
    })
  }
}

async function createActivatedOutpatientDoctor(input: {
  readonly runtime: TestRuntime
  readonly adminCookie: string
  readonly departmentId: string
  readonly displayName: string
  readonly email: string
  readonly password: string
}) {
  const createRes = await input.runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST',
    headers: commandHeaders(input.adminCookie),
    body: JSON.stringify({
      input: {
        displayName: input.displayName,
        email: input.email,
        roleAssignments: [
          {
            roleCode: 'outpatient-doctor',
            departmentId: input.departmentId,
          },
        ],
      },
    }),
  })
  expect(createRes.status).toBe(200)
  const created = createStaffAccountResponseSchema.parse(await createRes.json()).data

  const activateRes = await input.runtime.app.request('/api/auth/staff-activation/complete', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
    },
    body: JSON.stringify({
      activationCode: created.activationCode,
      password: input.password,
    }),
  })
  expect(activateRes.status).toBe(200)
  staffActivationCompleteResponseSchema.parse(await activateRes.json())

  const cookie = await signIn(input.runtime, input.email, input.password)
  return {
    actorId: created.actorId,
    cookie,
    practitionerRoleId: created.roles[0]!.practitionerRoleId,
  }
}

async function issueDoctorAssistGrant(
  runtime: TestRuntime,
  adminCookie: string,
  practitionerRoleId: string,
  operationIds: readonly string[],
): Promise<{ readonly token: string; readonly agentActorId: string; readonly grantId: string }> {
  const adminHeaders = new Headers({
    cookie: adminCookie,
    origin: ORIGIN,
    'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
  })
  const client = await runtime.identity.createAgentClient(
    adminHeaders,
    { name: `changeset-agent-${randomUUID().slice(0, 8)}` },
    randomUUID(),
  )
  const grant = await runtime.identity.createAgentGrant(
    adminHeaders,
    {
      agentClientId: client.agentClientId,
      operationIds: [...operationIds],
      practitionerRoleId,
      purpose: 'assist',
      ttlSeconds: 3_600,
    },
    randomUUID(),
  )
  return {
    token: grant.token,
    agentActorId: client.actorId,
    grantId: grant.grantId,
  }
}

async function createAndClaimOutpatientCase(
  runtime: TestRuntime,
) {
  const triaged = await createTriagedCase(runtime, TEST_PASSWORD)
  const encounterId = triaged.registration.encounterId
  const claimRes = await runtime.app.request(
    `/api/his/v1/encounters/${encounterId}/actions/start-first-visit`,
    {
      method: 'POST',
      headers: commandHeaders(triaged.doctorCookie),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${encounterId}`]: triaged.triage.encounterVersion,
          [`Task/${triaged.triage.doctorTaskId}`]: '1',
        },
        input: {},
      }),
    },
  )
  expect(claimRes.status).toBe(200)
  const detailRes = await runtime.app.request(`/api/his/v1/doctor/cases/${triaged.caseId}`, {
    headers: { cookie: triaged.doctorCookie },
  })
  expect(detailRes.status).toBe(200)
  const detail = doctorCaseDetailSchema.parse(await detailRes.json())
  const triageObs = runtime.fhir.read(
    { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
    'Observation',
    triaged.triage.observationId,
  )
  return {
    ...triaged,
    encounterId,
    patientId: triaged.patient.id,
    encounterVersion: detail.encounter.versionId,
    triageObservationId: triaged.triage.observationId,
    triageObservationVersion: triageObs.meta?.versionId ?? '1',
    detail,
  }
}

describe('0150_clinical-changeset migration, CHECK constraints, unique indexes, 7 triggers, table ownership, and 3-path canonicalStateHash', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('隔离副本拒绝异步回调，延迟任务不能回落到主库，异常后恢复原连接', async () => {
    const database = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 0 })
    cleanups.push(() => database.close())
    const main = database.driver
    main.pragma('user_version = 7')
    let delayed: Promise<boolean> | undefined
    expect(() => database.withPreviewSnapshot((): unknown => {
      delayed = Promise.resolve().then(() => database.driver.open)
      return delayed
    })).toThrow(/synchronous/)
    expect(await delayed).toBe(false)
    expect(() => database.withPreviewSnapshot(() => {
      expect(database.driver.pragma('user_version', { simple: true })).toBe(7)
      database.driver.pragma('user_version = 8')
      throw new Error('撤销试跑')
    })).toThrow('撤销试跑')
    expect(database.driver).toBe(main)
    expect(main.inTransaction).toBe(false)
    expect(main.pragma('user_version', { simple: true })).toBe(7)
  })

  it('registers all 3 authoritative tables under clinical-proposal and yields identical canonicalStateHash across fresh, pre-0148 upgrade, and backup/restore paths', async () => {
    const coverage = verifyTableOwnershipCoverage()
    expect(coverage.ok).toBe(true)
    expect(getTableOwner('clinical_changeset')).toBe('clinical-proposal')
    expect(getTableOwner('clinical_changeset_group')).toBe('clinical-proposal')
    expect(getTableOwner('clinical_directive_receipt')).toBe('clinical-proposal')
    expect(getTablesByOwner('clinical-proposal')).toEqual([
      'clinical_changeset',
      'clinical_changeset_group',
      'clinical_directive_receipt',
    ])
    for (const table of ['clinical_changeset', 'clinical_changeset_group', 'clinical_directive_receipt']) {
      expect(NON_AUTHORITATIVE_STATE_TABLES.has(table)).toBe(false)
    }

    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-0148-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const preDir = join(dir, 'pre-0148')
    await mkdir(preDir)
    const preFiles = (await readdir(DRIZZLE_DIR))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < TARGET_MIGRATION)
      .toSorted()
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(preDir, file))))

    // 1. 全新建库路径
    const freshDb = openClinMeshDatabase({ databasePath: join(dir, 'fresh.sqlite'), busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (freshDb.driver.open) freshDb.close() })
    const freshApplied = applyMigrations(freshDb)
    expect(freshApplied.applied).toContain(TARGET_MIGRATION)
    expect(freshApplied.schemaVersion).toBe(expectedSchemaVersion())
    const freshSeed = seedMinimalMigrationFixtures(freshDb)
    seedPatientChannelPrincipals(freshDb)

    // 2. 旧库升级路径（含失败回滚验证）
    const upgradePath = join(dir, 'upgrade.sqlite')
    const upgradeDb = openClinMeshDatabase({ databasePath: upgradePath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (upgradeDb.driver.open) upgradeDb.close() })
    applyMigrations(upgradeDb, preDir)
    seedMinimalMigrationFixtures(upgradeDb)

    const failingDir = join(dir, 'failing-0148')
    await mkdir(failingDir)
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(failingDir, file))))
    const migrationSql = await readFile(join(DRIZZLE_DIR, TARGET_MIGRATION), 'utf8')
    await writeFile(join(failingDir, TARGET_MIGRATION), `${migrationSql}\nSELECT * FROM nonexistent_0148_table;\n`)
    expect(() => applyMigrations(upgradeDb, failingDir)).toThrow(/nonexistent_0148_table/)
    expect(upgradeDb.driver.pragma('foreign_key_check')).toEqual([])

    const upgradeApplied = applyMigrations(upgradeDb)
    expect(upgradeApplied).toEqual({
      applied: [TARGET_MIGRATION, '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(applyMigrations(upgradeDb)).toEqual({
      applied: [],
      schemaVersion: expectedSchemaVersion(),
    })

    // 写入一条相同业务行确认三张权威表进入 canonicalStateHash
    const insertSample = (db: ClinMeshDatabase) => {
      db.driver.prepare(`
        INSERT INTO clinical_changeset (
          workspace_id, epoch, changeset_id, patient_id, subject_kind, subject_id,
          rev, status, opened_by_actor_id, created_at, updated_at
        ) VALUES (?, ?, 'cs-1', 'pat-1', 'outpatient', 'case-1', 1, 'open', ?, ?, ?)
      `).run(freshSeed.ws, freshSeed.epoch, freshSeed.actorId, freshSeed.now, freshSeed.now)
      db.driver.prepare(`
        INSERT INTO clinical_changeset_group (
          workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
          payload_json, locked_field_paths_json, agent_draft_json, status,
          run_id, saga_definition_version, execution_binding, catalog_operation_id,
          command_operation, execution_idempotency_key, frozen_payload_sha256,
          approved_by_actor_id, approved_by_practitioner_role_id, approved_at,
          attempt_actor_id, attempt_practitioner_role_id, frozen_acting_context_json,
          frozen_expected_versions_json, created_at, updated_at
        ) VALUES (
          ?, ?, 'cs-1', 'grp-dir-1', 'prescription-sheet', 3, 1,
          '{"items":[]}', '[]', '[]', 'committed',
          'run-1', 'v1', 'structured-directive', 'encounter.prescription.issue',
          'encounter.issue-prescription', 'changeset:cs-1:ggrp-dir-1:r1', ?,
          ?, ?, ?, ?, ?, '{}', '{}', ?, ?
        )
      `).run(
        freshSeed.ws, freshSeed.epoch, SHA64_A,
        freshSeed.actorId, freshSeed.roleId, freshSeed.now,
        freshSeed.actorId, freshSeed.roleId,
        freshSeed.now, freshSeed.now,
      )
      db.driver.prepare(`
        INSERT INTO clinical_directive_receipt (
          workspace_id, epoch, directive_id, changeset_id, group_id, patient_id,
          directive_kind, authored_by_actor_id, authored_by_practitioner_role_id,
          structured_summary_json, created_at
        ) VALUES (?, ?, 'dir-1', 'cs-1', 'grp-dir-1', 'pat-1', 'prescription-sheet', ?, ?, '{}', ?)
      `).run(freshSeed.ws, freshSeed.epoch, freshSeed.actorId, freshSeed.roleId, freshSeed.now)
    }

    const beforeHash = canonicalStateHash(freshDb)
    insertSample(freshDb)
    const freshHash = canonicalStateHash(freshDb)
    expect(freshHash).not.toBe(beforeHash)
    const verifyPreviewCopy = (database: ClinMeshDatabase) => {
      database.withPreviewSnapshot(() => {
        expect(canonicalStateHash(database)).toBe(freshHash)
        database.driver.prepare('UPDATE clinical_changeset SET rev = rev + 1').run()
        expect(canonicalStateHash(database)).not.toBe(freshHash)
      })
      expect(canonicalStateHash(database)).toBe(freshHash)
    }
    verifyPreviewCopy(freshDb)

    insertSample(upgradeDb)
    const upgradeHash = canonicalStateHash(upgradeDb)
    expect(upgradeHash).toBe(freshHash)
    verifyPreviewCopy(upgradeDb)

    // 3. 备份恢复路径
    const backupFile = join(dir, 'backup.sqlite')
    const restoredFile = join(dir, 'restored.sqlite')
    await backupDatabase(upgradeDb, backupFile)
    upgradeDb.close()
    await restoreDatabase({
      authorityDatabasePath: upgradePath,
      backupPath: backupFile,
      busyTimeoutMs: 5_000,
      destinationPath: restoredFile,
      expectedSchemaVersion: expectedSchemaVersion(),
    })
    const restoredDb = openClinMeshDatabase({ databasePath: restoredFile, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (restoredDb.driver.open) restoredDb.close() })
    expect(restoredDb.diagnostics().integrity).toBe('ok')
    expect(restoredDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
    verifyPreviewCopy(restoredDb)
  })

  it('enforces every CHECK constraint, unique index (including shared medication slot), deferrable self-FK, and all 7 triggers', () => {
    const db = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (db.driver.open) db.close() })
    applyMigrations(db)
    const { ws, epoch, actorId, roleId, now } = seedMinimalMigrationFixtures(db)

    const insertChangeset = db.driver.prepare(`
      INSERT INTO clinical_changeset (
        workspace_id, epoch, changeset_id, patient_id, subject_kind, subject_id,
        rev, status, execution_run_id, execution_started_at, attention_reason,
        last_preview_rev, last_preview_json, last_preview_at,
        opened_by_actor_id, closed_reason, created_at, updated_at, closed_at
      ) VALUES (?, ?, ?, 'pat-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    // clinical_changeset CHECK 约束
    expect(() => insertChangeset.run(
      ws, epoch, 'cs-bad-exec', 'outpatient', 'case-bad', 1, 'executing', null, null, null,
      null, null, null, actorId, null, now, now, null,
    )).toThrow()
    expect(() => insertChangeset.run(
      ws, epoch, 'cs-bad-attn', 'outpatient', 'case-bad', 1, 'attention-required', null, null, null,
      null, null, null, actorId, null, now, now, null,
    )).toThrow()
    expect(() => insertChangeset.run(
      ws, epoch, 'cs-bad-closed', 'outpatient', 'case-bad', 1, 'closed', null, null, null,
      null, null, null, actorId, null, now, now, now,
    )).toThrow()
    expect(() => insertChangeset.run(
      ws, epoch, 'cs-bad-preview', 'outpatient', 'case-bad', 1, 'open', null, null, null,
      1, null, now, actorId, null, now, now, null,
    )).toThrow()

    // attention_reason = 'downstream-returned' 合法
    insertChangeset.run(
      ws, epoch, 'cs-downstream', 'outpatient', 'case-ds', 1, 'attention-required',
      null, null, 'downstream-returned', null, null, null, actorId, null, now, now, null,
    )

    // clinical_changeset_open_subject_idx：同一主体不能有两个未关闭变更，关闭后可新建
    insertChangeset.run(
      ws, epoch, 'cs-open-1', 'outpatient', 'case-1', 1, 'open',
      null, null, null, null, null, null, actorId, null, now, now, null,
    )
    expect(() => insertChangeset.run(
      ws, epoch, 'cs-open-2', 'outpatient', 'case-1', 1, 'open',
      null, null, null, null, null, null, actorId, null, now, now, null,
    )).toThrow(/UNIQUE/)

    // 关闭 cs-downstream 后，允许同主体重新创建未关闭变更
    db.driver.prepare(`
      UPDATE clinical_changeset
      SET status = 'closed', attention_reason = NULL, closed_reason = 'encounter-completed', closed_at = ?
      WHERE changeset_id = 'cs-downstream'
    `).run(now)
    insertChangeset.run(
      ws, epoch, 'cs-downstream-2', 'outpatient', 'case-ds', 1, 'open',
      null, null, null, null, null, null, actorId, null, now, now, null,
    )

    // clinical_changeset_group CHECK 约束与唯一槽位索引
    const insertDraftGroup = db.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, investigation_kind, order_action,
        step_no, created_seq, payload_json, locked_field_paths_json, agent_draft_json, status,
        created_at, updated_at
      ) VALUES (?, ?, 'cs-open-1', ?, ?, ?, ?, ?, ?, '{}', '[]', '[]', 'draft', ?, ?)
    `)

    // investigation-batch 必须带 investigation_kind；inpatient-order 必须带 order_action
    expect(() => insertDraftGroup.run(ws, epoch, 'g-bad-inv', 'investigation-batch', null, null, 2, 1, now, now)).toThrow()
    expect(() => insertDraftGroup.run(ws, epoch, 'g-bad-ord', 'inpatient-order', null, null, 5, 2, now, now)).toThrow()

    // 处方与无需用药共用 medication 槽位
    insertDraftGroup.run(ws, epoch, 'g-rx', 'prescription-sheet', null, null, 3, 1, now, now)
    expect(() => insertDraftGroup.run(ws, epoch, 'g-med-none', 'medication-conclusion', null, null, 3, 2, now, now)).toThrow(/UNIQUE/)

    // 不同检查类型可共存，同检查类型冲突
    insertDraftGroup.run(ws, epoch, 'g-inv-lab', 'investigation-batch', 'laboratory', null, 2, 3, now, now)
    insertDraftGroup.run(ws, epoch, 'g-inv-img', 'investigation-batch', 'imaging', null, 2, 4, now, now)
    expect(() => insertDraftGroup.run(ws, epoch, 'g-inv-lab-2', 'investigation-batch', 'laboratory', null, 2, 5, now, now)).toThrow(/UNIQUE/)

    // 多条 inpatient-order 可同时为草稿
    insertDraftGroup.run(ws, epoch, 'g-ord-1', 'inpatient-order', null, 'issue', 5, 6, now, now)
    insertDraftGroup.run(ws, epoch, 'g-ord-2', 'inpatient-order', null, 'request-stop', 5, 7, now, now)

    // draft 状态禁止出现签批字段
    expect(() => db.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
        status, run_id, created_at, updated_at
      ) VALUES (?, ?, 'cs-open-1', 'g-bad-draft', 'clinical-note', 0, 8, 'draft', 'run-1', ?, ?)
    `).run(ws, epoch, now, now)).toThrow()

    // 触发器 1：clinical_changeset_group_no_delete（未签批 draft 可删，已签批组禁删）
    db.driver.prepare("DELETE FROM clinical_changeset_group WHERE group_id = 'g-ord-2'").run()

    // 准备一个内部命令组用于验证触发器 2、3、4、5 与延迟自引用外键
    db.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
        status, run_id, saga_definition_version, execution_binding, catalog_operation_id,
        command_operation, execution_idempotency_key, frozen_payload_sha256,
        approved_by_actor_id, approved_by_practitioner_role_id, approved_at,
        created_at, updated_at
      ) VALUES (
        ?, ?, 'cs-open-1', 'g-note-1', 'clinical-note', 0, 10,
        'queued', 'run-1', 'v1', 'internal-command', 'encounter.clinical-document.sign',
        'clinical-document.sign', 'idem-note-1', ?, ?, ?, ?, ?, ?
      )
    `).run(ws, epoch, SHA64_A, actorId, roleId, now, now, now)

    // 触发器 5：clinical_changeset_group_discard_guard（queued 不能直接丢弃）
    expect(() => db.driver.prepare(
      "UPDATE clinical_changeset_group SET status = 'discarded' WHERE group_id = 'g-note-1'",
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)

    // 触发器 3：clinical_changeset_group_frozen_guard（签批开始后冻结字段不可改）
    expect(() => db.driver.prepare(
      `UPDATE clinical_changeset_group SET payload_json = '{"chiefComplaint":"tamper"}' WHERE group_id = 'g-note-1'`,
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)

    // queued -> executing -> failed（允许填充首次 attempt_*）
    db.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'executing', attempt_actor_id = ?, attempt_practitioner_role_id = ?,
          frozen_acting_context_json = '{}', frozen_expected_versions_json = '{}'
      WHERE group_id = 'g-note-1'
    `).run(actorId, roleId)
    // 触发器 2：executing 不能直接回到 draft
    expect(() => db.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'draft', run_id = NULL, saga_definition_version = NULL, execution_binding = NULL,
          catalog_operation_id = NULL, command_operation = NULL, execution_idempotency_key = NULL,
          frozen_payload_sha256 = NULL, approved_by_actor_id = NULL, approved_by_practitioner_role_id = NULL,
          approved_at = NULL, attempt_actor_id = NULL, attempt_practitioner_role_id = NULL,
          frozen_acting_context_json = NULL, frozen_expected_versions_json = NULL, lease_version = 0
      WHERE group_id = 'g-note-1'
    `).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)

    // executing -> failed 后允许回到 draft（internal-command）
    db.driver.prepare("UPDATE clinical_changeset_group SET status = 'failed' WHERE group_id = 'g-note-1'").run()
    // 也可以走同事接手（先置 skipped 指向新组，延迟自引用外键在事务提交时校验）
    db.driver.exec('BEGIN')
    db.driver.prepare(
      "UPDATE clinical_changeset_group SET status = 'skipped', superseded_by_group_id = 'g-note-2' WHERE group_id = 'g-note-1'",
    ).run()
    db.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
        status, run_id, saga_definition_version, execution_binding, catalog_operation_id,
        command_operation, execution_idempotency_key, frozen_payload_sha256,
        approved_by_actor_id, approved_by_practitioner_role_id, approved_at,
        attempt_actor_id, attempt_practitioner_role_id, frozen_acting_context_json,
        frozen_expected_versions_json, created_at, updated_at
      ) VALUES (
        ?, ?, 'cs-open-1', 'g-note-2', 'clinical-note', 0, 11,
        'committed', 'run-2', 'v1', 'internal-command', 'encounter.clinical-document.sign',
        'clinical-document.sign', 'idem-note-2', ?, ?, ?, ?, ?, ?, '{}', '{}', ?, ?
      )
    `).run(ws, epoch, SHA64_B, actorId, roleId, now, actorId, roleId, now, now)
    db.driver.exec('COMMIT')

    // 触发器 4：clinical_changeset_group_committed_terminal（committed / skipped 终态不可变）
    expect(() => db.driver.prepare(
      "UPDATE clinical_changeset_group SET status = 'failed' WHERE group_id = 'g-note-2'",
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)
    expect(() => db.driver.prepare(
      "UPDATE clinical_changeset_group SET status = 'draft' WHERE group_id = 'g-note-1'",
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)

    // 触发器 1：已签批组禁止删除
    expect(() => db.driver.prepare(
      "DELETE FROM clinical_changeset_group WHERE group_id = 'g-note-2'",
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)

    // 下游状态与退回处理全部 CHECK 约束（含延迟自引用外键 return_resolved_by_group_id）
    // returned 必须提供非空 downstream_reason
    expect(() => db.driver.prepare(`
      UPDATE clinical_changeset_group
      SET downstream_status = 'returned', downstream_status_seq = 1,
          downstream_source = 'internal-pharmacist-review', downstream_reason = '   ',
          downstream_updated_at = ?
      WHERE group_id = 'g-note-2'
    `).run(now)).toThrow()

    db.driver.prepare(`
      UPDATE clinical_changeset_group
      SET downstream_status = 'returned', downstream_status_seq = 1,
          downstream_source = 'internal-pharmacist-review', downstream_reason = '剂量需复核',
          downstream_updated_at = ?
      WHERE group_id = 'g-note-2'
    `).run(now)

    // return_resolution = 'resubmitted' 必须提供 return_resolved_by_group_id 且不能指向自身
    expect(() => db.driver.prepare(`
      UPDATE clinical_changeset_group
      SET return_resolution = 'resubmitted', return_resolved_by_group_id = 'g-note-2', return_resolved_at = ?
      WHERE group_id = 'g-note-2'
    `).run(now)).toThrow()
    db.driver.exec('BEGIN')
    db.driver.prepare(`
      UPDATE clinical_changeset_group
      SET return_resolution = 'resubmitted', return_resolved_by_group_id = 'g-note-3', return_resolved_at = ?
      WHERE group_id = 'g-note-2'
    `).run(now)
    insertDraftGroup.run(ws, epoch, 'g-note-3', 'clinical-note', null, null, 0, 12, now, now)
    db.driver.exec('COMMIT')

    // 触发器 6：clinical_changeset_group_reconciliation_exit（外部写端口结果不明仅能凭对账结论离开）
    db.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, step_no, created_seq,
        status, run_id, saga_definition_version, execution_binding, catalog_operation_id,
        command_operation, execution_idempotency_key, frozen_payload_sha256,
        approved_by_actor_id, approved_by_practitioner_role_id, approved_at,
        attempt_actor_id, attempt_practitioner_role_id, frozen_acting_context_json,
        frozen_expected_versions_json, reconciliation_state, created_at, updated_at
      ) VALUES (
        ?, ?, 'cs-open-1', 'g-ext-1', 'diagnosis-set', 1, 13,
        'ambiguous', 'run-3', 'v1', 'external-write-port', 'encounter.diagnosis.confirm',
        'encounter.confirm-diagnosis', 'idem-ext-1', ?, ?, ?, ?, ?, ?, '{}', '{}', 'frozen', ?, ?
      )
    `).run(ws, epoch, SHA64_A, actorId, roleId, now, actorId, roleId, now, now)

    expect(() => db.driver.prepare(
      "UPDATE clinical_changeset_group SET status = 'failed' WHERE group_id = 'g-ext-1'",
    ).run()).toThrow(/RECONCILIATION_FROZEN/)
    expect(() => db.driver.prepare(
      "UPDATE clinical_changeset_group SET status = 'discarded' WHERE group_id = 'g-ext-1'",
    ).run()).toThrow(/RECONCILIATION_FROZEN/)
    expect(() => db.driver.prepare(
      "UPDATE clinical_changeset_group SET payload_json = '{\"tampered\":true}' WHERE group_id = 'g-ext-1'",
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)
    // 附合法对账结论 confirmed-not-applied -> failed
    db.driver.prepare(
      "UPDATE clinical_changeset_group SET status = 'failed', reconciliation_state = 'confirmed-not-applied' WHERE group_id = 'g-ext-1'",
    ).run()
    // 触发器 2：external-write-port 失败组不得回到 draft
    expect(() => db.driver.prepare(
      "UPDATE clinical_changeset_group SET status = 'draft' WHERE group_id = 'g-ext-1'",
    ).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)

    // 触发器 7：clinical_directive_receipt_binding_guard（仅 structured-directive 组允许写指令回执）
    expect(() => db.driver.prepare(`
      INSERT INTO clinical_directive_receipt (
        workspace_id, epoch, directive_id, changeset_id, group_id, patient_id,
        directive_kind, authored_by_actor_id, authored_by_practitioner_role_id,
        structured_summary_json, created_at
      ) VALUES (?, ?, 'dir-bad', 'cs-open-1', 'g-note-2', 'pat-1', 'prescription-sheet', ?, ?, '{}', ?)
    `).run(ws, epoch, actorId, roleId, now)).toThrow(/DIRECTIVE_BINDING_MISMATCH/)

    expect(db.driver.pragma('foreign_key_check')).toEqual([])
  })
})

describe('clinical-proposal explicit disabled assembly', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('keeps clinical-proposal disabled in the persisted full-hospital assembly (503 MODULE_DISABLED) and leaves legacy draft ops unaffected', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-5-disabled-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const runtimeAssemblyPath = join(directory, 'runtime-assembly.json')
    new RuntimeAssemblyStore({ filePath: runtimeAssemblyPath }).write(createDefaultRuntimeAssemblyProfile({
      preset: 'full-hospital', enabledModules: DEFAULT_ENABLED_MODULE_IDS.filter(id => id !== 'clinical-proposal'),
    }))
    const runtime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-w3-5-default-auth-secret-with-at-least-32-chars',
      cursorSecret: 'test-w3-5-default-cursor-secret-with-at-least-32-chars',
      databasePath: ':memory:',
      dataGovernance: { runtimeDataDir: directory, runtimeAssemblyPath, syncOnBoot: false },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      trustedOrigins: [ORIGIN],
    })
    cleanups.push(async () => { await runtime.close() })

    expect(runtime.moduleHost.bootedModules).not.toContain('clinical-proposal')
    const claimed = await createAndClaimOutpatientCase(runtime)
    const doctorCookie = claimed.doctorCookie

    const disabledRes = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${claimed.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(disabledRes.status).toBe(503)
    expect(apiErrorSchema.parse(await disabledRes.json())).toMatchObject({
      error: { code: 'MODULE_DISABLED' },
    })

    // 模块关闭时旧草稿所有权守卫为空操作，旧草稿路径正常工作
    const legacyDraftRes = await runtime.app.request(
      `/api/his/v1/encounters/${claimed.encounterId}/clinical-document/draft`,
      {
        method: 'PUT',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${claimed.encounterId}`]: claimed.encounterVersion },
          input: {
            document: structuredClinicalDocument,
            expectedDraftVersion: 0,
          },
        }),
      },
    )
    expect(legacyDraftRes.status).toBe(200)
  })
})

describe('clinical-proposal outpatient HTTP runtime: changeset lifecycle, locking, propose/precheck, adopt/dismiss, stale, B5, W4, and D3', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('enforces single open changeset, rev conflict, edit locking, direct-edit adoption, agent propose/precheck, adopt/dismiss, B5 physical exam, W4 guards, stale detection, and D3 access', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const claimed = await createAndClaimOutpatientCase(runtime)
    const doctorCookie = claimed.doctorCookie
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const doctorRoleId = doctorSession.actor.practitionerRoleId!

    // 1. 初始读取返回 null（尚无未关闭变更）
    const emptyReadRes = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${claimed.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(emptyReadRes.status).toBe(200)
    expect(readClinicalChangesetResponseSchema.parse(await emptyReadRes.json()).changeset).toBeNull()

    for (const w4Subject of ['patient', 'care-plan', 'diagnostic-closure'] as const) {
      const w4Read = await runtime.app.request(
        `/api/his/v1/clinical-changesets?subjectKind=${w4Subject}&subjectId=sub-1`,
        { headers: { cookie: doctorCookie } },
      )
      expect(w4Read.status).toBe(w4Subject === 'diagnostic-closure' ? 422 : 403)
      expect(apiErrorSchema.parse(await w4Read.json())).toMatchObject({
        error: { code: w4Subject === 'diagnostic-closure' ? 'CHANGESET_GROUP_KIND_NOT_ENABLED' : 'ROLE_NOT_ALLOWED' },
      })
    }
    const w4Edit = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 0,
          edits: [{
            groupKind: 'longitudinal-action',
            action: 'patch',
            operations: [{ kind: 'set', fieldPath: 'longitudinalAction.note', value: 'test' }],
          }],
        },
      }),
    })
    expect(w4Edit.status).toBe(422)
    expect(apiErrorSchema.parse(await w4Edit.json())).toMatchObject({
      error: { code: 'CHANGESET_GROUP_KIND_NOT_ENABLED' },
    })

    // 3. 医生首次编辑自动创建变更（rev=1），不触发预演（lastPreviewRev === null），且加锁字段路径
    const firstEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 0,
          edits: [{
            groupKind: 'clinical-note',
            action: 'patch',
            operations: [
              { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: '咳嗽伴发热2天' },
              { kind: 'clear', fieldPath: 'clinicalNote.familyHistory' },
            ],
          }],
        },
      }),
    })
    expect(firstEditRes.status).toBe(200)
    const firstEdit = editClinicalChangesetResponseSchema.parse(await firstEditRes.json()).data
    expect(firstEdit.changeset.rev).toBe(1)
    expect(firstEdit.changeset.status).toBe('open')
    expect(firstEdit.changeset.lastPreviewRev).toBeNull()
    expect(firstEdit.changeset.lastPreviewAt).toBeNull()
    const noteGroup = firstEdit.changeset.groups.find(g => g.groupKind === 'clinical-note')!
    expect(noteGroup.payload).toMatchObject({ chiefComplaint: '咳嗽伴发热2天' })
    expect(noteGroup.lockedFieldPaths).toEqual([
      'clinicalNote.chiefComplaint',
      'clinicalNote.familyHistory',
    ])

    // 4. 修订号并发冲突返回 409 CHANGESET_REV_CONFLICT
    const staleRevRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 0,
          edits: [{
            groupKind: 'clinical-note',
            action: 'patch',
            operations: [{ kind: 'set', fieldPath: 'clinicalNote.assessment', value: '并发旧修订' }],
          }],
        },
      }),
    })
    expect(staleRevRes.status).toBe(409)
    expect(apiErrorSchema.parse(await staleRevRes.json())).toMatchObject({
      error: { code: 'CHANGESET_REV_CONFLICT' },
    })

    // 5. 人类调用 clinical-changeset.propose 被网关拒绝（403 OPERATION_IDENTITY_NOT_ALLOWED）
    const humanProposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 1,
          turnId: 'turn-human-bad',
          proposals: [{
            groupKind: 'clinical-note',
            entries: [{ fieldPath: 'clinicalNote.presentIllness', operation: 'set', value: '不应允许' }],
          }],
        },
      }),
    })
    expect(humanProposeRes.status).toBe(403)
    expect(apiErrorSchema.parse(await humanProposeRes.json())).toMatchObject({
      error: { code: 'OPERATION_IDENTITY_NOT_ALLOWED' },
    })

    // 签发具备 clinical-changeset.read 与 clinical-changeset.propose 的 assist Agent Grant
    const agentGrant = await issueDoctorAssistGrant(runtime, adminCookie, doctorRoleId, [
      'clinical-changeset.read',
      'clinical-changeset.propose',
    ])
    const agentHeaders = (idempotencyKey = randomUUID()) => ({
      authorization: `Bearer ${agentGrant.token}`,
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    })

    // assist 智能体调用 edit / adopt / dismiss 被网关拒绝
    for (const humanOnlyPath of [
      '/api/his/v1/clinical-changesets/actions/edit',
      '/api/his/v1/clinical-changesets/actions/adopt',
      '/api/his/v1/clinical-changesets/actions/dismiss',
    ]) {
      const denied = await runtime.app.request(humanOnlyPath, {
        method: 'POST',
        headers: agentHeaders(),
        body: JSON.stringify({ input: {} }),
      })
      expect(denied.status).toBe(403)
    }

    // 6. W4 组类型在智能体提出时同样返回 422 CHANGESET_GROUP_KIND_NOT_ENABLED
    const agentW4Res = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: agentHeaders(),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 1,
          turnId: 'turn-w4',
          proposals: [{
            groupKind: 'longitudinal-action',
            entries: [{ fieldPath: 'longitudinalAction.plan', operation: 'set', value: '随访' }],
          }],
        },
      }),
    })
    expect(agentW4Res.status).toBe(422)
    expect(apiErrorSchema.parse(await agentW4Res.json())).toMatchObject({
      error: { code: 'CHANGESET_GROUP_KIND_NOT_ENABLED' },
    })

    // 7. B5 体格检查起草边界：检查发现返回 422 PHYSICAL_EXAM_SOURCE_NOT_ALLOWED；伪造/窜改测量值同样返回 422；带分诊原值引用放行
    const peFindingRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: agentHeaders(),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 1,
          turnId: 'turn-pe-1',
          proposals: [{
            groupKind: 'clinical-note',
            entries: [{
              fieldPath: 'clinicalNote.physicalExamination',
              operation: 'set',
              value: '双肺可闻及湿啰音',
            }],
          }],
        },
      }),
    })
    expect(peFindingRes.status).toBe(422)
    expect(apiErrorSchema.parse(await peFindingRes.json())).toMatchObject({
      error: { code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED' },
    })

    expect(claimed.triageObservationId).not.toBeNull()
    const peTamperedMeasurementRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: agentHeaders(),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 1,
          turnId: 'turn-pe-2',
          proposals: [{
            groupKind: 'clinical-note',
            entries: [{
              fieldPath: 'clinicalNote.physicalExamMeasurements[vital-temp]',
              operation: 'list-add',
              rowId: 'vital-temp',
              value: {
                rowId: 'vital-temp',
                code: 'temperature',
                value: 39.9, // 篡改数值（实际分诊记录为 38.6）
                unit: '°C',
                sourceReference: `Observation/${claimed.triageObservationId}`,
              },
            }],
          }],
        },
      }),
    })
    expect(peTamperedMeasurementRes.status).toBe(422)
    expect(apiErrorSchema.parse(await peTamperedMeasurementRes.json())).toMatchObject({
      error: { code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED' },
    })

    // 8. 智能体提出：未锁定字段 -> fill；已锁定字段 -> suggestion；客观测量原值 -> list-add；处方列表 -> list-add + 静态预检
    const proposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: agentHeaders(),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 1,
          turnId: 'turn-1',
          proposals: [
            {
              groupKind: 'clinical-note',
              entries: [
                {
                  draftId: 'draft-hpi',
                  fieldPath: 'clinicalNote.presentIllness',
                  operation: 'set',
                  value: '患者两天前起阵发性咳嗽，伴发热最高 38.4°C。',
                  rationale: '整合问诊与分诊信息',
                  sourceReferences: [
                    { reference: `Encounter/${claimed.encounterId}`, versionId: claimed.encounterVersion },
                  ],
                },
                {
                  draftId: 'draft-cc-suggestion',
                  fieldPath: 'clinicalNote.chiefComplaint',
                  operation: 'set',
                  value: '阵发性咳嗽伴发热两天（建议补充）',
                  rationale: '已锁定字段仅作建议',
                },
                {
                  draftId: 'draft-family-suggestion',
                  fieldPath: 'clinicalNote.familyHistory',
                  operation: 'set',
                  value: '否认传染病家族史',
                  rationale: '已清空锁定字段仅作建议',
                },
                {
                  draftId: 'draft-vital-temp',
                  fieldPath: 'clinicalNote.physicalExamMeasurements[vital-temp]',
                  operation: 'list-add',
                  rowId: 'vital-temp',
                  value: {
                    rowId: 'vital-temp',
                    code: 'temperature',
                    label: '体温',
                    value: 38.6,
                    unit: '°C',
                    sourceReference: `Observation/${claimed.triageObservationId}`,
                  },
                },
              ],
            },
            {
              groupKind: 'prescription-sheet',
              entries: [
                {
                  draftId: 'draft-rx-1',
                  fieldPath: 'prescription.items[rx-1]',
                  operation: 'list-add',
                  rowId: 'rx-1',
                  value: {
                    rowId: 'rx-1',
                    catalogItemId: 'medication-oseltamivir',
                    courseDays: 5,
                    doseText: '75 mg',
                    frequencyCode: 'BID',
                    routeCode: 'PO',
                    quantity: 10,
                  },
                  sourceReferences: [
                    { reference: `Observation/${claimed.triageObservationId}`, versionId: claimed.triageObservationVersion },
                  ],
                },
              ],
            },
          ],
        },
      }),
    })
    expect(proposeRes.status).toBe(200)
    const proposed = proposeClinicalChangesetResponseSchema.parse(await proposeRes.json()).data
    expect(proposed.changeset.rev).toBe(2)

    const proposedNote = proposed.changeset.groups.find(g => g.groupKind === 'clinical-note')!
    // 智能体绝不修改医生内容层
    expect(proposedNote.payload).toEqual({ chiefComplaint: '咳嗽伴发热2天' })
    expect(proposedNote.agentDrafts.find(d => d.draftId === 'draft-hpi')?.kind).toBe('fill')
    expect(proposedNote.agentDrafts.find(d => d.draftId === 'draft-cc-suggestion')?.kind).toBe('suggestion')
    expect(proposedNote.agentDrafts.find(d => d.draftId === 'draft-family-suggestion')?.kind).toBe('suggestion')
    expect(proposedNote.agentDrafts.find(d => d.draftId === 'draft-vital-temp')?.kind).toBe('list-add')
    expect(proposedNote.agentDrafts.find(d => d.draftId === 'draft-vital-temp')?.sourceReferences).toEqual([
      { reference: `Observation/${claimed.triageObservationId}`, versionId: claimed.triageObservationVersion! },
    ])

    const proposedRx = proposed.changeset.groups.find(g => g.groupKind === 'prescription-sheet')!
    expect(proposedRx.payload).toEqual({})
    expect(proposedRx.agentDrafts[0]?.kind).toBe('list-add')
    expect(proposed.precheckByGroup[proposedRx.groupId]?.cdsEvaluated).toBe(true)
    expect(proposedRx.agentDrafts[0]?.precheck.cdsEvaluated).toBe(true)

    // 9. 医生直接修改草稿字段视为采纳，移入医生内容并加锁且写审计（记录提出者与采纳人）
    const directEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 2,
          edits: [{
            groupKind: 'clinical-note',
            action: 'patch',
            operations: [{
              kind: 'set',
              fieldPath: 'clinicalNote.presentIllness',
              value: '患者两天前起阵发性咳嗽，伴发热最高 38.4°C，无明显气促。',
              adoptedFromDraftId: 'draft-hpi',
            }],
          }],
        },
      }),
    })
    expect(directEditRes.status).toBe(200)
    const directEdited = editClinicalChangesetResponseSchema.parse(await directEditRes.json()).data
    expect(directEdited.changeset.rev).toBe(3)
    expect(directEdited.adoptedEntries).toHaveLength(1)
    expect(directEdited.adoptedEntries[0]).toMatchObject({
      draftId: 'draft-hpi',
      fieldPath: 'clinicalNote.presentIllness',
      proposedByActorId: agentGrant.agentActorId,
      adoptedByActorId: doctorSession.actor.actorId,
      mode: 'direct-edit',
    })
    const noteAfterDirectEdit = directEdited.changeset.groups.find(g => g.groupKind === 'clinical-note')!
    expect(noteAfterDirectEdit.lockedFieldPaths).toContain('clinicalNote.presentIllness')
    expect(noteAfterDirectEdit.agentDrafts.some(d => d.draftId === 'draft-hpi')).toBe(false)

    // 10. 显式采纳客观测量草稿（按条目采纳），验证移入医生内容、加锁与审计记录
    const adoptVitalRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 3,
          scope: 'entry',
          draftId: 'draft-vital-temp',
        },
      }),
    })
    expect(adoptVitalRes.status).toBe(200)
    const adoptedVital = adoptClinicalChangesetResponseSchema.parse(await adoptVitalRes.json()).data
    expect(adoptedVital.changeset.rev).toBe(4)
    expect(adoptedVital.adoptedEntries[0]).toMatchObject({
      draftId: 'draft-vital-temp',
      proposedByActorId: agentGrant.agentActorId,
      adoptedByActorId: doctorSession.actor.actorId,
      mode: 'explicit-adopt',
      staleConfirmed: false,
    })
    const auditEvents = new AuditQuery(runtime.database).list({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
    }).filter(event => event.operation === 'clinical-changeset.draft-adopted')
    expect(auditEvents.length).toBeGreaterThanOrEqual(2)

    // 11. 智能体再提一轮草稿（turn-2），测试按条目丢弃与按轮次一键撤销
    const proposeTurn2Res = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: agentHeaders(),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 4,
          turnId: 'turn-2',
          proposals: [
            {
              groupKind: 'clinical-note',
              entries: [
                { draftId: 'draft-t2-assess', fieldPath: 'clinicalNote.assessment', operation: 'set', value: '急性上呼吸道感染' },
                { draftId: 'draft-t2-plan', fieldPath: 'clinicalNote.disposition', operation: 'set', value: '门诊随诊' },
              ],
            },
            {
              groupKind: 'diagnosis-set',
              entries: [
                {
                  draftId: 'draft-t2-dx',
                  fieldPath: 'diagnosis.items[dx-1]',
                  operation: 'list-add',
                  rowId: 'dx-1',
                  value: { rowId: 'dx-1', catalogItemId: 'diagnosis-acute-upper-respiratory-infection', role: 'primary' },
                },
              ],
            },
          ],
        },
      }),
    })
    expect(proposeTurn2Res.status).toBe(200)
    expect(proposeClinicalChangesetResponseSchema.parse(await proposeTurn2Res.json()).data.changeset.rev).toBe(5)

    // 逐条丢弃 turn-1 建议 draft-cc-suggestion
    const dismissEntryRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/dismiss', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 5,
          mode: 'entries',
          draftIds: ['draft-cc-suggestion'],
        },
      }),
    })
    expect(dismissEntryRes.status).toBe(200)
    const dismissedEntry = dismissClinicalChangesetResponseSchema.parse(await dismissEntryRes.json()).data
    expect(dismissedEntry.dismissedDraftIds).toEqual(['draft-cc-suggestion'])
    expect(dismissedEntry.changeset.rev).toBe(6)

    // 一键撤销整轮 turn-2 的全部未采纳草稿（跨病历组与诊断组）
    const dismissTurnRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/dismiss', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 6,
          mode: 'turn',
          turnId: 'turn-2',
        },
      }),
    })
    expect(dismissTurnRes.status).toBe(200)
    const dismissedTurn = dismissClinicalChangesetResponseSchema.parse(await dismissTurnRes.json()).data
    expect(dismissedTurn.dismissedDraftIds.toSorted()).toEqual([
      'draft-t2-assess',
      'draft-t2-dx',
      'draft-t2-plan',
    ])
    expect(dismissedTurn.changeset.rev).toBe(7)

    // 12. 过期草稿检测（路径 A：所引用 FHIR 资源版本变更；路径 B：clinical-evidence 外部报告入账钩子）
    // 先把 triage Observation 更新为新版本，触发引用它的 draft-rx-1 过期
    const obsActor = {
      actorId: doctorSession.actor.actorId,
      actorKind: 'human' as const,
      epoch: 'epoch-1',
      practitionerRoleId: doctorRoleId,
      roleCode: 'outpatient-doctor',
      scenarioRunId: 'default',
      workspaceId: 'workspace-demo',
    }
    const existingObs = runtime.fhir.read(obsActor, 'Observation', claimed.triageObservationId!)
    runtime.fhir.update(
      obsActor,
      { ...existingObs, note: [{ text: '分诊复测核对' }] },
      existingObs.meta!.versionId!,
    )

    // 读取视图应实时标记 draft-rx-1 为 stale = true
    const readStaleRes = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${claimed.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(readStaleRes.status).toBe(200)
    const staleView = readClinicalChangesetResponseSchema.parse(await readStaleRes.json()).changeset!
    const staleRxDraft = staleView.groups
      .find(g => g.groupKind === 'prescription-sheet')!
      .agentDrafts.find(d => d.draftId === 'draft-rx-1')!
    expect(staleRxDraft.stale).toBe(true)

    // 批量采纳（scope='all'）自动跳过过期草稿，只采纳未过期的 draft-family-suggestion
    const batchAdoptRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 7,
          scope: 'all',
        },
      }),
    })
    expect(batchAdoptRes.status).toBe(200)
    const batchAdopted = adoptClinicalChangesetResponseSchema.parse(await batchAdoptRes.json()).data
    expect(batchAdopted.adoptedEntries.map(e => e.draftId)).toEqual(['draft-family-suggestion'])
    expect(batchAdopted.skippedStaleDraftIds).toEqual(['draft-rx-1'])
    expect(batchAdopted.changeset.rev).toBe(8)

    // 单条采纳过期草稿不带 confirmStale 被拒绝（409 CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED）
    const singleStaleDenied = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 8,
          scope: 'entry',
          draftId: 'draft-rx-1',
        },
      }),
    })
    expect(singleStaleDenied.status).toBe(409)
    expect(apiErrorSchema.parse(await singleStaleDenied.json())).toMatchObject({
      error: { code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED' },
    })

    // 带显式 confirmStale: true 后成功采纳
    const singleStaleConfirm = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 8,
          scope: 'entry',
          draftId: 'draft-rx-1',
          confirmStale: true,
        },
      }),
    })
    expect(singleStaleConfirm.status).toBe(200)
    const confirmedStale = adoptClinicalChangesetResponseSchema.parse(await singleStaleConfirm.json()).data
    expect(confirmedStale.adoptedEntries[0]).toMatchObject({
      draftId: 'draft-rx-1',
      staleConfirmed: true,
    })
    expect(confirmedStale.changeset.rev).toBe(9)

    // 路径 B：智能体再提一条不带资源版本漂移的草稿，随后由 clinical-evidence 入账外部报告，自动标为过期
    const proposeBeforeReportRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: agentHeaders(),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 9,
          turnId: 'turn-3',
          proposals: [{
            groupKind: 'clinical-note',
            entries: [{
              draftId: 'draft-before-ext-report',
              fieldPath: 'clinicalNote.followUp',
              operation: 'set',
              value: '3日后门诊复诊',
            }],
          }],
        },
      }),
    })
    expect(proposeBeforeReportRes.status).toBe(200)
    expect(proposeClinicalChangesetResponseSchema.parse(await proposeBeforeReportRes.json()).data.changeset.rev).toBe(10)

    const ingestRes = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
      method: 'POST',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({
        ingestionChannel: 'external-evidence-source',
        sourceSystem: 'ext-lis-partner',
        fillerReportNo: 'EXT-LAB-0148-1',
        category: 'laboratory',
        reportStatus: 'final',
        issuedAt: '2026-08-24T10:00:00+08:00',
        patientId: claimed.patientId,
        conclusionText: 'CRP 明显升高',
        observations: [{
          code: '1988-5',
          display: 'C-reactive protein',
          status: 'final',
          valueQuantity: { value: 42.5, unit: 'mg/L' },
        }],
      }),
    })
    expect(ingestRes.status).toBe(200)

    const readAfterIngestRes = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${claimed.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(readAfterIngestRes.status).toBe(200)
    const afterIngestDraft = readClinicalChangesetResponseSchema.parse(await readAfterIngestRes.json())
      .changeset!.groups.find(g => g.groupKind === 'clinical-note')!
      .agentDrafts.find(d => d.draftId === 'draft-before-ext-report')!
    expect(afterIngestDraft.stale).toBe(true)
    expect(afterIngestDraft.staleReason).toContain('external-report-ingested:')

    // 13. 丢弃整组加锁：先丢弃 diagnosis-set，再由智能体提出同组内容应作为 suggestion（而非 fill）
    const discardGroupRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 10,
          edits: [{
            groupKind: 'medication-conclusion',
            action: 'discard-group',
          }],
        },
      }),
    })
    expect(discardGroupRes.status).toBe(200)
    expect(editClinicalChangesetResponseSchema.parse(await discardGroupRes.json()).data.changeset.rev).toBe(11)

    // 14. 转交后持久化与 D3 访问裁决：转交给同科室另一名门诊医生后，原医生只读不可写，新医生继承完整变更
    const listTeamRes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${claimed.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    const activeAttending = (await listTeamRes.json() as {
      assignments: Array<{ assignmentId: string; organizationId: string; status: string; teamRole: string }>
    }).assignments.find(a => a.status === 'active' && a.teamRole === 'outpatient-attending')!
    await ensureDepartmentOrganization(runtime, activeAttending.organizationId, '全科医学科')
    const extraDoctor = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: activeAttending.organizationId,
      displayName: '接力门诊医生',
      email: 'doctor-handoff-w35@test.clinmesh.local',
      password: TEST_PASSWORD,
    })

    const transferRes = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedAssignmentId: activeAttending.assignmentId,
          targetPractitionerRoleId: extraDoctor.practitionerRoleId,
          reason: '同科室门诊接力',
        },
      }),
    })
    expect(transferRes.status).toBe(200)

    // 原医生处于交班只读期：可读变更，但写入返回 403 ROLE_NOT_ALLOWED
    const oldDoctorRead = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${claimed.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(oldDoctorRead.status).toBe(200)
    const oldDoctorWrite = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 11,
          edits: [{
            groupKind: 'clinical-note',
            action: 'patch',
            operations: [{ kind: 'set', fieldPath: 'clinicalNote.assessment', value: '越权编辑' }],
          }],
        },
      }),
    })
    expect(oldDoctorWrite.status).toBe(403)
    expect(apiErrorSchema.parse(await oldDoctorWrite.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // 新医生读取完整保留的变更并可继续编辑
    const newDoctorRead = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${claimed.caseId}`,
      {
        headers: {
          cookie: extraDoctor.cookie,
          'x-clinmesh-practitioner-role': extraDoctor.practitionerRoleId,
        },
      },
    )
    expect(newDoctorRead.status).toBe(200)
    const inherited = readClinicalChangesetResponseSchema.parse(await newDoctorRead.json()).changeset!
    expect(inherited.rev).toBe(11)
    expect(inherited.groups.find(g => g.groupKind === 'clinical-note')?.payload).toMatchObject({
      chiefComplaint: '咳嗽伴发热2天',
    })
  })
})

describe('clinical-proposal A8 legacy draft ownership guard (all 12 outpatient draft ops, internal bypass, and first-edit import)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('imports uncommitted legacy drafts on first changeset edit, blocks all 12 outpatient legacy draft ops with 409 CHANGESET_OWNS_DRAFT, and honors explicit internal bypass', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const { doctorCookie, started: claimed } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const encRef = `Encounter/${claimed.encounterId}`
    const expectedVersions = { [encRef]: claimed.encounterVersion }

    // 1. 在尚无待签批变更前，先在旧路径保存未提交草稿（病历、诊断、处方、检验、功能检查、放射）
    expect((await runtime.app.request(`/api/his/v1/encounters/${claimed.encounterId}/clinical-document/draft`, {
      method: 'PUT',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions,
        input: { document: structuredClinicalDocument, expectedDraftVersion: 0 },
      }),
    })).status).toBe(200)

    expect((await runtime.app.request(`/api/his/v1/encounters/${claimed.encounterId}/diagnosis/draft`, {
      method: 'PUT',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions,
        input: {
          entries: [{ catalogItemId: 'diagnosis-acute-upper-respiratory-infection', role: 'primary' }],
          expectedDraftVersion: 0,
        },
      }),
    })).status).toBe(200)

    expect((await runtime.app.request(`/api/his/v1/encounters/${claimed.encounterId}/prescription/draft`, {
      method: 'PUT',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions,
        input: {
          items: [{
            catalogItemId: 'medication-oseltamivir',
            courseDays: 5,
            doseText: '75 mg',
            frequencyCode: 'BID',
            routeCode: 'PO',
            quantity: 10,
          }],
          expectedDraftVersion: 0,
        },
      }),
    })).status).toBe(200)

    const clinicalCatalog = clinicalCatalogSchema.parse(
      await (await runtime.app.request('/api/his/v1/catalogs/clinical', {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    const labService = clinicalCatalog.laboratory.find(item => item.id === 'lab-cbc')!
    expect(labService).toBeDefined()
    const labIndicationCode = labService.allowedIndicationCodes[0]!

    expect((await runtime.app.request(`/api/his/v1/encounters/${claimed.encounterId}/laboratory-request/draft`, {
      method: 'PUT',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions,
        input: {
          catalogItemId: 'lab-cbc',
          indicationCode: labIndicationCode,
          expectedDraftVersion: 0,
        },
      }),
    })).status).toBe(200)

    expect((await runtime.app.request(`/api/his/v1/encounters/${claimed.encounterId}/examination-request/draft`, {
      method: 'PUT',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions,
        input: {
          serviceId: 'examination-ecg-12-lead',
          indication: '评估心电活动',
          expectedDraftVersion: 0,
        },
      }),
    })).status).toBe(200)

    expect((await runtime.app.request(`/api/his/v1/encounters/${claimed.encounterId}/imaging-request/draft`, {
      method: 'PUT',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions,
        input: {
          serviceId: 'imaging-chest-radiograph',
          indication: '评估肺部渗出',
          expectedDraftVersion: 0,
        },
      }),
    })).status).toBe(200)

    // 2. 医生首次在待签批变更中编辑上述全部门诊组（含病理组）-> 导入旧草稿并接管所有权
    const importEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 0,
          edits: [
            {
              groupKind: 'clinical-note',
              action: 'patch',
              operations: [{ kind: 'set', fieldPath: 'clinicalNote.followUp', value: '变更中追加随访要求' }],
            },
            {
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'diagnosis.items[dx-extra]',
                rowId: 'dx-extra',
                value: { catalogItemId: 'diagnosis-fever', role: 'secondary' },
              }],
            },
            {
              groupKind: 'prescription-sheet',
              action: 'patch',
              operations: [{
                kind: 'set',
                fieldPath: 'prescription.items[legacy-rx-1].quantity',
                value: 20,
              }],
            },
            {
              groupKind: 'investigation-batch',
              investigationKind: 'laboratory',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'investigation.items[lab-extra]',
                rowId: 'lab-extra',
                value: { catalogItemId: 'lab-crp', indicationCode: labIndicationCode },
              }],
            },
            {
              groupKind: 'investigation-batch',
              investigationKind: 'examination',
              action: 'patch',
              operations: [{
                kind: 'set',
                fieldPath: 'investigation.items[legacy-examination-1].indication',
                value: '变更接管后的功能检查指征',
              }],
            },
            {
              groupKind: 'investigation-batch',
              investigationKind: 'imaging',
              action: 'patch',
              operations: [{
                kind: 'set',
                fieldPath: 'investigation.items[legacy-imaging-1].indication',
                value: '变更接管后的放射检查指征',
              }],
            },
            {
              groupKind: 'investigation-batch',
              investigationKind: 'pathology',
              action: 'patch',
              operations: [{
                kind: 'upsert-row',
                fieldPath: 'investigation.items[path-1]',
                rowId: 'path-1',
                value: {
                  serviceId: 'pathology-breast-slide-consultation',
                  purpose: '外院切片复核会诊',
                  sourceProcedureReference: 'Procedure/proc-ext-1',
                },
              }],
            },
          ],
        },
      }),
    })
    expect(importEditRes.status).toBe(200)
    const imported = editClinicalChangesetResponseSchema.parse(await importEditRes.json()).data
    expect(imported.importedLegacyGroupKinds).toEqual(expect.arrayContaining([
      'clinical-note',
      'diagnosis-set',
      'prescription-sheet',
      'investigation-batch',
    ]))
    const importedNote = imported.changeset.groups.find(g => g.groupKind === 'clinical-note')!
    expect(importedNote.payload).toMatchObject({
      chiefComplaint: structuredClinicalDocument.chiefComplaint,
      presentIllness: structuredClinicalDocument.historyOfPresentIllness,
      followUp: '变更中追加随访要求',
    })
    expect(importedNote.lockedFieldPaths).toEqual(expect.arrayContaining([
      'clinicalNote.chiefComplaint',
      'clinicalNote.presentIllness',
      'clinicalNote.followUp',
    ]))
    const importedDx = imported.changeset.groups.find(g => g.groupKind === 'diagnosis-set')!
    expect((importedDx.payload.items as Array<{ catalogItemId: string }>).map(i => i.catalogItemId)).toEqual([
      'diagnosis-acute-upper-respiratory-infection',
      'diagnosis-fever',
    ])
    expect(importedDx.lockedFieldPaths).toEqual(expect.arrayContaining([
      'diagnosis.items[legacy-dx-1]',
    ]))
    const importedRx = imported.changeset.groups.find(g => g.groupKind === 'prescription-sheet')!
    expect(importedRx.payload.items).toEqual([
      expect.objectContaining({
        rowId: 'legacy-rx-1',
        catalogItemId: 'medication-oseltamivir',
        quantity: 20,
      }),
    ])
    expect(importedRx.lockedFieldPaths).toEqual(expect.arrayContaining([
      'prescription.items[legacy-rx-1]',
    ]))
    const importedLab = imported.changeset.groups.find(
      g => g.groupKind === 'investigation-batch' && g.investigationKind === 'laboratory',
    )!
    expect(importedLab.lockedFieldPaths).toEqual(expect.arrayContaining([
      'investigation.items[legacy-lab-1]',
    ]))

    // 2b. 旧草稿导入并加锁后，智能体对导入字段调用 propose 必须生成 suggestion 而非 fill
    const adminCookieForImport = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const importAgentGrant = await issueDoctorAssistGrant(
      runtime,
      adminCookieForImport,
      doctorSession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )
    const proposeOnImportedRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${importAgentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: imported.changeset.rev,
          turnId: 'turn-after-legacy-import',
          proposals: [
            {
              groupKind: 'clinical-note',
              entries: [{
                fieldPath: 'clinicalNote.chiefComplaint',
                operation: 'set',
                value: '智能体对旧草稿导入字段的修订建议',
              }],
            },
            {
              groupKind: 'prescription-sheet',
              entries: [{
                fieldPath: 'prescription.items[legacy-rx-1].doseText',
                operation: 'set',
                value: '150 mg',
              }],
            },
          ],
        },
      }),
    })
    expect(proposeOnImportedRes.status).toBe(200)
    const proposedOnImported = proposeClinicalChangesetResponseSchema.parse(await proposeOnImportedRes.json()).data
    const noteDraftAfterImport = proposedOnImported.changeset.groups
      .find(g => g.groupKind === 'clinical-note')!
      .agentDrafts.find(d => d.fieldPath === 'clinicalNote.chiefComplaint')
    expect(noteDraftAfterImport?.kind).toBe('suggestion')
    const rxDraftAfterImport = proposedOnImported.changeset.groups
      .find(g => g.groupKind === 'prescription-sheet')!
      .agentDrafts.find(d => d.fieldPath === 'prescription.items[legacy-rx-1].doseText')
    expect(rxDraftAfterImport?.kind).toBe('suggestion')

    // 3. 验证首批接入范围内全部 12 个门诊旧草稿操作直接调用一律返回 409 CHANGESET_OWNS_DRAFT
    const legacyDraftChecks: Array<{
      readonly opId: string
      readonly method: 'PUT' | 'DELETE'
      readonly path: string
      readonly body: unknown
    }> = [
      {
        opId: 'encounter.clinical-document.draft.set',
        method: 'PUT',
        path: `/api/his/v1/encounters/${claimed.encounterId}/clinical-document/draft`,
        body: { expectedVersions, input: { document: structuredClinicalDocument, expectedDraftVersion: 1 } },
      },
      {
        opId: 'encounter.diagnosis.draft.set',
        method: 'PUT',
        path: `/api/his/v1/encounters/${claimed.encounterId}/diagnosis/draft`,
        body: { expectedVersions, input: { entries: [{ catalogItemId: 'diagnosis-acute-upper-respiratory-infection', role: 'primary' }], expectedDraftVersion: 1 } },
      },
      {
        opId: 'encounter.prescription.draft.set',
        method: 'PUT',
        path: `/api/his/v1/encounters/${claimed.encounterId}/prescription/draft`,
        body: {
          expectedVersions,
          input: {
            items: [{
              catalogItemId: 'medication-oseltamivir',
              courseDays: 5,
              doseText: '75 mg',
              frequencyCode: 'BID',
              routeCode: 'PO',
              quantity: 10,
            }],
            expectedDraftVersion: 1,
          },
        },
      },
      {
        opId: 'encounter.prescription.draft.delete',
        method: 'DELETE',
        path: `/api/his/v1/encounters/${claimed.encounterId}/prescription/draft`,
        body: { expectedVersions, input: { expectedDraftVersion: 1 } },
      },
      {
        opId: 'encounter.laboratory-request.draft.set',
        method: 'PUT',
        path: `/api/his/v1/encounters/${claimed.encounterId}/laboratory-request/draft`,
        body: { expectedVersions, input: { catalogItemId: 'lab-cbc', indicationCode: labIndicationCode, expectedDraftVersion: 1 } },
      },
      {
        opId: 'encounter.laboratory-request.draft.delete',
        method: 'DELETE',
        path: `/api/his/v1/encounters/${claimed.encounterId}/laboratory-request/draft`,
        body: { expectedVersions, input: { expectedDraftVersion: 1 } },
      },
      {
        opId: 'encounter.examination-request.draft.set',
        method: 'PUT',
        path: `/api/his/v1/encounters/${claimed.encounterId}/examination-request/draft`,
        body: { expectedVersions, input: { serviceId: 'examination-ecg-12-lead', indication: '复查', expectedDraftVersion: 1 } },
      },
      {
        opId: 'encounter.examination-request.draft.delete',
        method: 'DELETE',
        path: `/api/his/v1/encounters/${claimed.encounterId}/examination-request/draft`,
        body: { expectedVersions, input: { expectedDraftVersion: 1 } },
      },
      {
        opId: 'encounter.imaging-request.draft.set',
        method: 'PUT',
        path: `/api/his/v1/encounters/${claimed.encounterId}/imaging-request/draft`,
        body: { expectedVersions, input: { serviceId: 'imaging-chest-radiograph', indication: '复查', expectedDraftVersion: 1 } },
      },
      {
        opId: 'encounter.imaging-request.draft.delete',
        method: 'DELETE',
        path: `/api/his/v1/encounters/${claimed.encounterId}/imaging-request/draft`,
        body: { expectedVersions, input: { expectedDraftVersion: 1 } },
      },
      {
        opId: 'encounter.pathology-request.draft.set',
        method: 'PUT',
        path: `/api/his/v1/encounters/${claimed.encounterId}/pathology-request/draft`,
        body: {
          expectedVersions,
          input: {
            serviceId: 'pathology-breast-slide-consultation',
            purpose: '切片复核',
            sourceProcedureReference: 'Procedure/proc-ext-1',
            expectedDraftVersion: 0,
          },
        },
      },
      {
        opId: 'encounter.pathology-request.draft.delete',
        method: 'DELETE',
        path: `/api/his/v1/encounters/${claimed.encounterId}/pathology-request/draft`,
        body: { expectedVersions, input: { expectedDraftVersion: 1 } },
      },
    ]

    expect(legacyDraftChecks).toHaveLength(12)
    for (const check of legacyDraftChecks) {
      const res = await runtime.app.request(check.path, {
        method: check.method,
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify(check.body),
      })
      expect(res.status, check.opId).toBe(409)
      expect(apiErrorSchema.parse(await res.json()), check.opId).toMatchObject({
        error: { code: 'CHANGESET_OWNS_DRAFT' },
      })
    }

    // 4. 单元测试验证为签批执行器预留的显式内部放行参数生效（bypassChangesetOwnershipGuard: true）
    const actorContext = await runtime.identity.resolveActorContext(
      new Headers({
        cookie: doctorCookie,
        'x-clinmesh-practitioner-role': doctorSession.actor.practitionerRoleId!,
      }),
      'encounter.clinical-document.draft.set',
    )
    const outpatientPort = runtime.moduleHost.ports.resolve(OUTPATIENT_PORT)
    const pharmacyPort = runtime.moduleHost.ports.resolve(PHARMACY_PORT)
    const diagnosticsPort = runtime.moduleHost.ports.resolve(DIAGNOSTICS_PORT)

    // 不带放行开关直接调用服务同样被拦截
    expect(() => outpatientPort.saveClinicalDocumentDraft({
      context: actorContext,
      document: structuredClinicalDocument,
      encounterId: claimed.encounterId,
      expectedDraftVersion: 1,
      expectedVersions,
      idempotencyKey: randomUUID(),
    })).toThrow(/CHANGESET_OWNS_DRAFT|接管/)

    // 带显式放行参数成功执行（供后续签批执行器内部微步骤使用）
    const docBypassed = outpatientPort.saveClinicalDocumentDraft({
      bypassChangesetOwnershipGuard: true,
      context: actorContext,
      document: structuredClinicalDocument,
      encounterId: claimed.encounterId,
      expectedDraftVersion: 1,
      expectedVersions,
      idempotencyKey: randomUUID(),
    })
    expect(docBypassed.data.draftVersion).toBe(2)

    const dxBypassed = outpatientPort.saveDiagnosisDraft({
      bypassChangesetOwnershipGuard: true,
      context: actorContext,
      encounterId: claimed.encounterId,
      entries: [{ catalogItemId: 'diagnosis-acute-upper-respiratory-infection', role: 'primary' }],
      expectedDraftVersion: 1,
      expectedVersions,
      idempotencyKey: randomUUID(),
    })
    expect(dxBypassed.data.draftVersion).toBe(2)

    const rxBypassed = pharmacyPort.savePrescriptionDraft({
      bypassChangesetOwnershipGuard: true,
      context: actorContext,
      encounterId: claimed.encounterId,
      expectedDraftVersion: 1,
      expectedVersions,
      idempotencyKey: randomUUID(),
      items: [{
        catalogItemId: 'medication-oseltamivir',
        courseDays: 5,
        doseText: '75 mg',
        frequencyCode: 'BID',
        routeCode: 'PO',
        quantity: 10,
      }],
    })
    expect(rxBypassed.data.draftVersion).toBe(2)

    const labBypassed = diagnosticsPort.saveLaboratoryRequestDraft({
      bypassChangesetOwnershipGuard: true,
      context: actorContext,
      encounterId: claimed.encounterId,
      expectedDraftVersion: 1,
      expectedVersions,
      idempotencyKey: randomUUID(),
      catalogItemId: 'lab-cbc',
      indicationCode: labIndicationCode,
    })
    expect(labBypassed.data.draftVersion).toBe(2)
  })
})

describe('clinical-proposal inpatient HTTP runtime (multiple inpatient-order groups, discharge group, ward D3 access, and unaffected inpatient draft ops)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('supports multiple independent inpatient-order groups & discharge group, enforces ward D3 access, and leaves inpatient material-estimate & pci-selection drafts unaffected', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', TEST_PASSWORD)
    const inpatientDoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)
    const outpatientDoctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', TEST_PASSWORD)

    const createPatientRes = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1970-05-12',
          gender: 'male',
          identifier: `PAT-IP-${randomUUID().slice(0, 8)}`,
          name: '住院变更测试患者',
        },
      }),
    })
    expect(createPatientRes.status).toBe(200)
    const patient = createPatientResponseSchema.parse(await createPatientRes.json()).data.patient
    const patientFhir = fhirResourceSchema.parse(
      await (await runtime.app.request(`/fhir/R5/Patient/${patient.id}`, {
        headers: { cookie: registrarCookie },
      })).json(),
    )

    const admitRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        input: {
          expectedEpoch: 'epoch-1',
          patientId: patientFhir.id,
          patientVersion: patientFhir.meta!.versionId,
          admissionRoute: 'direct',
          wardId: 'ward-general',
          depositFen: 100000,
        },
      }),
    })
    expect(admitRes.status).toBe(200)
    const admission = inpatientCommandResponseSchema.parse(await admitRes.json()).data.admission

    // 门诊医生访问住院主体变更返回 403 ROLE_NOT_ALLOWED
    const crossRoleRes = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=inpatient&subjectId=${admission.id}`,
      { headers: { cookie: outpatientDoctorCookie } },
    )
    expect(crossRoleRes.status).toBe(403)
    expect(apiErrorSchema.parse(await crossRoleRes.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // 住院医生可在同一变更中同时创建多条独立 inpatient-order 组与 1 条 inpatient-discharge 组
    const inpatientEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(inpatientDoctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: 0,
          edits: [
            {
              groupId: 'ip-order-issue-1',
              groupKind: 'inpatient-order',
              orderAction: 'issue',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'inpatientOrder.kind', value: 'medication' },
                { kind: 'set', fieldPath: 'inpatientOrder.duration', value: 'long' },
                { kind: 'set', fieldPath: 'inpatientOrder.catalogItemId', value: 'medication-aspirin' },
                { kind: 'set', fieldPath: 'inpatientOrder.doseText', value: '100 mg' },
              ],
            },
            {
              groupId: 'ip-order-stop-1',
              groupKind: 'inpatient-order',
              orderAction: 'request-stop',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'inpatientOrder.orderId', value: 'order-prev-1' },
                { kind: 'set', fieldPath: 'inpatientOrder.reason', value: '病情平稳停嘱' },
              ],
            },
            {
              groupKind: 'inpatient-discharge',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '好转出院' },
              ],
            },
          ],
        },
      }),
    })
    expect(inpatientEditRes.status).toBe(200)
    const inpatientChangeset = editClinicalChangesetResponseSchema.parse(await inpatientEditRes.json()).data.changeset
    expect(inpatientChangeset.subjectKind).toBe('inpatient')
    expect(inpatientChangeset.groups).toHaveLength(3)
    expect(inpatientChangeset.groups.filter(g => g.groupKind === 'inpatient-order')).toHaveLength(2)
    expect(inpatientChangeset.groups.find(g => g.groupKind === 'inpatient-discharge')?.payload).toEqual({
      reason: '好转出院',
    })

    // 住院耗材预计与 PCI 选型 2 个非范围草稿操作不受 CHANGESET_OWNS_DRAFT 拦截
    const materialEstimateRes = await runtime.app.request(
      `/api/his/v1/inpatient/admissions/${admission.id}/material-estimates/save`,
      {
        method: 'POST',
        headers: commandHeaders(inpatientDoctorCookie),
        body: JSON.stringify({
          input: {
            encounterVersion: admission.versionId,
            estimateId: 'est-nonexistent',
            expectedVersion: 1,
            items: [],
          },
        }),
      },
    )
    const materialPayload = await materialEstimateRes.json() as { error?: { code?: string } }
    expect(materialPayload.error?.code).not.toBe('CHANGESET_OWNS_DRAFT')
    const pciDraftRes = await runtime.app.request(
      `/api/his/v1/inpatient/admissions/${admission.id}/pci-selection/save`,
      {
        method: 'POST',
        headers: commandHeaders(inpatientDoctorCookie),
        body: JSON.stringify({
          input: {
            encounterVersion: admission.versionId,
            expectedDraftVersion: 0,
            measurements: [],
          },
        }),
      },
    )
    const pciPayload = await pciDraftRes.json() as { error?: { code?: string } }
    expect(pciPayload.error?.code).not.toBe('CHANGESET_OWNS_DRAFT')
  })

  it('enforces read auditRead, B5 unit tampering guard, terminal-run propose replay, field/row stale confirmation symmetry, patientId diagnostics stale hook, error details, and Cache-Control: no-store', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', TEST_PASSWORD)
    const inpatientDoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)
    const claimed = await createAndClaimOutpatientCase(runtime)
    const doctorCookie = claimed.doctorCookie
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const doctorRoleId = doctorSession.actor.practitionerRoleId!
    const agentGrant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      doctorRoleId,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    // 1. clinical-changeset.read 成功与失败路径均记录 auditRead 且返回 Cache-Control: no-store
    const okReadRes = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${claimed.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(okReadRes.status).toBe(200)
    expect(okReadRes.headers.get('cache-control')).toBe('no-store')

    const deniedReadRes = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${claimed.caseId}`,
      { headers: { cookie: inpatientDoctorCookie } },
    )
    expect(deniedReadRes.status).toBe(403)
    expect(deniedReadRes.headers.get('cache-control')).toBe('no-store')

    const readAudits = new AuditQuery(runtime.database)
      .list({ workspaceId: 'workspace-demo', epoch: 'epoch-1' })
      .filter(entry => entry.operation === 'clinical-changeset.read')
    expect(readAudits.some(entry => entry.outcome === 'success')).toBe(true)
    expect(readAudits.some(entry => entry.outcome === 'failed')).toBe(true)

    // 2. B5 单位防篡改：原值 38.6 °C 被篡改为 °F 时拒绝 422 PHYSICAL_EXAM_SOURCE_NOT_ALLOWED
    const unitTamperRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 0,
          turnId: 'turn-b5-unit',
          proposals: [{
            groupKind: 'clinical-note',
            entries: [{
              fieldPath: 'clinicalNote.physicalExamMeasurements[vital-temp]',
              operation: 'list-add',
              rowId: 'vital-temp',
              value: {
                rowId: 'vital-temp',
                code: 'temperature',
                value: 38.6,
                unit: '°F',
                sourceReference: `Observation/${claimed.triageObservationId}`,
              },
            }],
          }],
        },
      }),
    })
    expect(unitTamperRes.status).toBe(422)
    expect(unitTamperRes.headers.get('cache-control')).toBe('no-store')
    expect(apiErrorSchema.parse(await unitTamperRes.json()).error.code).toBe('PHYSICAL_EXAM_SOURCE_NOT_ALLOWED')

    // 3. 合法提出草稿（含标量字段与列表行），随后模拟引用资料更新使其过期，验证 field/row 单条过期确认对称性与 details 透传
    const proposeIdemKey = randomUUID()
    const proposeBody = {
      input: {
        subjectKind: 'outpatient' as const,
        subjectId: claimed.caseId,
        expectedRev: 0,
        turnId: 'turn-stale-symmetry',
        proposals: [
          {
            groupKind: 'clinical-note' as const,
            entries: [{
              fieldPath: 'clinicalNote.assessment',
              operation: 'set' as const,
              value: '疑似病毒性上呼吸道感染',
              sourceReferences: [{
                reference: `Observation/${claimed.triageObservationId}`,
                versionId: claimed.triageObservationVersion,
              }],
            }],
          },
          {
            groupKind: 'diagnosis-set' as const,
            entries: [{
              fieldPath: 'diagnosis.items[dx-stale-row]',
              operation: 'list-add' as const,
              rowId: 'dx-stale-row',
              value: {
                rowId: 'dx-stale-row',
                catalogItemId: 'diagnosis-fever',
                role: 'primary',
              },
              sourceReferences: [{
                reference: `Observation/${claimed.triageObservationId}`,
                versionId: claimed.triageObservationVersion,
              }],
            }],
          },
        ],
      },
    }
    const validProposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': proposeIdemKey,
      },
      body: JSON.stringify(proposeBody),
    })
    expect(validProposeRes.status).toBe(200)
    expect(validProposeRes.headers.get('cache-control')).toBe('no-store')
    const validPropose = proposeClinicalChangesetResponseSchema.parse(await validProposeRes.json())

    // 升版 Observation 使两条草稿均进入 stale
    const currentObs = runtime.fhir.read(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      'Observation',
      claimed.triageObservationId,
    )
    runtime.fhir.update(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      { ...currentObs, note: [{ text: '复测更新' }] },
      currentObs.meta!.versionId,
    )

    const [noteId, rowId] = validPropose.data.appliedDraftIds
    const editStale = (operations: unknown[], groupKind = 'clinical-note') =>
      runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({ input: {
          subjectKind: 'outpatient', subjectId: claimed.caseId, expectedRev: validPropose.data.changeset.rev,
          edits: [{ groupKind, operations }],
        } }),
      })
    const noteEdit = { kind: 'set', fieldPath: 'clinicalNote.assessment', value: '医生修改', adoptedFromDraftId: noteId }
    const wrongField = await editStale([{ ...noteEdit, fieldPath: 'clinicalNote.presentIllness', confirmStale: true }])
    expect(wrongField.status).toBe(409)
    expect(await wrongField.json()).toMatchObject({ error: { code: 'CHANGESET_REV_CONFLICT' } })
    const rejected = await editStale([noteEdit])
    expect(rejected.status).toBe(409)
    expect(await rejected.json()).toMatchObject({ error: {
      code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED',
      details: { draftId: noteId, staleReason: `referenced-resource-updated:Observation/${claimed.triageObservationId}` },
    } })

    const rowEdit = {
      kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-stale-row', adoptedFromDraftId: rowId,
      value: { rowId: 'dx-stale-row', catalogItemId: 'diagnosis-fever', role: 'primary' },
    }
    const wrongRow = await editStale([{ ...rowEdit, rowId: 'dx-other', value: { ...rowEdit.value, rowId: 'dx-other' }, confirmStale: true }], 'diagnosis-set')
    expect(wrongRow.status).toBe(409)
    expect(await wrongRow.json()).toMatchObject({ error: { code: 'CHANGESET_REV_CONFLICT' } })
    const rejectedRow = await editStale([rowEdit], 'diagnosis-set')
    expect(rejectedRow.status).toBe(409)
    expect(await rejectedRow.json()).toMatchObject({ error: {
      code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', details: { draftId: rowId },
    } })

    // scope: 'field' 未传 confirmStale: true -> 409 CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED 且透传 details
    const staleFieldRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: validPropose.data.changeset.rev,
          scope: 'field',
          fieldPath: 'clinicalNote.assessment',
        },
      }),
    })
    expect(staleFieldRes.status).toBe(409)
    expect(staleFieldRes.headers.get('cache-control')).toBe('no-store')
    const staleFieldErr = await staleFieldRes.json() as { error: { code: string; details?: { draftId?: string } } }
    expect(staleFieldErr.error.code).toBe('CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED')
    expect(staleFieldErr.error.details?.draftId).toBeTruthy()

    // scope: 'row' 未传 confirmStale: true -> 409 CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED
    const staleRowRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: validPropose.data.changeset.rev,
          scope: 'row',
          rowId: 'dx-stale-row',
        },
      }),
    })
    expect(staleRowRes.status).toBe(409)
    expect(apiErrorSchema.parse(await staleRowRes.json()).error.code).toBe('CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED')

    // 传入 confirmStale: true 后 scope: 'field' 成功采纳
    const confirmFieldRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: validPropose.data.changeset.rev,
          scope: 'field',
          fieldPath: 'clinicalNote.assessment',
          confirmStale: true,
        },
      }),
    })
    expect(confirmFieldRes.status).toBe(200)
    expect(confirmFieldRes.headers.get('cache-control')).toBe('no-store')
    const confirmedField = adoptClinicalChangesetResponseSchema.parse(await confirmFieldRes.json()).data
    expect(confirmedField.adoptedEntries).toHaveLength(1)

    // 校验 edit 与 dismiss 同样携带 Cache-Control: no-store
    const editHeaderRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: confirmedField.changeset.rev,
          edits: [{
            groupKind: 'clinical-note',
            action: 'patch',
            operations: [{ kind: 'set', fieldPath: 'clinicalNote.followUp', value: '3天复诊' }],
          }],
        },
      }),
    })
    expect(editHeaderRes.status).toBe(200)
    expect(editHeaderRes.headers.get('cache-control')).toBe('no-store')
    const afterEditRev = editClinicalChangesetResponseSchema.parse(await editHeaderRes.json()).data.changeset.rev

    const dismissHeaderRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/dismiss', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: afterEditRev,
          mode: 'turn',
          turnId: 'turn-nonexistent',
        },
      }),
    })
    expect(dismissHeaderRes.status).toBe(200)
    expect(dismissHeaderRes.headers.get('cache-control')).toBe('no-store')
    dismissClinicalChangesetResponseSchema.parse(await dismissHeaderRes.json())

    const rowKey = randomUUID()
    const saveRow = () => runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: { ...commandHeaders(doctorCookie), 'idempotency-key': rowKey },
      body: JSON.stringify({ input: {
        subjectKind: 'outpatient', subjectId: claimed.caseId, expectedRev: afterEditRev,
        edits: [{ groupKind: 'diagnosis-set', operations: [{ ...rowEdit, confirmStale: true }] }],
      } }),
    })
    const [savedRow, replay] = await Promise.all([saveRow(), saveRow()])
    expect(savedRow.status).toBe(200)
    expect(replay.status).toBe(200)
    const receipt = editClinicalChangesetResponseSchema.parse(await savedRow.json())
    expect(receipt.data.adoptedEntries).toMatchObject([{ draftId: rowId, mode: 'direct-edit', staleConfirmed: true }])
    expect(editClinicalChangesetResponseSchema.parse(await replay.json()).data).toEqual(receipt.data)

    // 4. 院内报告发布按 patientId 跨主体标过期：为同一患者创建住院记录并挂入未决智能体草稿，随后由门诊 caseId 触发院内报告发布钩子
    const patientFhir = fhirResourceSchema.parse(
      await (await runtime.app.request(`/fhir/R5/Patient/${claimed.patientId}`, {
        headers: { cookie: registrarCookie },
      })).json(),
    )
    const samePatientAdmitRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        input: {
          expectedEpoch: 'epoch-1',
          patientId: patientFhir.id,
          patientVersion: patientFhir.meta!.versionId,
          admissionRoute: 'direct',
          wardId: 'ward-general',
          depositFen: 100000,
        },
      }),
    })
    expect(samePatientAdmitRes.status).toBe(200)
    const samePatientAdmission = inpatientCommandResponseSchema.parse(await samePatientAdmitRes.json()).data.admission
    const ipDoctorSession = await fetchSessionContext(runtime, inpatientDoctorCookie)
    const ipAgentGrant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      ipDoctorSession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )
    const ipProposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ipAgentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: samePatientAdmission.id,
          expectedRev: 0,
          turnId: 'turn-ip-stale-by-patient',
          proposals: [{
            groupKind: 'inpatient-discharge',
            entries: [{
              fieldPath: 'inpatientDischarge.reason',
              operation: 'set',
              value: '症状缓解拟出院',
            }],
          }],
        },
      }),
    })
    expect(ipProposeRes.status).toBe(200)

    const doctorActorContext = await runtime.identity.resolveActorContext(
      new Headers({ cookie: doctorCookie }),
      'clinical-changeset.read',
    )
    runtime.commands.runInTransaction(() => {
      runtime.commands.inTransactionHooks.publish(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
        caseId: claimed.caseId,
        context: doctorActorContext,
        kind: 'laboratory',
        reportReference: 'DiagnosticReport/dr-patient-wide-1',
      }, {
        transaction: {
          enqueue: () => undefined,
          fhir: runtime.fhir,
          onCommit: () => undefined,
          publishHook: () => undefined,
        },
      })
    })

    const ipAfterHookRes = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=inpatient&subjectId=${samePatientAdmission.id}`,
      { headers: { cookie: inpatientDoctorCookie } },
    )
    expect(ipAfterHookRes.status).toBe(200)
    const ipAfterHook = readClinicalChangesetResponseSchema.parse(await ipAfterHookRes.json()).changeset!
    const ipDraft = ipAfterHook.groups.find(g => g.groupKind === 'inpatient-discharge')!.agentDrafts[0]!
    expect(ipDraft.stale).toBe(true)
    expect(ipDraft.staleReason).toBe('diagnostics-report-published:DiagnosticReport/dr-patient-wide-1')

    const port = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    const context = await runtime.identity.resolveActorContext(new Headers(commandHeaders(inpatientDoctorCookie)), 'clinical-changeset.edit')
    const discharge = { kind: 'set' as const, fieldPath: ipDraft.fieldPath, value: '医生独立书写' }
    const editDischarge = (expectedRev: number, adoption: { adoptedFromDraftId?: string; confirmStale?: boolean }) => port.edit({
      context, idempotencyKey: randomUUID(),
      body: { subjectKind: 'inpatient', subjectId: samePatientAdmission.id, expectedRev,
        edits: [{ groupKind: 'inpatient-discharge', action: 'patch', operations: [{ ...discharge, ...adoption }] }] },
    }).data
    expect(() => editDischarge(ipAfterHook.rev, { adoptedFromDraftId: ipDraft.draftId })).toThrow(
      expect.objectContaining({ code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED' }),
    )
    const handwritten = editDischarge(ipAfterHook.rev, {})
    expect(handwritten.adoptedEntries).toEqual([])
    expect(handwritten.changeset.groups[0]).toMatchObject({ payload: { reason: discharge.value }, agentDrafts: [ipDraft] })
    const confirmed = editDischarge(handwritten.changeset.rev, { adoptedFromDraftId: ipDraft.draftId, confirmStale: true })
    expect(confirmed.adoptedEntries).toMatchObject([{ draftId: ipDraft.draftId, staleConfirmed: true, adoptedByActorId: context.actorId }])

    // 5. 变更修订号已推进且引用 Observation 已更新后，HTTP 幂等重放仍原样返回既有回执；
    // 随后将 Scenario Run 置为终态（completed），通过端口调用 propose 同样在 assertActive 之前原样重放
    const httpReplayedProposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': proposeIdemKey,
      },
      body: JSON.stringify(proposeBody),
    })
    expect(httpReplayedProposeRes.status).toBe(200)
    const httpReplayedPropose = proposeClinicalChangesetResponseSchema.parse(await httpReplayedProposeRes.json())
    expect(httpReplayedPropose.requestId).toBe(validPropose.requestId)
    expect(httpReplayedPropose.auditId).toBe(validPropose.auditId)
    expect(httpReplayedPropose.data.appliedDraftIds).toEqual(validPropose.data.appliedDraftIds)

    const agentActorContext = await runtime.identity.resolveActorContext(
      new Headers({ authorization: `Bearer ${agentGrant.token}` }),
      'clinical-changeset.propose',
    )
    runtime.database.driver.prepare(
      "UPDATE scenario_run SET status = 'completed' WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'",
    ).run()
    const clinicalProposalPort = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    const terminalReplayedPropose = clinicalProposalPort.propose({
      context: agentActorContext,
      body: proposeBody.input,
      idempotencyKey: proposeIdemKey,
    })
    expect(terminalReplayedPropose.requestId).toBe(validPropose.requestId)
    expect(terminalReplayedPropose.auditId).toBe(validPropose.auditId)
    expect(terminalReplayedPropose.data.appliedDraftIds).toEqual(validPropose.data.appliedDraftIds)
  })

  it('首次采纳前自动导入旧路径草稿且 list-add 按 value.rowId 归一化避免误去重', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const { doctorCookie, started: claimed } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const doctorRoleId = doctorSession.actor.practitionerRoleId!
    const agentGrant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      doctorRoleId,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )
    const expectedVersions = { [`Encounter/${claimed.encounterId}`]: claimed.encounterVersion }

    // 先在旧路径写入病历草稿
    expect((await runtime.app.request(`/api/his/v1/encounters/${claimed.encounterId}/clinical-document/draft`, {
      method: 'PUT',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions,
        input: {
          document: structuredClinicalDocument,
          expectedDraftVersion: 0,
        },
      }),
    })).status).toBe(200)

    // 智能体提出：1) 病历评估建议；2) 两条省略顶层 rowId、仅携带 value.rowId 的诊断 list-add 草稿
    const proposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 0,
          turnId: 'turn-r2-regression',
          proposals: [
            {
              groupKind: 'clinical-note',
              entries: [{
                fieldPath: 'clinicalNote.assessment',
                operation: 'set',
                value: '智能体建议评估：急性气管-支气管炎可能',
              }],
            },
            {
              groupKind: 'diagnosis-set',
              entries: [
                {
                  fieldPath: 'diagnosis.items',
                  operation: 'list-add',
                  value: {
                    rowId: 'dx-val-1',
                    catalogItemId: 'diagnosis-acute-upper-respiratory-infection',
                    role: 'primary',
                  },
                },
                {
                  fieldPath: 'diagnosis.items',
                  operation: 'list-add',
                  value: {
                    rowId: 'dx-val-2',
                    catalogItemId: 'diagnosis-fever',
                    role: 'secondary',
                  },
                },
              ],
            },
          ],
        },
      }),
    })
    expect(proposeRes.status).toBe(200)
    const proposed = proposeClinicalChangesetResponseSchema.parse(await proposeRes.json())
    const diagGroup = proposed.data.changeset.groups.find(g => g.groupKind === 'diagnosis-set')!
    expect(diagGroup.agentDrafts.map(d => d.rowId)).toEqual(['dx-val-1', 'dx-val-2'])

    // 医生直接采纳病历组的评估建议：采纳前应自动导入旧路径主诉与现病史，不丢失已有内容
    const noteGroup = proposed.data.changeset.groups.find(g => g.groupKind === 'clinical-note')!
    const adoptRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: proposed.data.changeset.rev,
          scope: 'section', draftIds: noteGroup.agentDrafts.map(draft => draft.draftId),
          groupId: noteGroup.groupId,
        },
      }),
    })
    expect(adoptRes.status).toBe(200)
    const imported = adoptClinicalChangesetResponseSchema.parse(await adoptRes.json()).data
    expect(imported.adoptedEntries).toEqual([])
    const kept = imported.changeset.groups.find(group => group.groupId === noteGroup.groupId)!
    expect(kept.payload).toEqual({})
    expect(kept.agentDrafts).toEqual(noteGroup.agentDrafts)
    const conflict = kept.agentDrafts.find(draft => draft.fieldPath === 'clinicalNote.assessment')!
    const replace = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST', headers: commandHeaders(doctorCookie),
      body: JSON.stringify({ input: {
        subjectKind: 'outpatient', subjectId: claimed.caseId, expectedRev: imported.changeset.rev,
        groupId: noteGroup.groupId, scope: 'entry', draftId: conflict.draftId,
      } }),
    })
    expect(replace.status).toBe(200)
    const adopted = adoptClinicalChangesetResponseSchema.parse(await replace.json())
    const adoptedNote = adopted.data.changeset.groups.find(g => g.groupKind === 'clinical-note')!
    expect(adoptedNote.payload).toMatchObject({
      chiefComplaint: structuredClinicalDocument.chiefComplaint,
      presentIllness: structuredClinicalDocument.historyOfPresentIllness,
      assessment: '智能体建议评估：急性气管-支气管炎可能',
    })
    expect(adoptedNote.lockedFieldPaths).toContain('clinicalNote.chiefComplaint')
    expect(adoptedNote.lockedFieldPaths).toContain('clinicalNote.assessment')

    // 采纳接管后旧路径再写入应返回 409
    const blockedLegacyPut = await runtime.app.request(
      `/api/his/v1/encounters/${claimed.encounterId}/clinical-document/draft`,
      {
        method: 'PUT',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions,
          input: {
            document: structuredClinicalDocument,
            expectedDraftVersion: 1,
          },
        }),
      },
    )
    expect(blockedLegacyPut.status).toBe(409)
  })

  it('丢弃未采纳智能体草稿后在同诊次留档，支持按组恢复、重新激活已弃用组及并发修订与幂等校验', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const { doctorCookie, started: claimed } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const doctorRoleId = doctorSession.actor.practitionerRoleId!
    const agentGrant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      doctorRoleId,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    // 智能体起草一条病历建议，无已采纳内容
    const proposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 0,
          turnId: 'turn-restore-1',
          proposals: [
            {
              groupKind: 'clinical-note',
              entries: [
                {
                  draftId: 'draft-restore-assess',
                  fieldPath: 'clinicalNote.assessment',
                  operation: 'set',
                  value: '建议完善心电图排除心肌缺血',
                  rationale: '主诉劳力性胸闷',
                },
              ],
            },
          ],
        },
      }),
    })
    expect(proposeRes.status).toBe(200)
    const proposed = proposeClinicalChangesetResponseSchema.parse(await proposeRes.json()).data
    const noteGroup = proposed.changeset.groups.find(g => g.groupKind === 'clinical-note')!

    // 丢弃后，该组无医生内容会转为 discarded，但 dismissedAgentDrafts 仍留档
    const dismissRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/dismiss', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: proposed.changeset.rev,
          mode: 'entries',
          groupId: noteGroup.groupId,
          draftIds: ['draft-restore-assess'],
        },
      }),
    })
    expect(dismissRes.status).toBe(200)
    const dismissed = dismissClinicalChangesetResponseSchema.parse(await dismissRes.json()).data
    const discardedGroup = dismissed.changeset.groups.find(g => g.groupId === noteGroup.groupId)!
    expect(discardedGroup.status).toBe('discarded')
    expect(discardedGroup.agentDrafts).toEqual([])
    expect(discardedGroup.dismissedAgentDrafts).toHaveLength(1)
    expect(discardedGroup.dismissedAgentDrafts![0]!.draftId).toBe('draft-restore-assess')

    // 过期 expectedRev 恢复返回 409 CHANGESET_REV_CONFLICT
    const staleRevRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/restore', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: proposed.changeset.rev,
          groupId: noteGroup.groupId,
          draftIds: ['draft-restore-assess'],
        },
      }),
    })
    expect(staleRevRes.status).toBe(409)

    // 携带正确 expectedRev 恢复：原 discarded 组保持终态并清空 dismissedAgentDrafts，同时新建同槽位 draft 组承接恢复草稿；同幂等键重放返回一致结果
    const restoreKey = randomUUID()
    const restoreBody = JSON.stringify({
      input: {
        subjectKind: 'outpatient',
        subjectId: claimed.caseId,
        expectedRev: dismissed.changeset.rev,
        groupId: noteGroup.groupId,
        draftIds: ['draft-restore-assess'],
      },
    })
    const restoreRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/restore', {
      method: 'POST',
      headers: commandHeaders(doctorCookie, restoreKey),
      body: restoreBody,
    })
    const restoreText = await restoreRes.text()
    expect(restoreRes.status, restoreText).toBe(200)
    const restored = restoreClinicalChangesetResponseSchema.parse(JSON.parse(restoreText)).data
    expect(restored.restoredDraftIds).toEqual(['draft-restore-assess'])
    const archivedOriginal = restored.changeset.groups.find(g => g.groupId === noteGroup.groupId)!
    expect(archivedOriginal.status).toBe('discarded')
    expect(archivedOriginal.dismissedAgentDrafts).toBeUndefined()
    const activeNoteGroup = restored.changeset.groups.find(g => g.groupKind === 'clinical-note' && g.status === 'draft')!
    expect(activeNoteGroup).toBeDefined()
    expect(activeNoteGroup.groupId).not.toBe(noteGroup.groupId)
    expect(activeNoteGroup.agentDrafts.map(d => d.draftId)).toEqual(['draft-restore-assess'])

    const replayRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/restore', {
      method: 'POST',
      headers: commandHeaders(doctorCookie, restoreKey),
      body: restoreBody,
    })
    expect(replayRes.status).toBe(200)
    const replayed = restoreClinicalChangesetResponseSchema.parse(await replayRes.json()).data
    expect(replayed.restoredDraftIds).toEqual(['draft-restore-assess'])
  })

  it('恢复已丢弃的处方草稿时实时重算 CDS 预检：期间新增用药过敏后恢复即刻拦截，不沿用旧绿灯', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const { doctorCookie, started: claimed } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const doctorRoleId = doctorSession.actor.practitionerRoleId!
    const agentGrant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      doctorRoleId,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    // 1. 尚无用药过敏时起草奥司他韦处方建议，预检应通过
    const proposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: 0,
          turnId: 'turn-restore-rx-1',
          proposals: [
            {
              groupKind: 'prescription-sheet',
              entries: [
                {
                  draftId: 'draft-restore-rx',
                  fieldPath: 'prescription.items[rx-restore-1]',
                  operation: 'list-add',
                  rowId: 'rx-restore-1',
                  value: {
                    rowId: 'rx-restore-1',
                    catalogItemId: 'medication-oseltamivir',
                    courseDays: 5,
                    doseText: '75 mg',
                    frequencyCode: 'BID',
                    routeCode: 'PO',
                    quantity: 10,
                  },
                },
              ],
            },
          ],
        },
      }),
    })
    expect(proposeRes.status).toBe(200)
    const proposed = proposeClinicalChangesetResponseSchema.parse(await proposeRes.json()).data
    const rxGroup = proposed.changeset.groups.find(g => g.groupKind === 'prescription-sheet')!
    expect(rxGroup.agentDrafts[0]?.precheck.cdsEvaluated).toBe(true)
    expect(rxGroup.agentDrafts[0]?.precheck.status).toBe('passed')

    // 2. 医生忽略该处方建议，组转为 discarded 并在 dismissedAgentDrafts 留档
    const dismissRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/dismiss', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: proposed.changeset.rev,
          mode: 'entries',
          groupId: rxGroup.groupId,
          draftIds: ['draft-restore-rx'],
        },
      }),
    })
    expect(dismissRes.status).toBe(200)
    const dismissed = dismissClinicalChangesetResponseSchema.parse(await dismissRes.json()).data

    // 3. 问诊期间患者补录奥司他韦明确过敏史
    runtime.fhir.create({ epoch: 'epoch-1', workspaceId: 'workspace-demo' }, {
      category: ['medication'],
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical' }] },
      code: {
        coding: [{
          code: 'OSELTAMIVIR',
          display: '磷酸奥司他韦胶囊',
          system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/synthetic-medication',
        }],
        text: '奥司他韦过敏',
      },
      criticality: 'high',
      id: `allergy-${randomUUID()}`,
      patient: { reference: `Patient/${claimed.patientId}` },
      resourceType: 'AllergyIntolerance',
      verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification' }] },
    })

    // 4. 从已忽略列表恢复该处方草稿：应立刻重跑 CDS 预检并呈现 blocked（hard-block）
    const restoreRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/restore', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: claimed.caseId,
          expectedRev: dismissed.changeset.rev,
          groupId: rxGroup.groupId,
          draftIds: ['draft-restore-rx'],
        },
      }),
    })
    const restoreText = await restoreRes.text()
    expect(restoreRes.status, restoreText).toBe(200)
    const restored = restoreClinicalChangesetResponseSchema.parse(JSON.parse(restoreText)).data
    const activeRxGroup = restored.changeset.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    const restoredDraft = activeRxGroup.agentDrafts.find(d => d.draftId === 'draft-restore-rx')!
    expect(restoredDraft.precheck.cdsEvaluated).toBe(true)
    expect(restoredDraft.precheck.status).toBe('blocked')
    expect(restoredDraft.precheck.issues.some(issue => issue.severity === 'hard-block' && issue.source === 'cds')).toBe(true)
  })
})
