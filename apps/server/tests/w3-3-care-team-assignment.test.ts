import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isHardBlacklistedHisOperation } from '@clinmesh/contracts/agent-capabilities'
import {
  listCareTeamAssignmentsResponseSchema,
  transferCareTeamResponseSchema,
} from '@clinmesh/contracts/care-team'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  apiErrorSchema,
  createPatientResponseSchema,
  directIntakeResponseSchema,
  doctorCaseDetailSchema,
  encounterCompletionResponseSchema,
  sessionContextSchema,
  startVisitResponseSchema,
} from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import {
  inpatientDischargeResponseSchema,
  inpatientSettlementPreviewSchema,
  inpatientSettlementResponseSchema,
} from '@clinmesh/contracts/inpatient-discharge'
import { inpatientTransferResponseSchema } from '@clinmesh/contracts/inpatient-transfer'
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
  NON_AUTHORITATIVE_STATE_TABLES,
  openClinMeshDatabase,
  restoreDatabase,
  type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { AuditQuery, TABLE_OWNERSHIP_MANIFEST } from '../src/kernel/index.ts'
import {
  CARE_TEAM_SERVICE_PORT,
  IdentityError,
} from '../src/modules/identity/index.ts'
import { createFollowupNurseAccountFixture } from './fixtures/followup-nurse.ts'
import { addSecondaryInpatientWard } from './fixtures/inpatient-secondary-ward.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider,
  commandHeaders,
  createOutpatientWorkflowHarness,
  createTriagedCase,
  selectAdditionalDoctorRole,
  signIn,
  startSyntheticPatientConsultation,
  type TestRuntime,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const TARGET_MIGRATION = '0148_care-team-assignment.sql'
const ORIGIN = 'http://localhost'
const UTC_Z_ISO_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const tableSqlRowSchema = z.object({ sql: z.string() })
const indexNameRowSchema = z.object({ name: z.string() })
const countRowSchema = z.object({ total: z.number().int() })
const responsibilityRowSchema = z.object({
  practitioner_role_id: z.string(),
  assigned_at: z.string(),
})
const careTeamDbRowSchema = z.object({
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

function add72HoursUtc(isoTimestamp: string): string {
  return new Date(Date.parse(isoTimestamp) + 72 * 60 * 60 * 1000).toISOString()
}

function seedLegacyDataFor0147(
  database: ClinMeshDatabase,
  options: { readonly includeBackfilledCareTeamRows: boolean },
): void {
  const ws = 'ws-0147'
  const epoch = 'epoch-1'
  const createdTs = '2026-12-01T08:00:00.000Z'
  const createdMs = Date.parse(createdTs)

  database.driver.prepare(
    "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000147' WHERE singleton = 1",
  ).run()

  database.driver.prepare(`
    INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
    VALUES (?, '0147 照护团队回填验证', ?, 1, ?)
  `).run(ws, epoch, createdTs)

  database.driver.prepare(`
    INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
    VALUES (?, ?, 'active', 'scenario-0147', ?, ?)
  `).run(ws, epoch, createdTs, createdTs)

  database.driver.prepare(`
    INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
    VALUES (?, ?, 'run-0147', 'scenario-0147', 'active', ?)
  `).run(ws, epoch, createdTs)

  database.driver.prepare(`
    INSERT INTO scenario_epoch_state (
      workspace_id, epoch, scenario_run_id, scenario_id,
      deterministic_seed, virtual_time, clock_revision, initial_state_hash
    ) VALUES (?, ?, 'run-0147', 'scenario-0147', 47, ?, 1, ?)
  `).run(ws, epoch, createdTs, '0'.repeat(64))

  database.driver.prepare(`
    INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at)
    VALUES
      ('user-doc-0147', '林主诊', 'doc-0147@test.local', 1, NULL, ?, ?),
      ('user-nurse-0147', '周病区护士', 'nurse-0147@test.local', 1, NULL, ?, ?)
  `).run(createdMs, createdMs, createdMs, createdMs)

  database.driver.prepare(`
    INSERT INTO workspace_membership (membership_id, workspace_id, user_id, actor_id, status, created_at)
    VALUES
      ('mem-doc-0147', ?, 'user-doc-0147', 'actor-doc-0147', 'active', ?),
      ('mem-nurse-0147', ?, 'user-nurse-0147', 'actor-nurse-0147', 'active', ?)
  `).run(ws, createdTs, ws, createdTs)

  database.driver.prepare(`
    INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
    VALUES
      (?, 'actor-system-background', 'system', 'active', ?),
      (?, 'actor-clinician-assistant', 'agent', 'active', ?)
    ON CONFLICT (workspace_id, actor_id) DO NOTHING
  `).run(ws, createdTs, ws, createdTs)

  database.driver.prepare(`
    INSERT INTO practitioner_role_binding (
      workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active
    ) VALUES
      (?, 'pr-doc-0147', 'prac-doc-0147', 'outpatient-doctor', 'dept-general', 'loc-op-1', 1),
      (?, 'pr-nurse-0147', 'prac-nurse-0147', 'ward-nurse', 'org-ward-surgery', 'ward-surgery', 1)
  `).run(ws, ws)

  database.driver.prepare(`
    INSERT INTO membership_practitioner_role (membership_id, workspace_id, practitioner_role_id)
    VALUES
      ('mem-doc-0147', ?, 'pr-doc-0147'),
      ('mem-nurse-0147', ?, 'pr-nurse-0147')
  `).run(ws, ws)

  // 4 条门诊病例覆盖：窗口未认领、直入未认领、首诊已认领、已完诊
  database.driver.prepare(`
    INSERT INTO outpatient_catalog (
      workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen, version, active, config_json
    ) VALUES
      (?, ?, 'dept-general', 'department', 'GEN', '全科门诊', 'General Medicine', 0, 1, 1, '{}'),
      (?, ?, 'vt-general', 'visit-type', 'GENERAL', '普通号', 'General Visit', 0, 1, 1, '{}')
  `).run(ws, epoch, ws, epoch)

  database.driver.prepare(`
    INSERT INTO outpatient_case (
      workspace_id, epoch, case_id, scenario_run_id, patient_id, registration_id,
      encounter_id, account_id, department_id, location_id, initial_task_id,
      status, version, arrived_at, updated_at
    ) VALUES
      (?, ?, 'case-unclaimed-0147', 'run-0147', 'pat-1', 'reg-unclaimed-0147', 'enc-1', 'acct-1', 'dept-general', 'loc-op-1', 'task-1', 'awaiting-triage', 1, '2026-12-01T09:00:00.000Z', '2026-12-01T09:00:00.000Z'),
      (?, ?, 'case-direct-0147', 'run-0147', 'pat-2', 'reg-direct-0147', 'enc-2', 'acct-2', 'dept-general', 'loc-op-1', 'task-2', 'awaiting-doctor', 1, '2026-12-01T09:10:00.000Z', '2026-12-01T09:10:00.000Z'),
      (?, ?, 'case-claimed-0147', 'run-0147', 'pat-3', 'reg-claimed-0147', 'enc-3', 'acct-3', 'dept-general', 'loc-op-1', 'task-3', 'first-visit', 2, '2026-12-01T09:20:00.000Z', '2026-12-01T09:25:00.000Z'),
      (?, ?, 'case-completed-0147', 'run-0147', 'pat-4', 'reg-completed-0147', 'enc-4', 'acct-4', 'dept-general', 'loc-op-1', 'task-4', 'completed', 3, '2026-12-01T09:30:00.000Z', '2026-12-01T10:15:00.000Z')
  `).run(ws, epoch, ws, epoch, ws, epoch, ws, epoch)

  const regRows = [
    ['reg-unclaimed-0147', 'case-unclaimed-0147', 'pat-1', 'enc-1', 'CM-OP-20261201-000001', 'registrar', '2026-12-01T09:00:00.000Z'],
    ['reg-direct-0147', 'case-direct-0147', 'pat-2', 'enc-2', 'CM-OP-20261201-000002', 'direct-intake', '2026-12-01T09:10:00.000Z'],
    ['reg-claimed-0147', 'case-claimed-0147', 'pat-3', 'enc-3', 'CM-OP-20261201-000003', 'registrar', '2026-12-01T09:20:00.000Z'],
    ['reg-completed-0147', 'case-completed-0147', 'pat-4', 'enc-4', 'CM-OP-20261201-000004', 'registrar', '2026-12-01T09:30:00.000Z'],
  ] as const

  for (const [regId, caseId, patId, encId, regNo, intakeSource, createdAt] of regRows) {
    database.driver.prepare(`
      INSERT INTO registration (
        workspace_id, epoch, registration_id, case_id, registration_number, patient_id, encounter_id,
        visit_type_id, visit_date, status, created_at, intake_source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'vt-general', '2026-12-01', 'registered', ?, ?)
    `).run(ws, epoch, regId, caseId, regNo, patId, encId, createdAt, intakeSource)
  }

  database.driver.prepare(`
    INSERT INTO outpatient_case_responsibility (
      workspace_id, epoch, case_id, practitioner_role_id, assigned_at
    ) VALUES
      (?, ?, 'case-claimed-0147', 'pr-doc-0147', '2026-12-01T09:25:00.000Z'),
      (?, ?, 'case-completed-0147', 'pr-doc-0147', '2026-12-01T09:35:00.000Z')
  `).run(ws, epoch, ws, epoch)

  // 已完诊 FHIR Encounter 携带 actualPeriod.end
  database.driver.prepare(`
    INSERT INTO fhir_resource (
      workspace_id, epoch, resource_type, resource_id, version_id, last_updated, owner_kind, deleted, content_json, content_hash
    ) VALUES (
      ?, ?, 'Encounter', 'enc-4', 3, '2026-12-01T10:10:00.000Z', 'domain', 0,
      '{"resourceType":"Encounter","id":"enc-4","status":"completed","actualPeriod":{"start":"2026-12-01T09:30:00.000Z","end":"2026-12-01T10:10:00.000Z"}}',
      ?
    )
  `).run(ws, epoch, 'c'.repeat(64))

  // 住院病区与 3 条住院记录覆盖：在院未转科、已转科（+08:00 时间戳）、已离院清床
  database.driver.prepare(`
    INSERT INTO inpatient_ward (workspace_id, epoch, ward_id, organization_id, name)
    VALUES
      (?, ?, 'ward-general', 'org-ward-general', '综合内科病区'),
      (?, ?, 'ward-surgery', 'org-ward-surgery', '普通外科病区')
  `).run(ws, epoch, ws, epoch)

  database.driver.prepare(`
    INSERT INTO inpatient_bed (workspace_id, epoch, bed_id, ward_id, room_id, name, daily_price_fen)
    VALUES (?, ?, 'bed-surgery-1', 'ward-surgery', 'room-surgery-101', '1床', 5000)
  `).run(ws, epoch)

  database.driver.prepare(`
    INSERT INTO inpatient_admission (
      workspace_id, epoch, admission_id, patient_id, inpatient_number,
      admission_route, referral_id, source_case_id, ward_id, organization_id,
      status, financial_status, record_status, registered_at, admitted_at
    ) VALUES
      (?, ?, 'adm-active-0147', 'pat-5', 'CM-IP-20261201-000001',
       'direct', NULL, NULL, 'ward-general', 'org-ward-general',
       'admitted', 'open', 'open', '2026-12-01T11:00:00.000Z', '2026-12-01T11:05:00.000Z'),
      (?, ?, 'adm-transferred-0147', 'pat-6', 'CM-IP-20261201-000002',
       'direct', NULL, NULL, 'ward-surgery', 'org-ward-surgery',
       'admitted', 'open', 'open', '2026-12-01T12:00:00.000Z', '2026-12-01T12:10:00.000Z'),
      (?, ?, 'adm-cleared-0147', 'pat-7', 'CM-IP-20261201-000003',
       'direct', NULL, NULL, 'ward-general', 'org-ward-general',
       'cleared', 'settled', 'open', '2026-12-01T13:00:00.000Z', '2026-12-01T13:10:00.000Z')
  `).run(ws, epoch, ws, epoch, ws, epoch)

  database.driver.prepare(`
    INSERT INTO inpatient_transfer (
      workspace_id, epoch, transfer_id, admission_id, source_ward_id, source_organization_id,
      target_ward_id, target_organization_id, reason, status, version,
      requested_at, requested_by, handed_over_at, handed_over_by,
      received_at, received_by, bed_id
    ) VALUES (
      ?, ?, 'tr-0147', 'adm-transferred-0147', 'ward-general', 'org-ward-general',
      'ward-surgery', 'org-ward-surgery', '专科评估转入外科', 'completed', 3,
      '2026-12-02T13:00:00+08:00', 'actor-doc-0147',
      '2026-12-02T14:00:00+08:00', 'actor-nurse-0147',
      '2026-12-02T14:30:00+08:00', 'actor-nurse-0147', 'bed-surgery-1'
    )
  `).run(ws, epoch)

  if (options.includeBackfilledCareTeamRows) {
    const insertCareTeam = database.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id,
        status, readonly_until, source_kind, source_reference,
        transferred_from_practitioner_role_id, assigned_by_actor_id, assigned_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insertCareTeam.run(
      ws, epoch, 'cta-backfill-op-pool-case-unclaimed-0147', 'pat-1', 'outpatient', 'case-unclaimed-0147',
      'unit-pool', 'dept-general', null, null,
      'active', null, 'registration', 'Registration/reg-unclaimed-0147',
      null, 'actor-system-background', '2026-12-01T09:00:00.000Z', null,
    )
    insertCareTeam.run(
      ws, epoch, 'cta-backfill-op-pool-case-direct-0147', 'pat-2', 'outpatient', 'case-direct-0147',
      'unit-pool', 'dept-general', null, null,
      'active', null, 'direct-intake', 'Registration/reg-direct-0147',
      null, 'actor-system-background', '2026-12-01T09:10:00.000Z', null,
    )
    insertCareTeam.run(
      ws, epoch, 'cta-backfill-op-pool-case-claimed-0147', 'pat-3', 'outpatient', 'case-claimed-0147',
      'unit-pool', 'dept-general', null, null,
      'ended', null, 'registration', 'Registration/reg-claimed-0147',
      null, 'actor-system-background', '2026-12-01T09:20:00.000Z', '2026-12-01T09:25:00.000Z',
    )
    insertCareTeam.run(
      ws, epoch, 'cta-backfill-op-pool-case-completed-0147', 'pat-4', 'outpatient', 'case-completed-0147',
      'unit-pool', 'dept-general', null, null,
      'ended', null, 'registration', 'Registration/reg-completed-0147',
      null, 'actor-system-background', '2026-12-01T09:30:00.000Z', '2026-12-01T09:35:00.000Z',
    )
    insertCareTeam.run(
      ws, epoch, 'cta-backfill-op-attending-case-claimed-0147', 'pat-3', 'outpatient', 'case-claimed-0147',
      'outpatient-attending', 'dept-general', null, 'pr-doc-0147',
      'active', null, 'outpatient-claim', 'Encounter/enc-3',
      null, 'actor-doc-0147', '2026-12-01T09:25:00.000Z', null,
    )
    insertCareTeam.run(
      ws, epoch, 'cta-backfill-op-attending-case-completed-0147', 'pat-4', 'outpatient', 'case-completed-0147',
      'outpatient-attending', 'dept-general', null, 'pr-doc-0147',
      'completed', null, 'outpatient-claim', 'Encounter/enc-4',
      null, 'actor-doc-0147', '2026-12-01T09:35:00.000Z', '2026-12-01T10:10:00.000Z',
    )
    insertCareTeam.run(
      ws, epoch, 'cta-backfill-ip-pool-adm-active-0147', 'pat-5', 'inpatient', 'adm-active-0147',
      'unit-pool', 'org-ward-general', 'ward-general', null,
      'active', null, 'inpatient-admission', 'Encounter/adm-active-0147',
      null, 'actor-system-background', '2026-12-01T11:00:00.000Z', null,
    )
    insertCareTeam.run(
      ws, epoch, 'cta-backfill-ip-pool-adm-transferred-0147', 'pat-6', 'inpatient', 'adm-transferred-0147',
      'unit-pool', 'org-ward-surgery', 'ward-surgery', null,
      'active', null, 'inpatient-transfer', 'Task/tr-0147',
      null, 'actor-nurse-0147', '2026-12-02T14:30:00+08:00', null,
    )
    insertCareTeam.run(
      ws, epoch, 'cta-backfill-ip-pool-adm-cleared-0147', 'pat-7', 'inpatient', 'adm-cleared-0147',
      'unit-pool', 'org-ward-general', 'ward-general', null,
      'active', null, 'inpatient-admission', 'Encounter/adm-cleared-0147',
      null, 'actor-system-background', '2026-12-01T13:00:00.000Z', null,
    )
    insertCareTeam.run(
      ws, epoch, 'cta-backfill-ip-transfer-prev-tr-0147', 'pat-6', 'inpatient', 'adm-transferred-0147',
      'unit-pool', 'org-ward-general', 'ward-general', null,
      'handed-off-readonly', add72HoursUtc('2026-12-02T14:30:00+08:00'), 'inpatient-admission', 'Task/tr-0147',
      null, 'actor-nurse-0147', '2026-12-01T12:00:00.000Z', '2026-12-02T14:30:00+08:00',
    )
  }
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
  const practitionerRoleId = created.roles[0]!.practitionerRoleId
  return {
    actorId: created.actorId,
    cookie,
    practitionerRoleId,
    userId: created.userId,
  }
}

describe('W3-3 care_team_assignment 迁移、约束与三路径确定性哈希', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('校验精确 DDL、6 个索引、表归属权威性、CHECK/唯一索引与 W4 预留枚举，并验证升级回填与三路径 canonicalStateHash 一致', async () => {
    expect(TABLE_OWNERSHIP_MANIFEST.care_team_assignment).toEqual({ owner: 'identity' })
    expect(NON_AUTHORITATIVE_STATE_TABLES.has('care_team_assignment')).toBe(false)

    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-3-care-team-mig-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const preDir = join(dir, 'pre-0147')
    await mkdir(preDir)
    const preFiles = (await readdir(DRIZZLE_DIR))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < TARGET_MIGRATION)
      .toSorted()
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(preDir, file))))

    // 路径 1：全新建库校验 DDL、索引与全部 CHECK/UNIQUE 约束
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (freshDb.driver.open) freshDb.close() })

    const freshMigration = applyMigrations(freshDb)
    expect(freshMigration.applied).toContain(TARGET_MIGRATION)
    expect(freshMigration.schemaVersion).toBe(expectedSchemaVersion())
    expect(freshDb.diagnostics().integrity).toBe('ok')
    expect(freshDb.diagnostics().foreignKeys).toBe(true)
    expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])

    const tableSql = tableSqlRowSchema.parse(
      freshDb.driver.prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'care_team_assignment'",
      ).get(),
    ).sql
    expect(tableSql).toContain('STRICT')
    expect(tableSql).toContain("GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*Z'")

    const indexNames = z.array(indexNameRowSchema).parse(
      freshDb.driver.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'care_team_assignment' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name",
      ).all(),
    ).map(row => row.name)
    expect(indexNames).toEqual([
      'care_team_member_access_idx',
      'care_team_patient_status_idx',
      'care_team_single_active_attending_idx',
      'care_team_single_active_pool_idx',
      'care_team_subject_idx',
      'care_team_unit_pool_idx',
    ])

    // 单独在约束验证库测试所有 CHECK / UNIQUE 边界及 W4 预留枚举
    const constraintDb = openClinMeshDatabase({ databasePath: join(dir, 'constraints.sqlite'), busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (constraintDb.driver.open) constraintDb.close() })
    applyMigrations(constraintDb)
    seedLegacyDataFor0147(constraintDb, { includeBackfilledCareTeamRows: false })

    const insertRow = constraintDb.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id,
        status, readonly_until, source_kind, source_reference,
        transferred_from_practitioner_role_id, assigned_by_actor_id, assigned_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    // unit-pool 禁止携带 practitioner_role_id；非 unit-pool 必填 practitioner_role_id
    expect(() => insertRow.run(
      'ws-0147', 'epoch-1', 'bad-pool-role', 'pat-1', 'outpatient', 'case-1',
      'unit-pool', 'dept-general', null, 'pr-doc-0147',
      'active', null, 'registration', null, null, 'actor-doc-0147', '2026-12-01T10:00:00.000Z', null,
    )).toThrow(/CHECK constraint failed/)
    expect(() => insertRow.run(
      'ws-0147', 'epoch-1', 'bad-attending-null', 'pat-1', 'outpatient', 'case-1',
      'outpatient-attending', 'dept-general', null, null,
      'active', null, 'outpatient-claim', null, null, 'actor-doc-0147', '2026-12-01T10:00:00.000Z', null,
    )).toThrow(/CHECK constraint failed/)

    // 住院 unit-pool 必须携带 location_id
    expect(() => insertRow.run(
      'ws-0147', 'epoch-1', 'bad-ip-pool-null-loc', 'pat-5', 'inpatient', 'adm-1',
      'unit-pool', 'org-ward-general', null, null,
      'active', null, 'inpatient-admission', null, null, 'actor-nurse-0147', '2026-12-01T10:00:00.000Z', null,
    )).toThrow(/CHECK constraint failed/)

    // readonly_until 必须与 handed-off-readonly 同步且严格为 UTC Z 格式
    expect(() => insertRow.run(
      'ws-0147', 'epoch-1', 'bad-readonly-offset', 'pat-1', 'outpatient', 'case-1',
      'outpatient-attending', 'dept-general', null, 'pr-doc-0147',
      'handed-off-readonly', '2026-12-04T10:00:00+08:00', 'outpatient-claim', null, null,
      'actor-doc-0147', '2026-12-01T10:00:00.000Z', '2026-12-01T10:05:00.000Z',
    )).toThrow(/CHECK constraint failed/)
    expect(() => insertRow.run(
      'ws-0147', 'epoch-1', 'bad-readonly-null', 'pat-1', 'outpatient', 'case-1',
      'outpatient-attending', 'dept-general', null, 'pr-doc-0147',
      'handed-off-readonly', null, 'outpatient-claim', null, null,
      'actor-doc-0147', '2026-12-01T10:00:00.000Z', '2026-12-01T10:05:00.000Z',
    )).toThrow(/CHECK constraint failed/)

    // completed 仅限主诊角色，manual-transfer 必须记录原责任岗位
    expect(() => insertRow.run(
      'ws-0147', 'epoch-1', 'bad-completed-pool', 'pat-1', 'outpatient', 'case-1',
      'unit-pool', 'dept-general', null, null,
      'completed', null, 'registration', null, null,
      'actor-doc-0147', '2026-12-01T10:00:00.000Z', '2026-12-01T11:00:00.000Z',
    )).toThrow(/CHECK constraint failed/)
    expect(() => insertRow.run(
      'ws-0147', 'epoch-1', 'bad-transfer-no-from', 'pat-1', 'outpatient', 'case-1',
      'outpatient-attending', 'dept-general', null, 'pr-doc-0147',
      'active', null, 'manual-transfer', null, null,
      'actor-doc-0147', '2026-12-01T10:00:00.000Z', null,
    )).toThrow(/CHECK constraint failed/)

    // 部分唯一索引：单病例不可同时存在两条 active 主诊，也不可存在两条相同科室 active 单元池
    insertRow.run(
      'ws-0147', 'epoch-1', 'ok-attending-1', 'pat-1', 'outpatient', 'case-unique',
      'outpatient-attending', 'dept-general', null, 'pr-doc-0147',
      'active', null, 'outpatient-claim', null, null, 'actor-doc-0147', '2026-12-01T10:00:00.000Z', null,
    )
    expect(() => insertRow.run(
      'ws-0147', 'epoch-1', 'dup-attending-2', 'pat-1', 'outpatient', 'case-unique',
      'outpatient-attending', 'dept-general', null, 'pr-doc-0147',
      'active', null, 'outpatient-claim', null, null, 'actor-doc-0147', '2026-12-01T10:01:00.000Z', null,
    )).toThrow(/UNIQUE constraint failed/)

    insertRow.run(
      'ws-0147', 'epoch-1', 'ok-pool-1', 'pat-1', 'outpatient', 'case-unique-pool',
      'unit-pool', 'dept-general', null, null,
      'active', null, 'registration', null, null, 'actor-doc-0147', '2026-12-01T10:00:00.000Z', null,
    )
    expect(() => insertRow.run(
      'ws-0147', 'epoch-1', 'dup-pool-2', 'pat-1', 'outpatient', 'case-unique-pool',
      'unit-pool', 'dept-general', null, null,
      'active', null, 'registration', null, null, 'actor-doc-0147', '2026-12-01T10:01:00.000Z', null,
    )).toThrow(/UNIQUE constraint failed/)

    // W4 预留枚举（care-plan / diagnostic-closure / followup-nurse / backup-doctor / consultant / discharge-handoff / escalation-takeover / consult-request）直接通过 DDL 约束
    insertRow.run(
      'ws-0147', 'epoch-1', 'w4-care-plan', 'pat-1', 'care-plan', 'plan-1',
      'followup-nurse', 'dept-general', null, 'pr-nurse-0147',
      'active', null, 'discharge-handoff', 'CarePlan/plan-1', null, 'actor-nurse-0147', '2026-12-01T10:00:00.000Z', null,
    )
    insertRow.run(
      'ws-0147', 'epoch-1', 'w4-closure', 'pat-1', 'diagnostic-closure', 'closure-1',
      'backup-doctor', 'dept-general', null, 'pr-doc-0147',
      'active', null, 'escalation-takeover', 'Task/closure-1', null, 'actor-doc-0147', '2026-12-01T10:00:00.000Z', null,
    )
    insertRow.run(
      'ws-0147', 'epoch-1', 'w4-consult', 'pat-1', 'patient', 'pat-1',
      'consultant', 'dept-general', null, 'pr-doc-0147',
      'active', null, 'consult-request', 'ServiceRequest/consult-1', null, 'actor-doc-0147', '2026-12-01T10:00:00.000Z', null,
    )
    expect(constraintDb.driver.pragma('foreign_key_check')).toEqual([])
    constraintDb.close()

    // 在全新建库上写入与旧库升级后完全一致的数据，记录 freshHash
    seedLegacyDataFor0147(freshDb, { includeBackfilledCareTeamRows: true })
    seedPatientChannelPrincipals(freshDb)
    expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
    const freshHash = canonicalStateHash(freshDb)
    freshDb.close()

    // 路径 2：旧库（0147 之前）预置全部存量病例、住院与转科数据 -> 失败回滚 -> 正常升级回填 -> 哈希对比
    const legacyPath = join(dir, 'legacy.sqlite')
    const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    cleanups.push(() => { if (legacyDb.driver.open) legacyDb.close() })
    expect(applyMigrations(legacyDb, preDir).schemaVersion).toBe(preFiles.length)
    seedLegacyDataFor0147(legacyDb, { includeBackfilledCareTeamRows: false })

    // 注入失败 SQL 验证事务回滚
    const failingDir = join(dir, 'failing-0147')
    await mkdir(failingDir)
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(failingDir, file))))
    const migrationSql = await readFile(join(DRIZZLE_DIR, TARGET_MIGRATION), 'utf8')
    await writeFile(failingDir + '/' + TARGET_MIGRATION, `${migrationSql}\nSELECT * FROM nonexistent_w3_3_table;\n`)
    expect(() => applyMigrations(legacyDb, failingDir)).toThrow(/nonexistent_w3_3_table/)
    expect(legacyDb.diagnostics().foreignKeys).toBe(true)
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(countRowSchema.parse(
      legacyDb.driver.prepare("SELECT COUNT(*) AS total FROM sqlite_schema WHERE type = 'table' AND name = 'care_team_assignment'").get(),
    ).total).toBe(0)

    // 正式升级并验证全部 10 条回填记录
    const upgradeResult = applyMigrations(legacyDb)
    expect(upgradeResult).toEqual({
      applied: [TARGET_MIGRATION, '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(legacyDb.diagnostics().integrity).toBe('ok')
    expect(legacyDb.diagnostics().foreignKeys).toBe(true)
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])

    const backfilled = z.array(careTeamDbRowSchema).parse(
      legacyDb.driver.prepare(
        'SELECT * FROM care_team_assignment WHERE workspace_id = ? ORDER BY assignment_id ASC',
      ).all('ws-0147'),
    )
    expect(backfilled).toHaveLength(10)

    const byId = new Map(backfilled.map(row => [row.assignment_id, row]))
    expect(byId.get('cta-backfill-op-pool-case-unclaimed-0147')).toMatchObject({
      team_role: 'unit-pool',
      status: 'active',
      source_kind: 'registration',
      ended_at: null,
    })
    expect(byId.get('cta-backfill-op-pool-case-direct-0147')).toMatchObject({
      team_role: 'unit-pool',
      status: 'active',
      source_kind: 'direct-intake',
      ended_at: null,
    })
    expect(byId.get('cta-backfill-op-pool-case-claimed-0147')).toMatchObject({
      team_role: 'unit-pool',
      status: 'ended',
      ended_at: '2026-12-01T09:25:00.000Z',
    })
    expect(byId.get('cta-backfill-op-attending-case-claimed-0147')).toMatchObject({
      team_role: 'outpatient-attending',
      practitioner_role_id: 'pr-doc-0147',
      status: 'active',
      ended_at: null,
    })
    expect(byId.get('cta-backfill-op-attending-case-completed-0147')).toMatchObject({
      team_role: 'outpatient-attending',
      practitioner_role_id: 'pr-doc-0147',
      status: 'completed',
      ended_at: '2026-12-01T10:10:00.000Z',
    })
    expect(byId.get('cta-backfill-ip-pool-adm-active-0147')).toMatchObject({
      subject_kind: 'inpatient',
      team_role: 'unit-pool',
      organization_id: 'org-ward-general',
      location_id: 'ward-general',
      status: 'active',
      source_kind: 'inpatient-admission',
    })
    expect(byId.get('cta-backfill-ip-pool-adm-cleared-0147')).toMatchObject({
      subject_kind: 'inpatient',
      team_role: 'unit-pool',
      location_id: 'ward-general',
      status: 'active',
      ended_at: null,
    })
    expect(byId.get('cta-backfill-ip-pool-adm-transferred-0147')).toMatchObject({
      subject_kind: 'inpatient',
      team_role: 'unit-pool',
      organization_id: 'org-ward-surgery',
      location_id: 'ward-surgery',
      status: 'active',
      source_kind: 'inpatient-transfer',
    })
    const prevTransferRow = byId.get('cta-backfill-ip-transfer-prev-tr-0147')
    expect(prevTransferRow).toMatchObject({
      subject_kind: 'inpatient',
      team_role: 'unit-pool',
      organization_id: 'org-ward-general',
      location_id: 'ward-general',
      status: 'handed-off-readonly',
      readonly_until: '2026-12-05T06:30:00.000Z',
      ended_at: '2026-12-02T14:30:00+08:00',
    })
    expect(prevTransferRow!.readonly_until).toMatch(UTC_Z_ISO_REGEX)

    // 幂等重复执行不再写入重复行
    expect(applyMigrations(legacyDb)).toEqual({
      applied: [],
      schemaVersion: expectedSchemaVersion(),
    })

    const upgradedHash = canonicalStateHash(legacyDb)
    expect(upgradedHash).toBe(freshHash)

    // 路径 3：备份与恢复三路径哈希一致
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
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
    expect(canonicalStateHash(restoredDb)).toBe(upgradedHash)
  })
})

describe('W3-3 门诊/住院照护团队 7 个写入点、care-team.list / transfer 与转交阻塞扩展点', () => {
  const { cleanup, runtimes, temporaryDirectories } = createOutpatientWorkflowHarness()

  afterEach(cleanup)

  async function setupRuntime(prefix: string) {
    const directory = await mkdtemp(join(tmpdir(), prefix))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-w3-3-auth-secret-with-at-least-32-chars',
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-w3-3-cursor-secret-with-at-least-32-chars',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: [ORIGIN],
    })
    runtimes.push(runtime)
    return { password, runtime }
  }

  it('覆盖门诊写入点 #1/#2/#3/#4（挂号单元池 -> 认领主诊 -> 同科室/院本级转交+责任同步+72h UTC Z -> 完诊）', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-w3-3-op-lifecycle-')
    const triaged = await createTriagedCase(runtime, password)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)

    // 写入点 #1（挂号后）：科室 unit-pool 处于 active
    const afterRegRes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${triaged.caseId}`,
      { headers: { cookie: triaged.doctorCookie } },
    )
    expect(afterRegRes.status).toBe(200)
    const afterReg = listCareTeamAssignmentsResponseSchema.parse(await afterRegRes.json())
    expect(afterReg.assignments).toHaveLength(1)
    const unitPool = afterReg.assignments[0]!
    expect(unitPool).toMatchObject({
      patientId: triaged.patient.id,
      subjectKind: 'outpatient',
      subjectId: triaged.caseId,
      teamRole: 'unit-pool',
      locationId: null,
      practitionerRoleId: null,
      status: 'active',
      readonlyUntil: null,
      sourceKind: 'registration',
      endedAt: null,
    })
    const caseDepartmentId = unitPool.organizationId

    // 写入点 #2（首诊认领）：原子结束 unit-pool 并写入 active outpatient-attending，且与 outpatient_case_responsibility 一致
    const startRes = await runtime.app.request(
      `/api/his/v1/encounters/${triaged.registration.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: commandHeaders(triaged.doctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${triaged.registration.encounterId}`]: '2',
            [`Task/${triaged.triage.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      },
    )
    expect(startRes.status).toBe(200)
    expect(startVisitResponseSchema.parse(await startRes.json()).data.status).toBe('first-visit')

    const doctorASession = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: triaged.doctorCookie } })).json(),
    )
    const doctorARoleId = doctorASession.actor.practitionerRoleId!

    const afterClaimRes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${triaged.caseId}`,
      { headers: { cookie: triaged.doctorCookie } },
    )
    expect(afterClaimRes.status).toBe(200)
    const afterClaim = listCareTeamAssignmentsResponseSchema.parse(await afterClaimRes.json())
    expect(afterClaim.assignments).toHaveLength(2)
    const endedPool = afterClaim.assignments.find(item => item.teamRole === 'unit-pool')!
    const attendingA = afterClaim.assignments.find(item => item.teamRole === 'outpatient-attending')!
    expect(endedPool.status).toBe('ended')
    expect(endedPool.endedAt).toBeTruthy()
    expect(attendingA).toMatchObject({
      patientId: triaged.patient.id,
      subjectKind: 'outpatient',
      subjectId: triaged.caseId,
      teamRole: 'outpatient-attending',
      organizationId: caseDepartmentId,
      locationId: null,
      practitionerRoleId: doctorARoleId,
      status: 'active',
      readonlyUntil: null,
      sourceKind: 'outpatient-claim',
      transferredFromPractitionerRoleId: null,
      endedAt: null,
    })

    const respAfterClaim = responsibilityRowSchema.parse(
      runtime.database.driver.prepare(
        'SELECT practitioner_role_id, assigned_at FROM outpatient_case_responsibility WHERE workspace_id = ? AND epoch = ? AND case_id = ?',
      ).get('workspace-demo', 'epoch-1', triaged.caseId),
    )
    expect(respAfterClaim.practitioner_role_id).toBe(doctorARoleId)

    // 创建同科室目标医生与医院本级目标医生
    await ensureDepartmentOrganization(runtime, caseDepartmentId, '全科医学科')
    const doctorSameDept = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: caseDepartmentId,
      displayName: '张同科门诊医生',
      email: 'doctor-same-dept-w33@test.clinmesh.local',
      password,
    })
    const doctorHospitalRoot = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'organization-clinmesh',
      displayName: '李本级门诊医生',
      email: 'doctor-root-w33@test.clinmesh.local',
      password,
    })

    // 写入点 #4（转交同科室医生）：原主诊 handed-off-readonly + 72h UTC Z，新主诊 active，责任表同步更新，且支持同幂等键无写重放
    const transfer1Key = randomUUID()
    const transfer1Res = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(triaged.doctorCookie, transfer1Key),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: triaged.caseId,
          expectedAssignmentId: attendingA.assignmentId,
          targetPractitionerRoleId: doctorSameDept.practitionerRoleId,
          reason: '同科室门诊接力交班',
        },
      }),
    })
    expect(transfer1Res.status).toBe(200)
    const transfer1 = transferCareTeamResponseSchema.parse(await transfer1Res.json())
    expect(transfer1.data.previousAssignment).toMatchObject({
      assignmentId: attendingA.assignmentId,
      practitionerRoleId: doctorARoleId,
      status: 'handed-off-readonly',
    })
    expect(transfer1.data.previousAssignment.endedAt).toBeTruthy()
    expect(transfer1.data.previousAssignment.readonlyUntil).toMatch(UTC_Z_ISO_REGEX)
    expect(transfer1.data.previousAssignment.readonlyUntil).toBe(
      add72HoursUtc(transfer1.data.previousAssignment.endedAt!),
    )
    expect(transfer1.data.activeAssignment).toMatchObject({
      patientId: triaged.patient.id,
      subjectKind: 'outpatient',
      subjectId: triaged.caseId,
      teamRole: 'outpatient-attending',
      organizationId: caseDepartmentId,
      practitionerRoleId: doctorSameDept.practitionerRoleId,
      status: 'active',
      readonlyUntil: null,
      sourceKind: 'manual-transfer',
      transferredFromPractitionerRoleId: doctorARoleId,
      endedAt: null,
    })

    // 同一幂等键重放返回完全相同的结果，不新增照护记录
    const transfer1ReplayRes = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(triaged.doctorCookie, transfer1Key),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: triaged.caseId,
          expectedAssignmentId: attendingA.assignmentId,
          targetPractitionerRoleId: doctorSameDept.practitionerRoleId,
          reason: '同科室门诊接力交班',
        },
      }),
    })
    expect(transfer1ReplayRes.status).toBe(200)
    expect(transferCareTeamResponseSchema.parse(await transfer1ReplayRes.json()).data).toEqual(transfer1.data)

    // 审计事件已落库
    const transferAudits = new AuditQuery(runtime.database).list({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
    }).filter(event => event.operation === 'care-team.transfer')
    expect(transferAudits.map(event => event.outcome)).toEqual(['success'])

    // outpatient_case_responsibility 原子同步至新主诊医生；原主诊被阻断，新主诊获得病例权限
    const respAfterTransfer1 = responsibilityRowSchema.parse(
      runtime.database.driver.prepare(
        'SELECT practitioner_role_id, assigned_at FROM outpatient_case_responsibility WHERE workspace_id = ? AND epoch = ? AND case_id = ?',
      ).get('workspace-demo', 'epoch-1', triaged.caseId),
    )
    expect(respAfterTransfer1.practitioner_role_id).toBe(doctorSameDept.practitionerRoleId)

    // 原主诊进入 72 小时交班只读期：可读病例详情（含 careTeamAccess.handoffReadonly），写操作被 403 ROLE_NOT_ALLOWED 拒绝；新主诊获得完整读写权限
    const oldDoctorCaseRes = await runtime.app.request(`/api/his/v1/doctor/cases/${triaged.caseId}`, {
      headers: { cookie: triaged.doctorCookie },
    })
    expect(oldDoctorCaseRes.status).toBe(200)
    const oldDoctorDetail = doctorCaseDetailSchema.parse(await oldDoctorCaseRes.json())
    expect(oldDoctorDetail.careTeamAccess).toMatchObject({
      canWrite: false,
      handoffReadonly: true,
      readonlyUntil: transfer1.data.previousAssignment.readonlyUntil,
    })
    const oldDoctorWriteRes = await runtime.app.request(`/api/his/v1/encounters/${oldDoctorDetail.encounter.id}/actions/complete`, {
      method: 'POST',
      headers: commandHeaders(triaged.doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${oldDoctorDetail.encounter.id}`]: oldDoctorDetail.encounter.versionId },
        input: {},
      }),
    })
    expect(oldDoctorWriteRes.status).toBe(403)
    expect(apiErrorSchema.parse(await oldDoctorWriteRes.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    const newDoctorCaseRes = await runtime.app.request(`/api/his/v1/doctor/cases/${triaged.caseId}`, {
      headers: { cookie: doctorSameDept.cookie },
    })
    expect(newDoctorCaseRes.status).toBe(200)
    const newDoctorDetail = doctorCaseDetailSchema.parse(await newDoctorCaseRes.json())
    expect(newDoctorDetail.caseId).toBe(triaged.caseId)
    expect(newDoctorDetail.careTeamAccess).toMatchObject({
      canWrite: true,
      handoffReadonly: false,
    })

    // 再次转交至医院本级机构下的门诊医生（验证 hospital root 覆盖范围）
    const transfer2Res = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(doctorSameDept.cookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: triaged.caseId,
          expectedAssignmentId: transfer1.data.activeAssignment.assignmentId,
          targetPractitionerRoleId: doctorHospitalRoot.practitionerRoleId,
          reason: '转交医院本级门诊值班医生',
        },
      }),
    })
    expect(transfer2Res.status).toBe(200)
    const transfer2 = transferCareTeamResponseSchema.parse(await transfer2Res.json())
    expect(transfer2.data.previousAssignment.status).toBe('handed-off-readonly')
    expect(transfer2.data.activeAssignment.practitionerRoleId).toBe(doctorHospitalRoot.practitionerRoleId)
    expect(transfer2.data.activeAssignment.transferredFromPractitionerRoleId).toBe(doctorSameDept.practitionerRoleId)

    // 写入点 #3（门诊完诊）：创建独立 Consultation 病例 -> 转交 -> 满足七项完诊门禁 -> 完诊后 active 主诊转为 completed，历史 handed-off-readonly 保留不变
    const consultation = await startSyntheticPatientConsultation(runtime, password)
    const consultBeforeTransfer = listCareTeamAssignmentsResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${consultation.started.caseId}`,
        { headers: { cookie: consultation.doctorCookie } },
      )).json(),
    )
    expect(consultBeforeTransfer.assignments.find(item => item.teamRole === 'unit-pool')).toMatchObject({
      status: 'ended',
    })
    const consultActiveAttending = consultBeforeTransfer.assignments.find(
      item => item.teamRole === 'outpatient-attending' && item.status === 'active',
    )!
    const consultTransferRes = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(consultation.doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: consultation.started.caseId,
          expectedAssignmentId: consultActiveAttending.assignmentId,
          targetPractitionerRoleId: doctorHospitalRoot.practitionerRoleId,
          reason: '转交医院本级医生继续完诊',
        },
      }),
    })
    expect(consultTransferRes.status).toBe(200)
    const consultTransfer = transferCareTeamResponseSchema.parse(await consultTransferRes.json()).data

    await satisfyOutpatientOrderPrerequisites(
      runtime,
      doctorHospitalRoot.cookie,
      consultation.started.caseId,
    )
    const latestCase = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${consultation.started.caseId}`, {
        headers: { cookie: doctorHospitalRoot.cookie },
      })).json(),
    )
    const noMedRes = await runtime.app.request(
      `/api/his/v1/encounters/${consultation.started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        method: 'POST',
        headers: commandHeaders(doctorHospitalRoot.cookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${consultation.started.encounterId}`]: latestCase.encounter.versionId },
          input: { expectedDraftVersion: 0 },
        }),
      },
    )
    expect(noMedRes.status).toBe(200)

    const beforeCompleteCase = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${consultation.started.caseId}`, {
        headers: { cookie: doctorHospitalRoot.cookie },
      })).json(),
    )
    const completeRes = await runtime.app.request(
      `/api/his/v1/encounters/${consultation.started.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: commandHeaders(doctorHospitalRoot.cookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${consultation.started.encounterId}`]: beforeCompleteCase.encounter.versionId },
          input: {},
        }),
      },
    )
    expect(completeRes.status, await completeRes.clone().text()).toBe(200)
    expect(encounterCompletionResponseSchema.parse(await completeRes.json()).data.status).toBe('completed')

    const afterCompleteRes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${consultation.started.caseId}`,
      { headers: { cookie: doctorHospitalRoot.cookie } },
    )
    expect(afterCompleteRes.status).toBe(200)
    const afterComplete = listCareTeamAssignmentsResponseSchema.parse(await afterCompleteRes.json())
    expect(afterComplete.assignments).toHaveLength(3)
    const completedAttending = afterComplete.assignments.find(
      item => item.assignmentId === consultTransfer.activeAssignment.assignmentId,
    )!
    expect(completedAttending).toMatchObject({
      teamRole: 'outpatient-attending',
      practitionerRoleId: doctorHospitalRoot.practitionerRoleId,
      status: 'completed',
      readonlyUntil: null,
    })
    expect(completedAttending.endedAt).toBeTruthy()
    expect(afterComplete.assignments.find(
      item => item.assignmentId === consultTransfer.previousAssignment.assignmentId,
    )).toMatchObject({
      status: 'handed-off-readonly',
    })
  })

  it('覆盖门诊直入接诊（direct-intake）在 awaiting-doctor 与 first-visit 两种初始状态下的照护团队写入点', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-w3-3-direct-intake-')
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const doctorSession = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: doctorCookie } })).json(),
    )
    const doctorRoleId = doctorSession.actor.practitionerRoleId!

    const createPatient = async (name: string) => {
      const res = await runtime.app.request('/api/his/v1/patients', {
        method: 'POST',
        headers: commandHeaders(registrarCookie),
        body: JSON.stringify({
          expectedVersions: {},
          input: {
            birthDate: '1988-05-12',
            gender: 'male',
            identifier: `CM-SYN-${randomUUID()}`,
            name,
          },
        }),
      })
      expect(res.status).toBe(200)
      return createPatientResponseSchema.parse(await res.json()).data.patient
    }

    // 场景 A：initialStatus = awaiting-doctor -> 仅插入 active unit-pool(source_kind='direct-intake')
    const patientA = await createPatient('直入候诊测试患者')
    const intakeARes = await runtime.app.request('/api/his/v1/outpatient/cases/actions/direct-intake', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [`Patient/${patientA.id}`]: patientA.versionId },
        input: {
          patientId: patientA.id,
          departmentId: 'department-general-medicine',
          locationId: 'location-outpatient',
          initialStatus: 'awaiting-doctor',
        },
      }),
    })
    expect(intakeARes.status).toBe(200)
    const intakeA = directIntakeResponseSchema.parse(await intakeARes.json()).data

    const listARes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${intakeA.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(listARes.status).toBe(200)
    const listA = listCareTeamAssignmentsResponseSchema.parse(await listARes.json())
    expect(listA.assignments).toHaveLength(1)
    expect(listA.assignments[0]).toMatchObject({
      subjectKind: 'outpatient',
      subjectId: intakeA.caseId,
      teamRole: 'unit-pool',
      organizationId: 'department-general-medicine',
      status: 'active',
      sourceKind: 'direct-intake',
    })

    // 场景 B：initialStatus = first-visit -> 同事务写入 ended unit-pool 与 active outpatient-attending
    const patientB = await createPatient('直入首诊测试患者')
    const intakeBRes = await runtime.app.request('/api/his/v1/outpatient/cases/actions/direct-intake', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [`Patient/${patientB.id}`]: patientB.versionId },
        input: {
          patientId: patientB.id,
          departmentId: 'department-general-medicine',
          locationId: 'location-outpatient',
          initialStatus: 'first-visit',
        },
      }),
    })
    expect(intakeBRes.status).toBe(200)
    const intakeB = directIntakeResponseSchema.parse(await intakeBRes.json()).data

    const listBRes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${intakeB.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(listBRes.status).toBe(200)
    const listB = listCareTeamAssignmentsResponseSchema.parse(await listBRes.json())
    expect(listB.assignments).toHaveLength(2)
    expect(listB.assignments.find(item => item.teamRole === 'unit-pool')).toMatchObject({
      status: 'ended',
      sourceKind: 'direct-intake',
    })
    expect(listB.assignments.find(item => item.teamRole === 'outpatient-attending')).toMatchObject({
      practitionerRoleId: doctorRoleId,
      status: 'active',
      sourceKind: 'outpatient-claim',
    })
  })

  it('强制执行转交越界/岗位/主体/并发守卫、care-team.list 岗位矩阵与 registerTransferBlocker 扩展点', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-w3-3-guards-')
    const triaged = await createTriagedCase(runtime, password)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const inpatientDoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', password)
    const wardNurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, password)
    const followupNurse = await createFollowupNurseAccountFixture(runtime, {
      adminCookie,
      password,
      suffix: 'w33',
    })

    // 认领病例
    const startRes = await runtime.app.request(
      `/api/his/v1/encounters/${triaged.registration.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: commandHeaders(triaged.doctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${triaged.registration.encounterId}`]: '2',
            [`Task/${triaged.triage.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      },
    )
    expect(startRes.status).toBe(200)

    const initialList = listCareTeamAssignmentsResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${triaged.caseId}&status=active`,
        { headers: { cookie: triaged.doctorCookie } },
      )).json(),
    )
    expect(initialList.assignments).toHaveLength(1)
    const activeAttending = initialList.assignments[0]!
    const caseDepartmentId = activeAttending.organizationId

    // 构造跨科室目标医生（department-cardiology-w33 为医院下的独立子科室）
    await ensureDepartmentOrganization(runtime, caseDepartmentId, '全科医学科')
    await ensureDepartmentOrganization(runtime, 'department-cardiology-w33', '合成心内科')
    const doctorOtherDept = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'department-cardiology-w33',
      displayName: '陈跨科门诊医生',
      email: 'doctor-other-dept-w33@test.clinmesh.local',
      password,
    })
    const doctorSameDept = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: caseDepartmentId,
      displayName: '赵同科门诊医生',
      email: 'doctor-same-dept-guard-w33@test.clinmesh.local',
      password,
    })
    const doctorInactive = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: caseDepartmentId,
      displayName: '停用门诊医生',
      email: 'doctor-inactive-w33@test.clinmesh.local',
      password,
    })
    runtime.database.driver.prepare(
      'UPDATE practitioner_role_binding SET active = 0 WHERE workspace_id = ? AND practitioner_role_id = ?',
    ).run('workspace-demo', doctorInactive.practitionerRoleId)

    const inpatientDoctorSession = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: inpatientDoctorCookie } })).json(),
    )

    // 1. 跨科室目标 / 非门诊医生目标 / 停用目标均返回 403 CARE_TEAM_TRANSFER_TARGET_OUT_OF_SCOPE
    for (const badTargetRoleId of [
      doctorOtherDept.practitionerRoleId,
      inpatientDoctorSession.actor.practitionerRoleId!,
      followupNurse.practitionerRoleId,
      doctorInactive.practitionerRoleId,
    ]) {
      const res = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
        method: 'POST',
        headers: commandHeaders(triaged.doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: triaged.caseId,
            expectedAssignmentId: activeAttending.assignmentId,
            targetPractitionerRoleId: badTargetRoleId,
          },
        }),
      })
      expect(res.status, `target ${badTargetRoleId} should return 403`).toBe(403)
      expect(apiErrorSchema.parse(await res.json())).toMatchObject({
        error: { code: 'CARE_TEAM_TRANSFER_TARGET_OUT_OF_SCOPE' },
      })
    }

    // 2. 自转交 -> 409 CARE_TEAM_TRANSFER_CONFLICT；过期 expectedAssignmentId -> 409 CARE_TEAM_ASSIGNMENT_CONFLICT
    const selfRes = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(triaged.doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: triaged.caseId,
          expectedAssignmentId: activeAttending.assignmentId,
          targetPractitionerRoleId: activeAttending.practitionerRoleId!,
        },
      }),
    })
    expect(selfRes.status).toBe(409)
    expect(apiErrorSchema.parse(await selfRes.json())).toMatchObject({
      error: { code: 'CARE_TEAM_TRANSFER_CONFLICT' },
    })

    const staleRes = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(triaged.doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: triaged.caseId,
          expectedAssignmentId: 'stale-assignment-id',
          targetPractitionerRoleId: doctorSameDept.practitionerRoleId,
        },
      }),
    })
    expect(staleRes.status).toBe(409)
    expect(apiErrorSchema.parse(await staleRes.json())).toMatchObject({
      error: { code: 'CARE_TEAM_ASSIGNMENT_CONFLICT' },
    })

    // 3. 住院医生 / 非当前主诊门诊医生调用转交均返回 403 ROLE_NOT_ALLOWED
    for (const unauthorizedCookie of [inpatientDoctorCookie, otherDoctorCookie, wardNurseCookie]) {
      const res = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
        method: 'POST',
        headers: commandHeaders(unauthorizedCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: triaged.caseId,
            expectedAssignmentId: activeAttending.assignmentId,
            targetPractitionerRoleId: doctorSameDept.practitionerRoleId,
          },
        }),
      })
      expect(res.status).toBe(403)
      expect(apiErrorSchema.parse(await res.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }

    // 4. 智能体（内置助手硬黑名单 + assist/evaluation 授权签发 + Bearer 调用）全部拒绝 care-team.transfer，但允许 care-team.list
    expect(isHardBlacklistedHisOperation({ id: 'care-team.transfer' })).toBe(true)

    const doctorSession = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: triaged.doctorCookie } })).json(),
    )
    const adminHeaders = new Headers({
      cookie: adminCookie,
      origin: ORIGIN,
      'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
    })
    const agentClient = await runtime.identity.createAgentClient(
      adminHeaders,
      { name: 'W3-3 CareTeam Agent' },
      randomUUID(),
    )

    for (const purpose of ['assist', 'evaluation'] as const) {
      await expect(runtime.identity.createAgentGrant(
        adminHeaders,
        {
          agentClientId: agentClient.agentClientId,
          operationIds: ['care-team.list', 'care-team.transfer'],
          practitionerRoleId: doctorSession.actor.practitionerRoleId!,
          purpose,
          ttlSeconds: 3_600,
        },
        randomUUID(),
      )).rejects.toMatchObject({
        code: 'OPERATION_IDENTITY_NOT_ALLOWED',
        status: 403,
      })
    }

    const listGrant = await runtime.identity.createAgentGrant(
      adminHeaders,
      {
        agentClientId: agentClient.agentClientId,
        operationIds: ['care-team.list'],
        practitionerRoleId: doctorSession.actor.practitionerRoleId!,
        purpose: 'assist',
        ttlSeconds: 3_600,
      },
      randomUUID(),
    )

    // Agent 可调用 care-team.list
    const agentListRes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${triaged.caseId}`,
      { headers: { authorization: `Bearer ${listGrant.token}` } },
    )
    expect(agentListRes.status).toBe(200)
    expect(listCareTeamAssignmentsResponseSchema.parse(await agentListRes.json()).assignments).toHaveLength(2)

    // Agent 调用 HTTP care-team.transfer 被网关直接拒绝（403 OPERATION_NOT_ALLOWED）；服务层本身亦拒绝智能体身份（OPERATION_IDENTITY_NOT_ALLOWED）
    const agentTransferRes = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${listGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: triaged.caseId,
          expectedAssignmentId: activeAttending.assignmentId,
          targetPractitionerRoleId: doctorSameDept.practitionerRoleId,
        },
      }),
    })
    expect(agentTransferRes.status).toBe(403)
    expect(apiErrorSchema.parse(await agentTransferRes.json())).toMatchObject({
      error: { code: 'OPERATION_NOT_ALLOWED' },
    })

    const careTeamServiceForAgentCheck = runtime.moduleHost.ports.resolve(CARE_TEAM_SERVICE_PORT)
    const agentActorContext = await runtime.identity.resolveActorContext(
      new Headers({ authorization: `Bearer ${listGrant.token}` }),
      'care-team.list',
    )
    expect(() => careTeamServiceForAgentCheck.transferOutpatientAttending({
      actor: agentActorContext,
      idempotencyKey: randomUUID(),
      transfer: {
        subjectKind: 'outpatient',
        subjectId: triaged.caseId,
        expectedAssignmentId: activeAttending.assignmentId,
        targetPractitionerRoleId: doctorSameDept.practitionerRoleId,
      },
    })).toThrow(IdentityError)

    // 5. care-team.list 受主体访问范围约束：当前责任门诊医生可读，未关联该病例的住院医生/病区护士/随访护士以及挂号员/管理员一律 403
    const ownerListRes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${triaged.caseId}`,
      { headers: { cookie: triaged.doctorCookie } },
    )
    expect(ownerListRes.status).toBe(200)
    for (const deniedCookie of [
      inpatientDoctorCookie,
      wardNurseCookie,
      followupNurse.cookie,
      registrarCookie,
      adminCookie,
    ]) {
      const res = await runtime.app.request(
        `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${triaged.caseId}`,
        { headers: { cookie: deniedCookie } },
      )
      expect(res.status).toBe(403)
      expect(apiErrorSchema.parse(await res.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }

    // 6. 验证低层转交前置阻塞扩展点（registerTransferBlocker）：注入 409 CHANGESET_EXECUTING 守卫后阻断转交，注销后放行
    const careTeamService = runtime.moduleHost.ports.resolve(CARE_TEAM_SERVICE_PORT)
    let blockerCalledWith: { subjectId: string; targetPractitionerRoleId: string } | undefined
    const unregister = careTeamService.registerTransferBlocker((ctx) => {
      blockerCalledWith = {
        subjectId: ctx.subjectId,
        targetPractitionerRoleId: ctx.targetPractitionerRoleId,
      }
      return {
        code: 'CHANGESET_EXECUTING',
        status: 409,
        message: '该病例存在执行中的临床提案变更集，请等待终态后再转交',
      }
    })
    try {
      const blockedRes = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
        method: 'POST',
        headers: commandHeaders(triaged.doctorCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: triaged.caseId,
            expectedAssignmentId: activeAttending.assignmentId,
            targetPractitionerRoleId: doctorSameDept.practitionerRoleId,
          },
        }),
      })
      expect(blockedRes.status).toBe(409)
      expect(apiErrorSchema.parse(await blockedRes.json())).toMatchObject({
        error: { code: 'CHANGESET_EXECUTING' },
      })
      expect(blockerCalledWith).toEqual({
        subjectId: triaged.caseId,
        targetPractitionerRoleId: doctorSameDept.practitionerRoleId,
      })

      // 确认阻断后零状态变更
      const stillActive = listCareTeamAssignmentsResponseSchema.parse(
        await (await runtime.app.request(
          `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${triaged.caseId}&status=active`,
          { headers: { cookie: triaged.doctorCookie } },
        )).json(),
      )
      expect(stillActive.assignments).toHaveLength(1)
      expect(stillActive.assignments[0]!.assignmentId).toBe(activeAttending.assignmentId)
    } finally {
      unregister()
    }

    // 守卫注销后同病例转交恢复放行
    const unblockedRes = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(triaged.doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: triaged.caseId,
          expectedAssignmentId: activeAttending.assignmentId,
          targetPractitionerRoleId: doctorSameDept.practitionerRoleId,
          reason: '变更集完成后继续转交',
        },
      }),
    })
    expect(unblockedRes.status).toBe(200)
    expect(transferCareTeamResponseSchema.parse(await unblockedRes.json()).data.activeAssignment.practitionerRoleId)
      .toBe(doctorSameDept.practitionerRoleId)
  })

  it('覆盖住院写入点 #5/#6/#7（入院病区单元池 -> 转科完成原病区 72h UTC Z + 新病区 active -> 出院清床保持 active）', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-w3-3-ip-lifecycle-')
    await addSecondaryInpatientWard(runtime)

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const inpatientDoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', password)
    const wardNurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', password)
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const followupNurse = await createFollowupNurseAccountFixture(runtime, {
      adminCookie,
      password,
      suffix: 'w33-ip',
    })

    // 创建患者并办理入院登记（写入点 #5）
    const createPatientRes = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1975-09-20',
          gender: 'female',
          identifier: `CM-SYN-${randomUUID()}`,
          name: '住院照护团队测试患者',
        },
      }),
    })
    expect(createPatientRes.status).toBe(200)
    const patientSummary = createPatientResponseSchema.parse(await createPatientRes.json()).data.patient
    const patientFhir = fhirResourceSchema.parse(
      await (await runtime.app.request(`/fhir/R5/Patient/${patientSummary.id}`, {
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
    const registered = inpatientCommandResponseSchema.parse(await admitRes.json()).data.admission
    const admissionPath = `/api/his/v1/inpatient/admissions/${registered.id}`

    const afterAdmit = listCareTeamAssignmentsResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/care-team/assignments?subjectKind=inpatient&subjectId=${registered.id}`,
        { headers: { cookie: inpatientDoctorCookie } },
      )).json(),
    )
    const unassignedFollowupRes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=inpatient&subjectId=${registered.id}`,
      { headers: { cookie: followupNurse.cookie } },
    )
    expect(unassignedFollowupRes.status).toBe(403)
    expect(apiErrorSchema.parse(await unassignedFollowupRes.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })
    expect(afterAdmit.assignments).toHaveLength(1)
    expect(afterAdmit.assignments[0]).toMatchObject({
      patientId: patientFhir.id,
      subjectKind: 'inpatient',
      subjectId: registered.id,
      teamRole: 'unit-pool',
      organizationId: registered.organizationId,
      locationId: 'ward-general',
      practitionerRoleId: null,
      status: 'active',
      readonlyUntil: null,
      sourceKind: 'inpatient-admission',
      endedAt: null,
    })

    // 病区收治入床
    const receiveRes = await runtime.app.request(`${admissionPath}/receive`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: registered.versionId,
          bedId: 'bed-general-1',
        },
      }),
    })
    expect(receiveRes.status).toBe(200)
    const admitted = inpatientCommandResponseSchema.parse(await receiveRes.json()).data.admission

    // 写入点 #6：转科申请 -> 原科交接 -> 目标科（外科病区）护士接收
    const reqTransferRes = await runtime.app.request(`${admissionPath}/transfers/request`, {
      method: 'POST',
      headers: commandHeaders(inpatientDoctorCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: admitted.versionId,
          targetWardId: 'ward-surgery',
          reason: '转外科进一步专科诊治',
        },
      }),
    })
    expect(reqTransferRes.status).toBe(200)
    const transfer = inpatientTransferResponseSchema.parse(await reqTransferRes.json()).data.transfers[0]!

    const handoverRes = await runtime.app.request(`${admissionPath}/transfers/handover`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: admitted.versionId,
          transferId: transfer.id,
          expectedTransferVersion: transfer.version,
        },
      }),
    })
    expect(handoverRes.status).toBe(200)

    // 切换至外科病区护士岗位完成转科接收
    const switchSurgeryNurseRes = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: wardNurseCookie,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        practitionerRoleId: 'practitioner-role-ward-nurse-surgery',
      }),
    })
    expect(switchSurgeryNurseRes.status).toBe(200)

    const receiveTransferRes = await runtime.app.request(`${admissionPath}/transfers/receive`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: admitted.versionId,
          transferId: transfer.id,
          expectedTransferVersion: transfer.version + 1,
          bedId: 'bed-surgery-1',
        },
      }),
    })
    expect(receiveTransferRes.status).toBe(200)

    const afterTransfer = listCareTeamAssignmentsResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/care-team/assignments?subjectKind=inpatient&subjectId=${registered.id}`,
        { headers: { cookie: wardNurseCookie } },
      )).json(),
    )
    expect(afterTransfer.assignments).toHaveLength(2)
    const previousWardPool = afterTransfer.assignments.find(item => item.locationId === 'ward-general')!
    const targetWardPool = afterTransfer.assignments.find(item => item.locationId === 'ward-surgery')!

    expect(previousWardPool).toMatchObject({
      teamRole: 'unit-pool',
      organizationId: registered.organizationId,
      locationId: 'ward-general',
      status: 'handed-off-readonly',
    })
    expect(previousWardPool.endedAt).toBeTruthy()
    expect(previousWardPool.readonlyUntil).toMatch(UTC_Z_ISO_REGEX)
    expect(previousWardPool.readonlyUntil).toBe(add72HoursUtc(previousWardPool.endedAt!))

    expect(targetWardPool).toMatchObject({
      teamRole: 'unit-pool',
      organizationId: 'organization-inpatient-surgery',
      locationId: 'ward-surgery',
      status: 'active',
      readonlyUntil: null,
      sourceKind: 'inpatient-transfer',
      sourceReference: `Task/${transfer.id}`,
      endedAt: null,
    })

    // 写入点 #7：住院医生切换至外科岗位完成出院全流程（issue -> depart -> settle -> clear），病区 unit-pool 保持 active
    const switchSurgeryDoctorRes = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: inpatientDoctorCookie,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        practitionerRoleId: 'practitioner-role-inpatient-doctor-surgery',
      }),
    })
    expect(switchSurgeryDoctorRes.status).toBe(200)

    const currentDetailRes = await runtime.app.request(admissionPath, {
      headers: { cookie: inpatientDoctorCookie },
    })
    expect(currentDetailRes.status).toBe(200)
    const currentEncounterVersion = z.object({
      admission: z.object({ versionId: z.string() }),
    }).parse(await currentDetailRes.json()).admission.versionId

    const issueRes = await runtime.app.request(`${admissionPath}/discharge/issue`, {
      method: 'POST',
      headers: commandHeaders(inpatientDoctorCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: currentEncounterVersion,
          reason: '病情好转准予出院',
        },
      }),
    })
    expect(issueRes.status, await issueRes.clone().text()).toBe(200)
    const issued = inpatientDischargeResponseSchema.parse(await issueRes.json()).data.admission

    const departRes = await runtime.app.request(`${admissionPath}/discharge/depart`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: issued.versionId,
          reason: '出院核对完成离区',
          departureMethod: 'home',
        },
      }),
    })
    expect(departRes.status).toBe(200)

    const preview = inpatientSettlementPreviewSchema.parse(
      await (await runtime.app.request(`${admissionPath}/discharge/preview`, {
        headers: { cookie: cashierCookie },
      })).json(),
    )
    const settleRes = await runtime.app.request(`${admissionPath}/discharge/settle`, {
      method: 'POST',
      headers: commandHeaders(cashierCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: preview.encounterVersion,
          fingerprint: preview.fingerprint,
          expectedChargesFen: preview.chargesFen,
          expectedBalanceFen: preview.balanceFen,
        },
      }),
    })
    expect(settleRes.status).toBe(200)
    const settled = inpatientSettlementResponseSchema.parse(await settleRes.json()).data

    const clearRes = await runtime.app.request(`${admissionPath}/discharge/clear`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: settled.encounterVersion,
          reason: '完成出院终末消杀与清床',
        },
      }),
    })
    expect(clearRes.status).toBe(200)

    const afterClear = listCareTeamAssignmentsResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/care-team/assignments?subjectKind=inpatient&subjectId=${registered.id}`,
        { headers: { cookie: inpatientDoctorCookie } },
      )).json(),
    )
    expect(afterClear.assignments.find(item => item.locationId === 'ward-surgery')).toMatchObject({
      assignmentId: targetWardPool.assignmentId,
      status: 'active',
      endedAt: null,
      readonlyUntil: null,
    })
    expect(afterClear.assignments.find(item => item.locationId === 'ward-general')).toMatchObject({
      assignmentId: previousWardPool.assignmentId,
      status: 'handed-off-readonly',
    })
  })
})
