import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentClientSchema } from '@clinmesh/contracts/agent'
import { buildRoleAgentCapabilitiesManifest } from '@clinmesh/contracts/agent-capabilities'
import {
  acknowledgeExaminationReportResponseSchema,
  billingCaseSchema,
  completeHospitalServiceResponseSchema,
  confirmNoMedicationResponseSchema,
  createPatientResponseSchema,
  directIntakeResponseSchema,
  doctorCaseDetailSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  examinationRequestDraftResponseSchema,
  issueExaminationRequestResponseSchema,
  issuePrescriptionResponseSchema,
  orderHospitalServiceResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  pharmacyQueueSchema,
  prescriptionDraftResponseSchema,
  prescriptionReviewResponseSchema,
  registrationCatalogSchema,
  sessionContextSchema,
  startVisitResponseSchema,
} from '@clinmesh/contracts/his'
import type { PaymentGatePolicyPort } from '@clinmesh/contracts/narrow-ports'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  ClinicalRequestContextRepository,
  hasBuiltInLocalPaymentState,
  PAYMENT_GATE_POLICY_PORT,
  resolveEffectivePaymentGatePolicy,
} from '../src/kernel/index.ts'
import {
  BILLING_SIMULATOR_PORT,
} from '../src/modules/billing/index.ts'
import {
  DIAGNOSTICS_PORT,
  type ExaminationResult,
} from '../src/modules/diagnostics/index.ts'
import { IDENTITY_PORT } from '../src/modules/identity/index.ts'
import {
  OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT,
  OUTPATIENT_PORT,
  OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT,
  type OutpatientMedicationConclusionExtensionPort,
  type OutpatientReportClosureExtensionPort,
} from '../src/modules/outpatient/index.ts'
import { canTransitionOutpatientCase } from '../src/modules/outpatient/domain/outpatient-rules.ts'
import type {
  ClinMeshSliceRuntime,
  ExternalAdapterBinding,
} from '../src/runtime.ts'
import { createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime } from './fixtures/request-role.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const DEMO_PASSWORD = 'Synthetic-w2-5-password-2026!'
const ORIGIN = 'http://localhost'
const WORKSPACE_ID = 'workspace-demo'
const EPOCH = 'epoch-1'
const TARGET_MIGRATION = '0140_outpatient-intake-and-payment-policies.sql'

const foreignKeyListSchema = z.array(z.object({
  from: z.string(),
  table: z.string(),
  to: z.string(),
}).passthrough())

const tempDirs: string[] = []
const closeFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (closeFns.length > 0) {
    const close = closeFns.pop()!
    await close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function baseRuntimeOptions(databasePath: string, dataRoot: string) {
  return {
    authBaseUrl: ORIGIN,
    authSecret: 'test-w2-5-auth-secret-at-least-32-chars',
    cursorSecret: 'test-w2-5-cursor-secret-at-least-32-chars',
    databasePath,
    databaseSynchronous: 'NORMAL' as const,
    dataGovernance: {
      blobRootDir: join(dataRoot, 'blobs'),
      catalogDatabasePath: join(dataRoot, 'catalog.sqlite'),
      packsRootDir: join(dataRoot, 'packs'),
      remoteCredentialsPath: join(dataRoot, 'remote-credentials.json'),
      runtimeAssemblyPath: join(dataRoot, 'runtime-assembly.json'),
      syncOnBoot: false,
    },
    demoPassword: DEMO_PASSWORD,
    migrationMode: 'apply' as const,
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    skipStartupExamVerification: true,
    trustedOrigins: [ORIGIN],
  }
}

async function signIn(runtime: ClinMeshSliceRuntime, email: string): Promise<string> {
  const response = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
    },
    body: JSON.stringify({ email, password: DEMO_PASSWORD }),
  })
  expect(response.status).toBe(200)
  const setCookie = response.headers.get('set-cookie')
  expect(setCookie).toBeTruthy()
  return setCookie!.split(';', 1)[0]!
}

function mutationHeaders(cookie: string, idempotencyKey = randomUUID()) {
  return {
    'content-type': 'application/json',
    cookie,
    'idempotency-key': idempotencyKey,
    origin: ORIGIN,
  }
}

async function readScenarioRunId(runtime: ClinMeshSliceRuntime, cookie: string): Promise<string> {
  const response = await runtime.app.request('/api/auth/context', {
    headers: { cookie },
  })
  expect(response.status).toBe(200)
  return sessionContextSchema.parse(await response.json()).actor.scenarioRunId
}

async function createSyntheticPatient(runtime: ClinMeshSliceRuntime, registrarCookie: string, suffix: string) {
  const response = await runtime.app.request('/api/his/v1/patients', {
    method: 'POST',
    headers: mutationHeaders(registrarCookie),
    body: JSON.stringify({
      expectedVersions: {},
      input: {
        birthDate: '1986-05-12',
        gender: 'male',
        identifier: `SYN-W2-5-${suffix}`,
        name: `合成直入患者${suffix}`,
      },
    }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  return createPatientResponseSchema.parse(await response.json()).data.patient
}

async function readRegistrationCatalogDefaults(runtime: ClinMeshSliceRuntime, registrarCookie: string) {
  const response = await runtime.app.request('/api/his/v1/catalogs/registration', {
    headers: { cookie: registrarCookie },
  })
  expect(response.status).toBe(200)
  const catalog = registrationCatalogSchema.parse(await response.json())
  return {
    departmentId: catalog.departments[0]!.id,
    locationId: catalog.locations[0]!.id,
    visitDate: catalog.virtualDate,
    visitTypeId: catalog.visitTypes[0]!.id,
  }
}

async function directIntakeViaHttp(
  runtime: ClinMeshSliceRuntime,
  cookie: string,
  input: {
    patientId: string
    patientVersion?: string
    departmentId: string
    locationId: string
    visitTypeId?: string
    visitDate?: string
    intakeSource?: 'direct-intake' | 'external-sync' | 'return-window'
    initialStatus?: 'awaiting-doctor' | 'first-visit'
    targetPractitionerRoleId?: string
  },
) {
  return await runtime.app.request('/api/his/v1/outpatient/cases/actions/direct-intake', {
    method: 'POST',
    headers: mutationHeaders(cookie),
    body: JSON.stringify({
      expectedVersions: { [`Patient/${input.patientId}`]: input.patientVersion ?? '1' },
      input: {
        departmentId: input.departmentId,
        locationId: input.locationId,
        patientId: input.patientId,
        ...(input.visitTypeId === undefined ? {} : { visitTypeId: input.visitTypeId }),
        ...(input.visitDate === undefined ? {} : { visitDate: input.visitDate }),
        ...(input.intakeSource === undefined ? {} : { intakeSource: input.intakeSource }),
        ...(input.initialStatus === undefined ? {} : { initialStatus: input.initialStatus }),
        ...(input.targetPractitionerRoleId === undefined ? {} : { targetPractitionerRoleId: input.targetPractitionerRoleId }),
      },
    }),
  })
}

async function draftAndIssueEcg(
  runtime: ClinMeshSliceRuntime,
  doctorCookie: string,
  encounterId: string,
  encounterVersion: string,
) {
  const expectedVersions = { [`Encounter/${encounterId}`]: encounterVersion }
  const draftRes = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/examination-request/draft`, {
    method: 'PUT',
    headers: mutationHeaders(doctorCookie),
    body: JSON.stringify({
      expectedVersions,
      input: {
        expectedDraftVersion: 0,
        indication: '活动后心悸，评估心电图基线节律',
        serviceId: 'examination-ecg-12-lead',
      },
    }),
  })
  expect(draftRes.status, await draftRes.clone().text()).toBe(200)
  const draft = examinationRequestDraftResponseSchema.parse(await draftRes.json()).data

  const issueRes = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/examination-request/actions/issue`, {
    method: 'POST',
    headers: mutationHeaders(doctorCookie),
    body: JSON.stringify({
      expectedVersions,
      input: { expectedDraftVersion: draft.draftVersion },
    }),
  })
  expect(issueRes.status, await issueRes.clone().text()).toBe(200)
  return issueExaminationRequestResponseSchema.parse(await issueRes.json()).data.request
}

function syntheticNormalEcgResult(): ExaminationResult {
  return {
    content: {
      conclusion: '窦性心律，心室率 72 次/分，常规 12 导联心电图未见明显异常。',
      results: [
        {
          code: 'rhythm',
          display: '心律',
          interpretation: 'normal',
          referenceRange: { text: '窦性心律' },
          source: 'adult-reference-baseline',
          value: '窦性心律',
        },
        {
          code: 'ventricular-rate',
          display: '心室率',
          interpretation: 'normal',
          referenceRange: { high: 100, low: 60, text: '60-100 /min' },
          source: 'adult-reference-baseline',
          unit: { code: '/min', display: '/min', system: 'http://unitsofmeasure.org' },
          value: 72,
        },
      ],
    },
  }
}

function countRows(runtime: ClinMeshSliceRuntime, sql: string, ...params: unknown[]): number {
  const row = z.object({ count: z.number().int().nonnegative() }).parse(
    runtime.database.driver.prepare(sql).get(...params),
  )
  return row.count
}

function countFhirChargeItems(runtime: ClinMeshSliceRuntime): number {
  return countRows(
    runtime,
    `SELECT COUNT(*) AS count FROM fhir_resource WHERE workspace_id = ? AND epoch = ? AND resource_type = 'ChargeItem'`,
    WORKSPACE_ID,
    EPOCH,
  )
}

async function provisionSecondDoctor(runtime: ClinMeshSliceRuntime): Promise<{
  cookie: string
  practitionerRoleId: string
}> {
  const practitionerRoleId = 'practitioner-role-direct-intake-doc-2'
  const practitionerId = 'practitioner-direct-intake-doc-2'
  const scope = { workspaceId: WORKSPACE_ID, epoch: EPOCH }
  runtime.fhir.create(scope, {
    resourceType: 'Practitioner',
    id: practitionerId,
    active: true,
    name: [{ text: '合成目标责任医生乙' }],
  })
  runtime.fhir.create(scope, {
    resourceType: 'PractitionerRole',
    id: practitionerRoleId,
    active: true,
    practitioner: { reference: `Practitioner/${practitionerId}` },
    organization: { reference: 'Organization/organization-clinmesh' },
    code: [{ text: 'outpatient-doctor' }],
    location: [{ reference: 'Location/location-outpatient-doctor' }],
  })
  runtime.database.driver.prepare(`
    INSERT INTO practitioner_role_binding (
      workspace_id, practitioner_role_id, practitioner_id, role_code,
      organization_id, location_id, active
    ) VALUES (?, ?, ?, 'outpatient-doctor', 'organization-clinmesh', 'location-outpatient-doctor', 1)
  `).run(WORKSPACE_ID, practitionerRoleId, practitionerId)
  runtime.database.driver.prepare(`
    INSERT INTO membership_practitioner_role (
      membership_id, workspace_id, practitioner_role_id
    ) VALUES ('membership-administrator', ?, ?)
  `).run(WORKSPACE_ID, practitionerRoleId)

  const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
  const selectRes = await runtime.app.request('/api/auth/role', {
    method: 'POST',
    headers: mutationHeaders(adminCookie),
    body: JSON.stringify({ practitionerRoleId }),
  })
  expect(selectRes.status).toBe(200)
  return { cookie: adminCookie, practitionerRoleId }
}

describe('Preview W2-5: 收费门禁策略、门诊直入接诊与 13 项硬锁拔除 (#750)', () => {
  it('按范围与配置决定收费门禁策略，与世界模式（sandbox / live）完全正交', () => {
    // 全院范围（收费模块开启）：遵循 configured policy，与世界无关
    expect(resolveEffectivePaymentGatePolicy({ capabilityScope: 'full-hospital', paymentGatePolicy: 'required' })).toBe('required')
    expect(resolveEffectivePaymentGatePolicy({ capabilityScope: 'full-hospital', paymentGatePolicy: 'external' })).toBe('external')
    expect(resolveEffectivePaymentGatePolicy({ capabilityScope: 'full-hospital', paymentGatePolicy: 'waived' })).toBe('waived')

    // 专科轻切面：无内置缴费状态（waived 保持 waived，其余生效为 external）
    expect(resolveEffectivePaymentGatePolicy({ capabilityScope: 'specialist-lite', paymentGatePolicy: 'required' })).toBe('external')
    expect(resolveEffectivePaymentGatePolicy({ capabilityScope: 'specialist-lite', paymentGatePolicy: 'external' })).toBe('external')
    expect(resolveEffectivePaymentGatePolicy({ capabilityScope: 'specialist-lite', paymentGatePolicy: 'waived' })).toBe('waived')

    // 内置缴费状态仅存于全院范围 + 收费模块启用 + required
    expect(hasBuiltInLocalPaymentState({
      billingEnabled: true,
      capabilityScope: 'full-hospital',
      paymentGatePolicy: 'required',
    })).toBe(true)
    expect(hasBuiltInLocalPaymentState({
      billingEnabled: true,
      capabilityScope: 'full-hospital',
      paymentGatePolicy: 'external',
    })).toBe(false)
    expect(hasBuiltInLocalPaymentState({
      billingEnabled: false,
      capabilityScope: 'full-hospital',
      paymentGatePolicy: 'required',
    })).toBe(false)
    expect(hasBuiltInLocalPaymentState({
      billingEnabled: true,
      capabilityScope: 'specialist-lite',
      paymentGatePolicy: 'required',
    })).toBe(false)
  })

  it('迁移 0140 在新建库、旧库升级与备份恢复三路径下 canonicalStateHash 确定一致，且强制 CHECK 与外键完整', async () => {
    const dir = await makeTempDir('clinmesh-w2-5-migration-0140-')
    const fixedTimestamp = '2026-12-09T09:00:00.000Z'

    const seedPre0140State = (database: ReturnType<typeof openClinMeshDatabase>) => {
      database.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000140' WHERE singleton = 1",
      ).run()
      database.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
        VALUES ('ws-0140', 'Migration 0140 Workspace', 'epoch-1', 1, ?)
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at)
        VALUES ('ws-0140', 'epoch-1', 'active', 'scenario-0140', ?)
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
        VALUES ('ws-0140', 'epoch-1', 'run-0140', 'scenario-0140', 'active', ?)
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO scenario_epoch_state (
          workspace_id, epoch, scenario_run_id, scenario_id, deterministic_seed,
          virtual_time, clock_revision, initial_state_hash
        ) VALUES ('ws-0140', 'epoch-1', 'run-0140', 'scenario-0140', 140, ?, 1, ?)
      `).run(fixedTimestamp, 'b'.repeat(64))
      database.driver.prepare(`
        INSERT INTO outpatient_catalog (
          workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen, version, active, config_json
        ) VALUES
          ('ws-0140', 'epoch-1', 'dept-0140', 'department', 'GM', '全科门诊', 'General Medicine', 0, 1, 1, '{}'),
          ('ws-0140', 'epoch-1', 'vt-0140', 'visit-type', 'ORD', '普通号', 'Ordinary Visit', 1500, 1, 1, '{}')
      `).run()
      database.driver.prepare(`
        INSERT INTO outpatient_case (
          workspace_id, epoch, case_id, scenario_run_id, patient_id, registration_id, encounter_id,
          account_id, department_id, location_id, initial_task_id, status, arrived_at, updated_at
        ) VALUES (
          'ws-0140', 'epoch-1', 'case-0140', 'run-0140', 'patient-0140', 'reg-0140', 'enc-0140',
          'acct-0140', 'dept-0140', 'loc-0140', 'task-0140', 'first-visit', ?, ?
        )
      `).run(fixedTimestamp, fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO registration (
          workspace_id, epoch, registration_id, case_id, registration_number,
          patient_id, encounter_id, visit_type_id, visit_date, status, created_at
        ) VALUES (
          'ws-0140', 'epoch-1', 'reg-0140', 'case-0140', 'CM-OP-20261209-000001',
          'patient-0140', 'enc-0140', 'vt-0140', '2026-12-09', 'registered', ?
        )
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO charge_record (
          workspace_id, epoch, charge_id, case_id, account_id, charge_item_id,
          category, source_reference, description_zh, description_en,
          quantity, unit_price_fen, total_fen, status, created_at
        ) VALUES (
          'ws-0140', 'epoch-1', 'chg-0140', 'case-0140', 'acct-0140', 'ci-0140',
          'examination', 'ServiceRequest/sr-0140', '常规十二导联心电图', '12-Lead ECG',
          1, 3000, 3000, 'billable', ?
        )
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO clinical_request_context (
          workspace_id, epoch, case_id, outpatient_case_id, patient_id, encounter_id
        ) VALUES ('ws-0140', 'epoch-1', 'case-0140', 'case-0140', 'patient-0140', 'enc-0140')
      `).run()
      database.driver.prepare(`
        INSERT INTO laboratory_request (
          workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id,
          reference_json, service_snapshot_json, indication_code,
          service_request_id, execution_task_id, status, version, authored_by, authored_at
        ) VALUES (
          'ws-0140', 'epoch-1', 'req-prepaid-0140', 'case-0140', 'examination', 'examination-ecg-12-lead',
          NULL, '{}', 'chest-pain',
          'sr-0140', 'task-exec-0140', 'issued', 1, 'actor-outpatient-doctor', ?
        )
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO outpatient_investigation_billing (
          workspace_id, epoch, request_id, case_id, payment_policy,
          charge_item_id, price_json, released_at, release_json
        ) VALUES (
          'ws-0140', 'epoch-1', 'req-prepaid-0140', 'case-0140', 'prepaid-v1',
          'ci-0140', '{"priceFen":3000}', NULL, NULL
        )
      `).run()
      database.driver.prepare(`
        INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
        VALUES
          ('ws-0140', 'actor-system-background', 'system', 'active', ?),
          ('ws-0140', 'actor-clinician-assistant', 'agent', 'active', ?)
        ON CONFLICT (workspace_id, actor_id) DO NOTHING
      `).run(fixedTimestamp, fixedTimestamp)
      if (database.driver.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'care_team_assignment'",
      ).get() !== undefined) {
        database.driver.prepare(`
          INSERT INTO care_team_assignment (
            workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
            team_role, organization_id, location_id, practitioner_role_id,
            status, readonly_until, source_kind, source_reference,
            transferred_from_practitioner_role_id, assigned_by_actor_id, assigned_at, ended_at
          ) VALUES (
            'ws-0140', 'epoch-1', 'cta-backfill-op-pool-case-0140', 'patient-0140', 'outpatient', 'case-0140',
            'unit-pool', 'dept-0140', NULL, NULL,
            'active', NULL, 'registration', 'Registration/reg-0140',
            NULL, 'actor-system-background', ?, NULL
          )
        `).run(fixedTimestamp)
      }
    }

    const preDir = join(dir, 'pre-0140')
    await mkdir(preDir)
    const preFiles = (await readdir(DRIZZLE_DIR))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < TARGET_MIGRATION)
      .toSorted()
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(preDir, file))))

    // 路径 1：新建库
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
    closeFns.push(() => { if (freshDb.driver.open) freshDb.close() })
    const freshResult = applyMigrations(freshDb)
    expect(freshResult.applied).toContain(TARGET_MIGRATION)
    expect(freshResult.schemaVersion).toBe(expectedSchemaVersion())
    seedPre0140State(freshDb)
    // 新库在迁移之后才创建工作区，旧库则由 0169 回填。
    for (const actorId of ['actor-previsit-intake-system', 'system:followup', 'system:patient-channel']) {
      freshDb.driver.prepare(`
        INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
        VALUES ('ws-0140', ?, 'system', 'active', ?)
      `).run(actorId, fixedTimestamp)
    }
    const freshHash = canonicalStateHash(freshDb)

    // 验证 3 条外键完整保留
    const fks = foreignKeyListSchema.parse(freshDb.driver.pragma('foreign_key_list("outpatient_investigation_billing")'))
    expect(new Set(fks.map(fk => fk.table))).toEqual(new Set(['laboratory_request', 'outpatient_case', 'charge_record']))
    expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(freshDb.diagnostics().integrity).toBe('ok')

    // 验证 registration.intake_source CHECK 约束
    for (const source of ['registrar', 'direct-intake', 'external-sync', 'return-window'] as const) {
      expect(() => {
        freshDb.driver.prepare(`
          INSERT INTO registration (
            workspace_id, epoch, registration_id, case_id, registration_number,
            patient_id, encounter_id, visit_type_id, visit_date, status, intake_source, created_at
          ) VALUES (
            'ws-0140', 'epoch-1', ?, 'case-0140', ?, 'patient-0140', 'enc-0140',
            'vt-0140', '2026-12-09', 'registered', ?, ?
          )
        `).run(`reg-src-${source}`, `CM-OP-20261209-${source}`, source, fixedTimestamp)
      }).not.toThrow()
    }
    expect(() => {
      freshDb.driver.prepare(`
        INSERT INTO registration (
          workspace_id, epoch, registration_id, case_id, registration_number,
          patient_id, encounter_id, visit_type_id, visit_date, status, intake_source, created_at
        ) VALUES (
          'ws-0140', 'epoch-1', 'reg-invalid', 'case-0140', 'CM-OP-20261209-999999',
          'patient-0140', 'enc-0140', 'vt-0140', '2026-12-09', 'registered', 'bogus-source', ?
        )
      `).run(fixedTimestamp)
    }).toThrow(/CHECK/)

    // 验证 external-v1 / waived-v1 允许空收费项列且禁止非空收费项列
    for (const [reqId, catalogItemId, policy] of [
      ['req-ext-0140', 'examination-tte', 'external-v1'],
      ['req-waived-0140', 'examination-holter', 'waived-v1'],
    ] as const) {
      freshDb.driver.prepare(`
        INSERT INTO laboratory_request (
          workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id,
          reference_json, service_snapshot_json, indication_code,
          service_request_id, execution_task_id, status, version, authored_by, authored_at
        ) VALUES (
          'ws-0140', 'epoch-1', ?, 'case-0140', 'examination', ?,
          NULL, '{}', 'chest-pain',
          ?, ?, 'issued', 1, 'actor-outpatient-doctor', ?
        )
      `).run(reqId, catalogItemId, `sr-${reqId}`, `task-${reqId}`, fixedTimestamp)

      expect(() => {
        freshDb.driver.prepare(`
          INSERT INTO outpatient_investigation_billing (
            workspace_id, epoch, request_id, case_id, payment_policy,
            charge_item_id, price_json, released_at, release_json
          ) VALUES (
            'ws-0140', 'epoch-1', ?, 'case-0140', ?,
            'ci-0140', NULL, ?, '{}'
          )
        `).run(reqId, policy, fixedTimestamp)
      }).toThrow(/CHECK/)

      expect(() => {
        freshDb.driver.prepare(`
          INSERT INTO outpatient_investigation_billing (
            workspace_id, epoch, request_id, case_id, payment_policy,
            charge_item_id, price_json, released_at, release_json
          ) VALUES (
            'ws-0140', 'epoch-1', ?, 'case-0140', ?,
            NULL, '{"priceFen":3000}', ?, '{}'
          )
        `).run(reqId, policy, fixedTimestamp)
      }).toThrow(/CHECK/)

      expect(() => {
        freshDb.driver.prepare(`
          INSERT INTO outpatient_investigation_billing (
            workspace_id, epoch, request_id, case_id, payment_policy,
            charge_item_id, price_json, released_at, release_json
          ) VALUES (
            'ws-0140', 'epoch-1', ?, 'case-0140', ?,
            NULL, NULL, ?, '{"policy":"auto"}'
          )
        `).run(reqId, policy, fixedTimestamp)
      }).not.toThrow()
    }
    freshDb.close()

    // 路径 2：旧库升级（pre-0140 -> 最新）
    const legacyPath = join(dir, 'legacy.sqlite')
    const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    closeFns.push(() => { if (legacyDb.driver.open) legacyDb.close() })
    expect(applyMigrations(legacyDb, preDir).schemaVersion).toBe(preFiles.length)
    seedPre0140State(legacyDb)

    expect(applyMigrations(legacyDb)).toEqual({
      applied: [
        TARGET_MIGRATION,
        '0141_inbound-reliability-and-system-background.sql',
        '0142_external-report-receipt-and-finding-link.sql',
        '0143_launch-ticket-jti.sql',
        '0144_inbound-processed-message.sql',
        '0145_command-delegation-columns.sql',
        '0146_practitioner-role-followup-nurse.sql',
        '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql',
      ],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(legacyDb.diagnostics().foreignKeys).toBe(true)
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(legacyDb.diagnostics().integrity).toBe('ok')
    expect(
      legacyDb.driver.prepare(
        `SELECT intake_source FROM registration WHERE workspace_id = 'ws-0140' AND epoch = 'epoch-1' AND registration_id = 'reg-0140'`,
      ).get(),
    ).toEqual({ intake_source: 'registrar' })
    const upgradedHash = canonicalStateHash(legacyDb)
    expect(upgradedHash).toBe(freshHash)

    // 路径 3：备份恢复
    const backupPath = join(dir, 'backup.sqlite')
    const restoredPath = join(dir, 'restored.sqlite')
    expect(await backupDatabase(legacyDb, backupPath)).toMatchObject({
      canonicalStateHash: upgradedHash,
      integrity: 'ok',
      schemaVersion: expectedSchemaVersion(),
    })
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
    closeFns.push(() => { if (restoredDb.driver.open) restoredDb.close() })
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
    expect(canonicalStateHash(restoredDb)).toBe(upgradedHash)
  })

  it('outpatient.case.direct-intake 严格限制授权角色与系统主体、外部同步仅限系统主体，并动态绑定目标责任角色且零收费写入', async () => {
    const dir = await makeTempDir('clinmesh-w2-5-direct-intake-auth-')
    const runtime = await createClinMeshRuntime({
      ...baseRuntimeOptions(join(dir, 'slice.sqlite'), join(dir, 'data')),
      assembly: {
        capabilityScope: 'specialist-lite',
        paymentGatePolicy: 'external',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'outpatient',
          'clinical-evidence',
          'cds',
        ],
      },
    })
    closeFns.push(() => runtime.close())

    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local')
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local')
    const pharmacistCookie = await signIn(runtime, 'pharmacist@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const defaults = await readRegistrationCatalogDefaults(runtime, registrarCookie)

    const patientA = await createSyntheticPatient(runtime, registrarCookie, 'AUTH-A')

    // 越权岗位全部以 403 拒绝
    for (const [roleName, cookie] of [
      ['registrar', registrarCookie],
      ['triage-nurse', triageCookie],
      ['cashier', cashierCookie],
      ['pharmacist', pharmacistCookie],
    ] as const) {
      const denied = await directIntakeViaHttp(runtime, cookie, {
        ...defaults,
        patientId: patientA.id,
      })
      expect(denied.status, `${roleName} should be denied`).toBe(403)
    }

    // 门诊医生传 external-sync 必须被拒（仅系统主体允许）
    const doctorExternalSyncDenied = await directIntakeViaHttp(runtime, doctorCookie, {
      ...defaults,
      intakeSource: 'external-sync',
      patientId: patientA.id,
    })
    expect(doctorExternalSyncDenied.status).toBe(403)
    expect(await doctorExternalSyncDenied.json()).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // 门诊医生调用 direct-intake 成功（免挂号费、写入 clinical_request_context、初始问诊、零收费）
    const okRes = await directIntakeViaHttp(runtime, doctorCookie, {
      ...defaults,
      initialStatus: 'awaiting-doctor',
      intakeSource: 'direct-intake',
      patientId: patientA.id,
    })
    expect(okRes.status, await okRes.clone().text()).toBe(200)
    const intakeA = directIntakeResponseSchema.parse(await okRes.json()).data
    expect(intakeA.intakeSource).toBe('direct-intake')
    expect(intakeA.status).toBe('awaiting-doctor')
    expect(intakeA.consultationVersion).toBe(1)

    // 单事务工件核验：挂号表 intake_source、内核 clinical_request_context（即便 diagnostics 已关闭）、零费用表与零 ChargeItem
    expect(
      runtime.database.driver.prepare(
        `SELECT intake_source, status FROM registration WHERE workspace_id = ? AND epoch = ? AND registration_id = ?`,
      ).get(WORKSPACE_ID, EPOCH, intakeA.registrationId),
    ).toEqual({ intake_source: 'direct-intake', status: 'triaged' })
    const requestContexts = new ClinicalRequestContextRepository(runtime.database)
    expect(requestContexts.findByCaseId({ workspaceId: WORKSPACE_ID, epoch: EPOCH }, intakeA.caseId)).toMatchObject({
      case_id: intakeA.caseId,
      encounter_id: intakeA.encounterId,
      patient_id: patientA.id,
    })
    expect(countRows(runtime, `SELECT COUNT(*) AS count FROM charge_record WHERE workspace_id = ? AND epoch = ?`, WORKSPACE_ID, EPOCH)).toBe(0)
    expect(countFhirChargeItems(runtime)).toBe(0)

    // 医技系统主体 actor-lis-system 无权调用 outpatient.case.direct-intake
    const identity = runtime.resolvePort(IDENTITY_PORT)
    expect(() => identity.resolveSystemActor({
      actorId: 'actor-lis-system',
      epoch: EPOCH,
      operation: 'outpatient.case.direct-intake',
      resource: 'outpatient-case',
      scenarioRunId: 'scenario-run-demo',
      workspaceId: WORKSPACE_ID,
    })).toThrow()

    // 使用工作区预置的诊前主体，登记第二名门诊医生角色
    const scenarioRunId = await readScenarioRunId(runtime, doctorCookie)
    const secondDoctor = await provisionSecondDoctor(runtime)
    const patientB = await createSyntheticPatient(runtime, registrarCookie, 'SYS-B')

    const previsit = {
      actorId: 'actor-previsit-intake-system',
      epoch: EPOCH,
      operation: 'outpatient.case.direct-intake',
      resource: 'outpatient-case',
      scenarioRunId,
      workspaceId: WORKSPACE_ID,
    } as const
    expect(() => identity.resolveSystemActor(previsit)).toThrowError(expect.objectContaining({ code: 'PATIENT_CHANNEL_SCOPE_DENIED' }))
    expect(() => identity.resolveSystemActor({
      ...previsit, systemScope: { patientId: patientB.id, requestId: randomUUID() },
    })).toThrowError(expect.objectContaining({ code: 'PATIENT_CHANNEL_SCOPE_DENIED' }))
    const systemContext = identity.resolveSystemActor({ ...previsit, actorId: 'actor-system-background' })
    const outpatient = runtime.resolvePort(OUTPATIENT_PORT)
    const systemIntake = outpatient.directIntake({
      context: systemContext,
      expectedVersions: { [`Patient/${patientB.id}`]: '1' },
      idempotencyKey: randomUUID(),
      intake: {
        departmentId: defaults.departmentId,
        initialStatus: 'awaiting-doctor',
        intakeSource: 'external-sync',
        locationId: defaults.locationId,
        patientId: patientB.id,
        targetPractitionerRoleId: secondDoctor.practitionerRoleId,
        visitDate: defaults.visitDate,
        visitTypeId: defaults.visitTypeId,
      },
    }).data

    // 验证任务与主接诊责任均动态绑定至目标执业角色
    expect(systemIntake.intakeSource).toBe('external-sync')
    expect(systemIntake.responsiblePractitionerRoleId).toBe(secondDoctor.practitionerRoleId)
    const doctorTask = runtime.fhir.read({ workspaceId: WORKSPACE_ID, epoch: EPOCH }, 'Task', systemIntake.doctorTaskId)
    expect(doctorTask.owner).toEqual({ reference: `PractitionerRole/${secondDoctor.practitionerRoleId}` })
    expect(
      runtime.database.driver.prepare(
        `SELECT practitioner_role_id FROM outpatient_case_responsibility WHERE workspace_id = ? AND epoch = ? AND case_id = ?`,
      ).get(WORKSPACE_ID, EPOCH, systemIntake.caseId),
    ).toEqual({ practitioner_role_id: secondDoctor.practitionerRoleId })

    // 默认医生 A 尝试抢占该病例发起首诊被 403 拒绝，目标责任医生乙正常启动首诊
    const hijackRes = await runtime.app.request(
      `/api/his/v1/encounters/${systemIntake.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: mutationHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${systemIntake.encounterId}`]: systemIntake.encounterVersion,
            [`Task/${systemIntake.doctorTaskId}`]: systemIntake.doctorTaskVersion,
          },
          input: {},
        }),
      },
    )
    expect(hijackRes.status).toBe(403)

    const ownerStartRes = await runtime.app.request(
      `/api/his/v1/encounters/${systemIntake.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: mutationHeaders(secondDoctor.cookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${systemIntake.encounterId}`]: systemIntake.encounterVersion,
            [`Task/${systemIntake.doctorTaskId}`]: systemIntake.doctorTaskVersion,
          },
          input: {},
        }),
      },
    )
    expect(ownerStartRes.status, await ownerStartRes.clone().text()).toBe(200)
    expect(startVisitResponseSchema.parse(await ownerStartRes.json()).data.status).toBe('first-visit')
  })

  it('在 required（全院）、external（关收费模块 / 开收费模块）与 waived 三种收费门禁策略下跑通直入接诊 → 开单 → 报告 → 完诊闭环', async () => {
    // ── 场景 A：full-hospital + billing 开启 + required（保持既有全院预付费流程） ──
    {
      const dir = await makeTempDir('clinmesh-w2-5-policy-required-')
      const runtime = await createClinMeshRuntime({
        ...baseRuntimeOptions(join(dir, 'required.sqlite'), join(dir, 'data')),
        assembly: {
          capabilityScope: 'full-hospital',
          paymentGatePolicy: 'required',
          enabledModules: [
            'identity',
            'hospital-catalog',
            'data-governance',
            'outpatient',
            'diagnostics',
            'pharmacy',
            'billing',
            'clinical-evidence',
            'cds',
          ],
          externalPorts: [
            {
              token: BILLING_SIMULATOR_PORT,
              implementation: { readPaymentSimulatorRule: () => 'success' as const },
              providerModuleId: 'external-payment-channel-stub',
            },
          ],
        },
      })
      closeFns.push(() => runtime.close())

      const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
      const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local')
      const defaults = await readRegistrationCatalogDefaults(runtime, registrarCookie)
      const patient = await createSyntheticPatient(runtime, registrarCookie, 'REQ-1')

      const intakeRes = await directIntakeViaHttp(runtime, doctorCookie, {
        ...defaults,
        initialStatus: 'first-visit',
        intakeSource: 'direct-intake',
        patientId: patient.id,
      })
      expect(intakeRes.status, await intakeRes.clone().text()).toBe(200)
      const intake = directIntakeResponseSchema.parse(await intakeRes.json()).data

      const prereq = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, intake.caseId)
      const issued = await draftAndIssueEcg(runtime, doctorCookie, intake.encounterId, prereq.encounterVersion)
      expect(issued.billing).toMatchObject({
        status: 'pending',
        price: { priceFen: 3000 },
      })
      expect(
        runtime.database.driver.prepare(
          `SELECT payment_policy, charge_item_id FROM outpatient_investigation_billing WHERE workspace_id = ? AND epoch = ? AND request_id = ?`,
        ).get(WORKSPACE_ID, EPOCH, issued.id),
      ).toEqual({
        payment_policy: 'prepaid-v1',
        charge_item_id: issued.billing!.chargeItemId,
      })

      // 未缴费时 RIS 不得受理
      const scenarioRunId = await readScenarioRunId(runtime, doctorCookie)
      const identity = runtime.resolvePort(IDENTITY_PORT)
      const diagnostics = runtime.resolvePort(DIAGNOSTICS_PORT)
      const risAcceptActor = identity.resolveSystemActor({
        actorId: 'actor-ris-system',
        epoch: EPOCH,
        operation: 'examination-request.accept',
        resource: 'examination-request',
        scenarioRunId,
        workspaceId: WORKSPACE_ID,
      })
      expect(() => diagnostics.acceptExaminationRequest({
        context: risAcceptActor,
        eventId: randomUUID(),
        requestId: issued.id,
      })).toThrow(/未收齐费用|尚未收齐/)

      // 准备门诊处方目录项使 confirm-none / 独立用药结论生效
      runtime.database.driver.prepare(`
        INSERT OR IGNORE INTO outpatient_catalog (
          workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen, version, active, config_json
        ) VALUES (
          ?, ?, 'medication-acetaminophen', 'medication', 'ACETAMINOPHEN', '对乙酰氨基酚片', 'Acetaminophen tablets',
          120, 1, 1,
          '{"dose":"0.5 g","frequency":"PRN","defaultRouteCode":"PO","allowedRouteCodes":["PO"],"allowedDoseTexts":["0.5 g"],"allowedFrequencyCodes":["PRN"],"allowedCombinationIds":[],"allowedCourseDays":[3,5],"allowedDiagnosisCatalogItemIds":["diagnosis-influenza"],"allowedQuantities":[1,2],"defaultCourseDays":3,"defaultQuantity":1,"insuranceCoverage":{"included":true,"priorSelfPayBps":0}}'
        )
      `).run(WORKSPACE_ID, EPOCH)

      // 收费员收款 -> 放行并入队
      const billRes = await runtime.app.request(`/api/his/v1/billing/cases/${intake.caseId}`, {
        headers: { cookie: cashierCookie },
      })
      expect(billRes.status).toBe(200)
      const bill = billingCaseSchema.parse(await billRes.json())
      const charge = bill.charges.find(item => item.chargeItemId === issued.billing!.chargeItemId)!
      expect(charge).toBeDefined()

      const previewRes = await runtime.app.request('/api/his/v1/payments/actions/preview', {
        method: 'POST',
        headers: mutationHeaders(cashierCookie),
        body: JSON.stringify({
          expectedVersions: { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) },
          input: {
            caseId: intake.caseId,
            category: 'examination',
            chargeItemId: charge.chargeItemId,
            simulatorRule: 'success',
          },
        }),
      })
      expect(previewRes.status, await previewRes.clone().text()).toBe(200)
      const preview = paymentPreviewResponseSchema.parse(await previewRes.json()).data

      const confirmRes = await runtime.app.request(`/api/his/v1/payments/${preview.previewId}/actions/confirm`, {
        method: 'POST',
        headers: mutationHeaders(cashierCookie),
        body: JSON.stringify({
          expectedVersions: { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) },
          input: { commitToken: preview.commitToken },
        }),
      })
      expect(confirmRes.status, await confirmRes.clone().text()).toBe(200)
      expect(paymentResponseSchema.parse(await confirmRes.json()).data.outcome).toBe('success')

      // Outbox 消费 accept -> start
      await runtime.dispatchPending()
      const risReportActor = identity.resolveSystemActor({
        actorId: 'actor-ris-system',
        epoch: EPOCH,
        operation: 'examination-request.report',
        resource: 'examination-request',
        scenarioRunId,
        workspaceId: WORKSPACE_ID,
      })
      diagnostics.reportExaminationRequest({
        context: risReportActor,
        eventId: randomUUID(),
        requestId: issued.id,
        result: syntheticNormalEcgResult(),
      })

      // 医生确认已阅 + 确认无需用药 + 完诊
      const detailRes = await runtime.app.request(`/api/his/v1/doctor/cases/${intake.caseId}`, {
        headers: { cookie: doctorCookie },
      })
      const detail = doctorCaseDetailSchema.parse(await detailRes.json())
      const reported = detail.examinationRequests!.requests[0]!
      expect(reported.status).toBe('reported')
      expect(reported.billing?.status).toBe('paid')

      const ackRes = await runtime.app.request(
        `/api/his/v1/examination-requests/${reported.id}/reports/${reported.report!.diagnosticReportId}/actions/acknowledge`,
        {
          method: 'POST',
          headers: mutationHeaders(doctorCookie),
          body: JSON.stringify({
            expectedVersions: { [`DiagnosticReport/${reported.report!.diagnosticReportId}`]: reported.report!.diagnosticReportVersion },
            input: { expectedRequestVersion: reported.version },
          }),
        },
      )
      expect(ackRes.status, await ackRes.clone().text()).toBe(200)
      expect(acknowledgeExaminationReportResponseSchema.parse(await ackRes.json()).data.status).toBe('acknowledged')

      const noMedRes = await runtime.app.request(
        `/api/his/v1/encounters/${intake.encounterId}/medication-conclusion/actions/confirm-no-medication`,
        {
          method: 'POST',
          headers: mutationHeaders(doctorCookie),
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${detail.encounter.id}`]: detail.encounter.versionId },
            input: { expectedDraftVersion: 0 },
          }),
        },
      )
      expect(noMedRes.status, await noMedRes.clone().text()).toBe(200)
      confirmNoMedicationResponseSchema.parse(await noMedRes.json())

      const freshDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
        `/api/his/v1/doctor/cases/${intake.caseId}`,
        { headers: { cookie: doctorCookie } },
      )).json())
      const completeRes = await runtime.app.request(`/api/his/v1/encounters/${intake.encounterId}/actions/complete`, {
        method: 'POST',
        headers: mutationHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${intake.encounterId}`]: freshDetail.encounter.versionId },
          input: {},
        }),
      })
      expect(completeRes.status, await completeRes.clone().text()).toBe(200)
      expect(encounterCompletionResponseSchema.parse(await completeRes.json()).data.status).toBe('completed')
    }

    // ── 场景 B：specialist-lite + billing 关闭 + external（零收费表写入、无内置缴费状态、关闭药房仍可完诊） ──
    for (const policy of ['external', 'waived'] as const) {
      const dir = await makeTempDir(`clinmesh-w2-5-nobilling-${policy}-`)
      const runtime = await createClinMeshRuntime({
        ...baseRuntimeOptions(join(dir, `${policy}.sqlite`), join(dir, 'data')),
        assembly: {
          capabilityScope: 'specialist-lite',
          paymentGatePolicy: policy,
          enabledModules: [
            'identity',
            'hospital-catalog',
            'data-governance',
            'outpatient',
            'diagnostics',
            'clinical-evidence',
          'cds',
          ],
        },
      })
      closeFns.push(() => runtime.close())

      const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
      const defaults = await readRegistrationCatalogDefaults(runtime, registrarCookie)
      const patient = await createSyntheticPatient(runtime, registrarCookie, `NOBILL-${policy}`)

      const intakeRes = await directIntakeViaHttp(runtime, doctorCookie, {
        ...defaults,
        initialStatus: 'first-visit',
        intakeSource: 'return-window',
        patientId: patient.id,
      })
      expect(intakeRes.status, await intakeRes.clone().text()).toBe(200)
      const intake = directIntakeResponseSchema.parse(await intakeRes.json()).data

      const prereq = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, intake.caseId)
      const issued = await draftAndIssueEcg(runtime, doctorCookie, intake.encounterId, prereq.encounterVersion)
      expect(issued.billing).toBeUndefined()

      // 严格核验：全程零收费表写入、零门诊检查计费表写入、零 ChargeItem
      expect(countRows(runtime, `SELECT COUNT(*) AS count FROM charge_record WHERE workspace_id = ? AND epoch = ?`, WORKSPACE_ID, EPOCH)).toBe(0)
      expect(countRows(runtime, `SELECT COUNT(*) AS count FROM outpatient_investigation_billing WHERE workspace_id = ? AND epoch = ?`, WORKSPACE_ID, EPOCH)).toBe(0)
      expect(countFhirChargeItems(runtime)).toBe(0)

      // Outbox 自动完成 accept -> start（无需本地缴费）
      await runtime.dispatchPending()
      const scenarioRunId = await readScenarioRunId(runtime, doctorCookie)
      const identity = runtime.resolvePort(IDENTITY_PORT)
      const diagnostics = runtime.resolvePort(DIAGNOSTICS_PORT)
      diagnostics.reportExaminationRequest({
        context: identity.resolveSystemActor({
          actorId: 'actor-ris-system',
          epoch: EPOCH,
          operation: 'examination-request.report',
          resource: 'examination-request',
          scenarioRunId,
          workspaceId: WORKSPACE_ID,
        }),
        eventId: randomUUID(),
        requestId: issued.id,
        result: syntheticNormalEcgResult(),
      })

      const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
        `/api/his/v1/doctor/cases/${intake.caseId}`,
        { headers: { cookie: doctorCookie } },
      )).json())
      const reported = detail.examinationRequests!.requests[0]!
      expect(reported.status).toBe('reported')
      expect(reported.billing).toBeUndefined()

      // 报告未阅时不可完诊
      const blockedPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${intake.encounterId}/completion`,
        { headers: { cookie: doctorCookie } },
      )).json())
      expect(blockedPreview.canComplete).toBe(false)
      expect(blockedPreview.items.find(item => item.code === 'required-reports-acknowledged')?.status).toBe('incomplete')

      // 医生确认已阅报告 -> 关闭药房模块下用药结论端口直接通过，完诊成功！
      const ackRes = await runtime.app.request(
        `/api/his/v1/examination-requests/${reported.id}/reports/${reported.report!.diagnosticReportId}/actions/acknowledge`,
        {
          method: 'POST',
          headers: mutationHeaders(doctorCookie),
          body: JSON.stringify({
            expectedVersions: { [`DiagnosticReport/${reported.report!.diagnosticReportId}`]: reported.report!.diagnosticReportVersion },
            input: { expectedRequestVersion: reported.version },
          }),
        },
      )
      expect(ackRes.status, await ackRes.clone().text()).toBe(200)

      const readyPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${intake.encounterId}/completion`,
        { headers: { cookie: doctorCookie } },
      )).json())
      expect(readyPreview.canComplete).toBe(true)
      expect(readyPreview.items.find(item => item.code === 'medication-conclusion-recorded')?.status).toBe('complete')

      const completeRes = await runtime.app.request(`/api/his/v1/encounters/${intake.encounterId}/actions/complete`, {
        method: 'POST',
        headers: mutationHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${intake.encounterId}`]: readyPreview.encounterVersion },
          input: {},
        }),
      })
      expect(completeRes.status, await completeRes.clone().text()).toBe(200)
      expect(encounterCompletionResponseSchema.parse(await completeRes.json()).data.status).toBe('completed')

      // 闭环结束后仍保持零收费写入
      expect(countRows(runtime, `SELECT COUNT(*) AS count FROM charge_record WHERE workspace_id = ? AND epoch = ?`, WORKSPACE_ID, EPOCH)).toBe(0)
      expect(countRows(runtime, `SELECT COUNT(*) AS count FROM outpatient_investigation_billing WHERE workspace_id = ? AND epoch = ?`, WORKSPACE_ID, EPOCH)).toBe(0)
      expect(countFhirChargeItems(runtime)).toBe(0)
    }

    // ── 场景 C：billing 启用 + external / waived（由 billing 写无收费项放行记录，零 ChargeItem，无内置缴费状态） ──
    for (const [policy, expectedDbPolicy] of [
      ['external', 'external-v1'],
      ['waived', 'waived-v1'],
    ] as const) {
      const dir = await makeTempDir(`clinmesh-w2-5-withbilling-${policy}-`)
      const runtime = await createClinMeshRuntime({
        ...baseRuntimeOptions(join(dir, `${policy}-billed.sqlite`), join(dir, 'data')),
        assembly: {
          capabilityScope: 'full-hospital',
          paymentGatePolicy: policy,
          enabledModules: [
            'identity',
            'hospital-catalog',
            'data-governance',
            'outpatient',
            'diagnostics',
            'billing',
            'clinical-evidence',
          'cds',
          ],
        },
      })
      closeFns.push(() => runtime.close())

      const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
      const defaults = await readRegistrationCatalogDefaults(runtime, registrarCookie)
      const patient = await createSyntheticPatient(runtime, registrarCookie, `BILL-${policy}`)

      const intakeRes = await directIntakeViaHttp(runtime, doctorCookie, {
        ...defaults,
        initialStatus: 'first-visit',
        intakeSource: 'direct-intake',
        patientId: patient.id,
      })
      expect(intakeRes.status).toBe(200)
      const intake = directIntakeResponseSchema.parse(await intakeRes.json()).data
      const prereq = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, intake.caseId)
      const issued = await draftAndIssueEcg(runtime, doctorCookie, intake.encounterId, prereq.encounterVersion)
      expect(issued.billing).toBeUndefined()

      // billing 写入无收费项放行记录，但 charge_record 与 FHIR ChargeItem 均为 0
      const billingRow = runtime.database.driver.prepare(`
        SELECT payment_policy, charge_item_id, price_json, released_at
        FROM outpatient_investigation_billing
        WHERE workspace_id = ? AND epoch = ? AND request_id = ?
      `).get(WORKSPACE_ID, EPOCH, issued.id) as {
        payment_policy: string
        charge_item_id: string | null
        price_json: string | null
        released_at: string | null
      }
      expect(billingRow.payment_policy).toBe(expectedDbPolicy)
      expect(billingRow.charge_item_id).toBeNull()
      expect(billingRow.price_json).toBeNull()
      expect(billingRow.released_at).toBeTruthy()
      expect(countRows(runtime, `SELECT COUNT(*) AS count FROM charge_record WHERE workspace_id = ? AND epoch = ?`, WORKSPACE_ID, EPOCH)).toBe(0)
      expect(countFhirChargeItems(runtime)).toBe(0)

      await runtime.dispatchPending()
      const scenarioRunId = await readScenarioRunId(runtime, doctorCookie)
      const identity = runtime.resolvePort(IDENTITY_PORT)
      runtime.resolvePort(DIAGNOSTICS_PORT).reportExaminationRequest({
        context: identity.resolveSystemActor({
          actorId: 'actor-ris-system',
          epoch: EPOCH,
          operation: 'examination-request.report',
          resource: 'examination-request',
          scenarioRunId,
          workspaceId: WORKSPACE_ID,
        }),
        eventId: randomUUID(),
        requestId: issued.id,
        result: syntheticNormalEcgResult(),
      })

      const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
        `/api/his/v1/doctor/cases/${intake.caseId}`,
        { headers: { cookie: doctorCookie } },
      )).json())
      const reported = detail.examinationRequests!.requests[0]!
      expect(reported.status).toBe('reported')
      expect(reported.billing).toBeUndefined()

      const ackRes = await runtime.app.request(
        `/api/his/v1/examination-requests/${reported.id}/reports/${reported.report!.diagnosticReportId}/actions/acknowledge`,
        {
          method: 'POST',
          headers: mutationHeaders(doctorCookie),
          body: JSON.stringify({
            expectedVersions: { [`DiagnosticReport/${reported.report!.diagnosticReportId}`]: reported.report!.diagnosticReportVersion },
            input: { expectedRequestVersion: reported.version },
          }),
        },
      )
      expect(ackRes.status).toBe(200)

      const completeRes = await runtime.app.request(`/api/his/v1/encounters/${intake.encounterId}/actions/complete`, {
        method: 'POST',
        headers: mutationHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${intake.encounterId}`]: detail.encounter.versionId },
          input: {},
        }),
      })
      expect(completeRes.status, await completeRes.clone().text()).toBe(200)
    }
  })

  it('收费模块关闭时通过外部 payment-gate-policy 窄端口按默认拒绝/外部放行控制医技执行，且支持无收费下药房直发已签处方', async () => {
    const dir = await makeTempDir('clinmesh-w2-5-ext-gate-and-pharmacy-')
    let gateDecision: 'block' | 'pass' = 'block'
    const externalPaymentGateAdapter: PaymentGatePolicyPort = {
      portKey: 'payment-gate-policy',
      provider: 'external-adapter',
      async evaluatePaymentGate() {
        return {
          status: 'ready',
          provider: 'external-adapter',
          data: {
            gateDecision,
            paymentStatus: gateDecision === 'pass' ? 'not-applicable' : 'unpaid',
            policy: gateDecision === 'pass' ? 'external' : 'required',
            reasonZh: gateDecision === 'pass' ? '外部医院收费系统确认放行' : '外部医院收费系统暂未放行',
            requiresLocalPayment: false,
          },
        }
      },
    }
    const externalBindings: ExternalAdapterBinding[] = [{
      token: PAYMENT_GATE_POLICY_PORT,
      implementation: externalPaymentGateAdapter,
      providerModuleId: 'external',
    }]

    const runtime = await createClinMeshRuntime({
      ...baseRuntimeOptions(join(dir, 'ext-gate.sqlite'), join(dir, 'data')),
      assembly: {
        capabilityScope: 'full-hospital',
        paymentGatePolicy: 'external',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'outpatient',
          'diagnostics',
          'pharmacy',
          'clinical-evidence',
          'cds',
        ],
        externalPorts: externalBindings,
      },
    })
    closeFns.push(() => runtime.close())

    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const pharmacistCookie = await signIn(runtime, 'pharmacist@demo.clinmesh.local')
    const defaults = await readRegistrationCatalogDefaults(runtime, registrarCookie)
    const patient = await createSyntheticPatient(runtime, registrarCookie, 'EXT-GATE')

    const intake = directIntakeResponseSchema.parse(await (await directIntakeViaHttp(runtime, doctorCookie, {
      ...defaults,
      initialStatus: 'first-visit',
      intakeSource: 'direct-intake',
      patientId: patient.id,
    })).json()).data

    const prereq = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, intake.caseId)

    // 1) 外部适配器返回 block -> 开立后停在 issued，不自动受理，直接调用 accept 也按 fail-closed 拒绝
    const issued = await draftAndIssueEcg(runtime, doctorCookie, intake.encounterId, prereq.encounterVersion)
    expect(issued.status).toBe('issued')
    expect(issued.billing).toBeUndefined()
    await runtime.dispatchPending()
    const stillIssued = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${intake.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(stillIssued.examinationRequests!.requests[0]!.status).toBe('issued')

    const scenarioRunId = await readScenarioRunId(runtime, doctorCookie)
    const identity = runtime.resolvePort(IDENTITY_PORT)
    const diagnostics = runtime.resolvePort(DIAGNOSTICS_PORT)
    expect(() => diagnostics.acceptExaminationRequest({
      context: identity.resolveSystemActor({
        actorId: 'actor-ris-system',
        epoch: EPOCH,
        operation: 'examination-request.accept',
        resource: 'examination-request',
        scenarioRunId,
        workspaceId: WORKSPACE_ID,
      }),
      eventId: randomUUID(),
      requestId: issued.id,
    })).toThrow()

    // 2) 切换外部适配器为 pass -> 走 outbox 放行、签发报告并已阅
    gateDecision = 'pass'
    runtime.database.driver.prepare(`
      INSERT INTO outbox_event (
        workspace_id, epoch, event_id, scenario_run_id, kind, dedup_key, payload_json,
        payload_hash, status, attempt, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'examination.accept-request', ?, ?, ?, 'queued', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `).run(
      WORKSPACE_ID,
      EPOCH,
      randomUUID(),
      scenarioRunId,
      `ext-pass-accept:${issued.id}`,
      JSON.stringify({ requestId: issued.id }),
      'c'.repeat(64),
    )
    await runtime.dispatchPending()
    diagnostics.reportExaminationRequest({
      context: identity.resolveSystemActor({
        actorId: 'actor-ris-system',
        epoch: EPOCH,
        operation: 'examination-request.report',
        resource: 'examination-request',
        scenarioRunId,
        workspaceId: WORKSPACE_ID,
      }),
      eventId: randomUUID(),
      requestId: issued.id,
      result: syntheticNormalEcgResult(),
    })

    const detailAfterReport = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${intake.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const reported = detailAfterReport.examinationRequests!.requests[0]!
    expect(reported.status).toBe('reported')
    expect((await runtime.app.request(
      `/api/his/v1/examination-requests/${reported.id}/reports/${reported.report!.diagnosticReportId}/actions/acknowledge`,
      {
        method: 'POST',
        headers: mutationHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`DiagnosticReport/${reported.report!.diagnosticReportId}`]: reported.report!.diagnosticReportVersion },
          input: { expectedRequestVersion: reported.version },
        }),
      },
    )).status).toBe(200)

    // 3) 收费关闭但药房开启：签发本院药房处方不写收费表，完诊后药师可直接审方
    runtime.database.driver.prepare(`
      INSERT OR IGNORE INTO outpatient_catalog (
        workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen, version, active, config_json
      ) VALUES (
        ?, ?, 'medication-acetaminophen', 'medication', 'ACETAMINOPHEN', '对乙酰氨基酚片', 'Acetaminophen tablets',
        120, 1, 1,
        '{"dose":"0.5 g","frequency":"PRN","defaultRouteCode":"PO","allowedRouteCodes":["PO"],"allowedDoseTexts":["0.5 g"],"allowedFrequencyCodes":["PRN"],"allowedCombinationIds":[],"allowedCourseDays":[3,5],"allowedDiagnosisCatalogItemIds":["diagnosis-influenza"],"allowedQuantities":[1,2],"defaultCourseDays":3,"defaultQuantity":1,"insuranceCoverage":{"included":true,"priorSelfPayBps":0}}'
      )
    `).run(WORKSPACE_ID, EPOCH)
    const clinicalCatalogRes = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: doctorCookie },
    })
    expect(clinicalCatalogRes.status).toBe(200)
    const catalogJson = (await clinicalCatalogRes.json()) as {
      medications: Array<{
        id: string
        defaultRouteCode?: string
        allowedDoseTexts?: string[]
        allowedFrequencyCodes?: string[]
      }>
    }
    const med = catalogJson.medications.find(item => item.id === 'medication-acetaminophen') ?? catalogJson.medications[0]!
    const rxDraftRes = await runtime.app.request(`/api/his/v1/encounters/${intake.encounterId}/prescription/draft`, {
      method: 'PUT',
      headers: mutationHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${intake.encounterId}`]: detailAfterReport.encounter.versionId },
        input: {
          expectedDraftVersion: 0,
          items: [{
            catalogItemId: med.id,
            courseDays: 3,
            doseText: med.allowedDoseTexts?.[0] ?? '0.5 g',
            frequencyCode: med.allowedFrequencyCodes?.[0] ?? 'PRN',
            quantity: 1,
            routeCode: med.defaultRouteCode ?? 'PO',
          }],
        },
      }),
    })
    expect(rxDraftRes.status, await rxDraftRes.clone().text()).toBe(200)
    const rxDraft = prescriptionDraftResponseSchema.parse(await rxDraftRes.json()).data

    const rxIssueRes = await runtime.app.request(`/api/his/v1/encounters/${intake.encounterId}/prescription/actions/issue`, {
      method: 'POST',
      headers: mutationHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${intake.encounterId}`]: detailAfterReport.encounter.versionId },
        input: { expectedDraftVersion: rxDraft.draftVersion },
      }),
    })
    expect(rxIssueRes.status, await rxIssueRes.clone().text()).toBe(200)
    const issuedRx = issuePrescriptionResponseSchema.parse(await rxIssueRes.json()).data.prescription
    expect(countRows(runtime, `SELECT COUNT(*) AS count FROM charge_record WHERE workspace_id = ? AND epoch = ?`, WORKSPACE_ID, EPOCH)).toBe(0)
    expect(countFhirChargeItems(runtime)).toBe(0)

    const completeRes = await runtime.app.request(`/api/his/v1/encounters/${intake.encounterId}/actions/complete`, {
      method: 'POST',
      headers: mutationHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${intake.encounterId}`]: detailAfterReport.encounter.versionId },
        input: {},
      }),
    })
    expect(completeRes.status, await completeRes.clone().text()).toBe(200)

    const queueRes = await runtime.app.request('/api/his/v1/pharmacy/queue?status=pending', {
      headers: { cookie: pharmacistCookie },
    })
    expect(queueRes.status).toBe(200)
    const queue = pharmacyQueueSchema.parse(await queueRes.json())
    const queuedRx = queue.items.find(item => item.prescriptionId === issuedRx.id)
    expect(queuedRx).toBeDefined()

    const reviewRes = await runtime.app.request(`/api/his/v1/prescriptions/${issuedRx.id}/actions/review`, {
      method: 'POST',
      headers: mutationHeaders(pharmacistCookie),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${intake.encounterId}`]: queuedRx!.encounterVersion,
          ...Object.fromEntries(queuedRx!.medications.map(item => [`MedicationRequest/${item.medicationRequestId}`, item.medicationRequestVersion])),
        },
        input: { expectedPrescriptionVersion: queuedRx!.prescriptionVersion, note: '无内置收费下直接审方通过' },
      }),
    })
    expect(reviewRes.status, await reviewRes.clone().text()).toBe(200)
    expect(prescriptionReviewResponseSchema.parse(await reviewRes.json()).data.status).toBe('awaiting-dispense')
  })

  it('完诊条件经用药结论端口与报告闭环扩展点判断，支持注入 W3 外部签批提供方与 W4 闭环任务提供方', async () => {
    const dir = await makeTempDir('clinmesh-w2-5-completion-ports-')
    let externalMedicationRecorded = false
    let inFlightClosureSatisfied = false
    let hasUnclosedClosureTask = false

    const medicationExtension: OutpatientMedicationConclusionExtensionPort = {
      evaluate: () => ({
        enforceWhenPharmacyDisabled: true,
        hasPendingDraft: false,
        recorded: externalMedicationRecorded,
        source: 'external-approved-order',
      }),
    }
    const reportClosureExtension: OutpatientReportClosureExtensionPort = {
      evaluate: () => ({
        hasUnclosedClosureTask,
        inFlightClosureSatisfied,
        source: 'closure-task-extension',
      }),
    }

    const runtime = await createClinMeshRuntime({
      ...baseRuntimeOptions(join(dir, 'ports.sqlite'), join(dir, 'data')),
      assembly: {
        capabilityScope: 'specialist-lite',
        paymentGatePolicy: 'external',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'outpatient',
          'diagnostics',
          'clinical-evidence',
          'cds',
        ],
        externalPorts: [
          {
            token: OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT,
            implementation: medicationExtension,
            providerModuleId: 'external',
          },
          {
            token: OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT,
            implementation: reportClosureExtension,
            providerModuleId: 'external',
          },
        ],
      },
    })
    closeFns.push(() => runtime.close())

    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const defaults = await readRegistrationCatalogDefaults(runtime, registrarCookie)
    const patient = await createSyntheticPatient(runtime, registrarCookie, 'PORTS-1')

    const intake = directIntakeResponseSchema.parse(await (await directIntakeViaHttp(runtime, doctorCookie, {
      ...defaults,
      initialStatus: 'first-visit',
      intakeSource: 'direct-intake',
      patientId: patient.id,
    })).json()).data
    const prereq = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, intake.caseId)

    // 开立一项在途检查（尚无报告，未已阅）
    await draftAndIssueEcg(runtime, doctorCookie, intake.encounterId, prereq.encounterVersion)

    // 1) W3 未签批且 W4 未建闭环任务 -> 两项均阻断完诊
    const preview1 = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${intake.encounterId}/completion`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(preview1.canComplete).toBe(false)
    expect(preview1.items.find(item => item.code === 'medication-conclusion-recorded')?.status).toBe('incomplete')
    expect(preview1.items.find(item => item.code === 'required-reports-acknowledged')?.status).toBe('incomplete')

    const blockedRes = await runtime.app.request(`/api/his/v1/encounters/${intake.encounterId}/actions/complete`, {
      method: 'POST',
      headers: mutationHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${intake.encounterId}`]: preview1.encounterVersion },
        input: {},
      }),
    })
    expect(blockedRes.status).toBe(409)
    expect(await blockedRes.json()).toMatchObject({ error: { code: 'ENCOUNTER_COMPLETION_BLOCKED' } })

    // 2) W3 外部签批已满足，但 W4 仍有未关闭的闭环任务 -> 仍阻断报告闭环项
    externalMedicationRecorded = true
    inFlightClosureSatisfied = true
    hasUnclosedClosureTask = true
    const preview2 = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${intake.encounterId}/completion`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(preview2.canComplete).toBe(false)
    expect(preview2.items.find(item => item.code === 'medication-conclusion-recorded')?.status).toBe('complete')
    expect(preview2.items.find(item => item.code === 'required-reports-acknowledged')?.status).toBe('incomplete')

    // 3) W4 确认在途检查已建闭环任务且无未关闭冲突 -> 在途检查下允许完诊
    hasUnclosedClosureTask = false
    const preview3 = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${intake.encounterId}/completion`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(preview3.canComplete).toBe(true)
    expect(preview3.items.find(item => item.code === 'required-reports-acknowledged')?.status).toBe('complete')

    const completeRes = await runtime.app.request(`/api/his/v1/encounters/${intake.encounterId}/actions/complete`, {
      method: 'POST',
      headers: mutationHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${intake.encounterId}`]: preview3.encounterVersion },
        input: {},
      }),
    })
    expect(completeRes.status, await completeRes.clone().text()).toBe(200)
    expect(encounterCompletionResponseSchema.parse(await completeRes.json()).data.status).toBe('completed')
  })

  it('禁止人类医生代他人指定 targetPractitionerRoleId 直入接诊，且彻底阻断所有 Agent Grant 与内置助手工具', async () => {
    const dir = await makeTempDir('clinmesh-w2-5-direct-intake-authz-')
    const runtime = await createClinMeshRuntime({
      ...baseRuntimeOptions(join(dir, 'authz.sqlite'), join(dir, 'data')),
      assembly: {
        capabilityScope: 'full-hospital',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'outpatient',
          'diagnostics',
          'billing',
          'pharmacy',
          'clinical-evidence',
          'cds',
          'agent-runtime',
        ],
      },
    })
    closeFns.push(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const secondDoctor = await provisionSecondDoctor(runtime)
    const defaults = await readRegistrationCatalogDefaults(runtime, registrarCookie)
    const patient = await createSyntheticPatient(runtime, registrarCookie, 'AUTHZ-1')

    const doctorSession = sessionContextSchema.parse(await (await runtime.app.request('/api/auth/context', {
      headers: { cookie: doctorCookie },
    })).json())
    expect(doctorSession.actor.practitionerRoleId).toBeTruthy()

    // 1. 人类医生代他人传入 targetPractitionerRoleId 返回 403 ROLE_NOT_ALLOWED
    const crossDoctorRes = await directIntakeViaHttp(runtime, doctorCookie, {
      ...defaults,
      initialStatus: 'first-visit',
      intakeSource: 'direct-intake',
      patientId: patient.id,
      targetPractitionerRoleId: secondDoctor.practitionerRoleId,
    })
    expect(crossDoctorRes.status).toBe(403)
    expect(await crossDoctorRes.json()).toMatchObject({ error: { code: 'ROLE_NOT_ALLOWED' } })

    // 2. 人类医生传入自己的 practitionerRoleId 可正常直入
    const selfDoctorRes = await directIntakeViaHttp(runtime, doctorCookie, {
      ...defaults,
      initialStatus: 'first-visit',
      intakeSource: 'direct-intake',
      patientId: patient.id,
      targetPractitionerRoleId: doctorSession.actor.practitionerRoleId!,
    })
    expect(selfDoctorRes.status, await selfDoctorRes.clone().text()).toBe(200)
    expect(directIntakeResponseSchema.parse(await selfDoctorRes.json()).data.responsiblePractitionerRoleId)
      .toBe(doctorSession.actor.practitionerRoleId)

    // 3. 签发任意 Agent Grant（含 assist 与 sandbox evaluation）请求 outpatient.case.direct-intake 均被 403 OPERATION_IDENTITY_NOT_ALLOWED 阻断
    const clientRes = await runtime.app.request('/api/agent/v1/clients', {
      method: 'POST',
      headers: mutationHeaders(adminCookie),
      body: JSON.stringify({ name: 'direct-intake-deny-agent' }),
    })
    expect(clientRes.status).toBe(200)
    const agentClient = agentClientSchema.parse(await clientRes.json())

    for (const purpose of ['assist', 'evaluation'] as const) {
      const grantRes = await runtime.app.request('/api/agent/v1/grants', {
        method: 'POST',
        headers: mutationHeaders(adminCookie),
        body: JSON.stringify({
          agentClientId: agentClient.agentClientId,
          operationIds: ['outpatient.case.direct-intake'],
          practitionerRoleId: doctorSession.actor.practitionerRoleId,
          purpose,
          ttlSeconds: 3600,
        }),
      })
      expect(grantRes.status, purpose).toBe(403)
      expect(await grantRes.json(), purpose).toMatchObject({
        error: { code: 'OPERATION_IDENTITY_NOT_ALLOWED' },
      })
    }

    // 4. 内置临床助手能力清单不包含 outpatient.case.direct-intake
    const doctorManifest = buildRoleAgentCapabilitiesManifest('outpatient-doctor')
    const exposedOpIds = new Set([
      ...doctorManifest.confirmationOperations.map(item => item.operationId),
      ...doctorManifest.sampleDefaultAllowedOperations.map(item => item.operationId),
    ])
    expect(exposedOpIds.has('outpatient.case.direct-intake')).toBe(false)
  })

  it('specialist-lite 与 waived 短路绝不调用外部 PAYMENT_GATE_POLICY_PORT，同步状态机迁移表，无本地收费时不创建医院服务 ChargeItem，且医技幂等重放跳过外部异步门禁', async () => {
    // 1. 状态机同步校验：允许非预付费直通路径
    expect(canTransitionOutpatientCase('first-visit', 'awaiting-lis')).toBe(true)
    expect(canTransitionOutpatientCase('first-visit', 'awaiting-dispense')).toBe(true)
    expect(canTransitionOutpatientCase('revisit-draft', 'awaiting-dispense')).toBe(true)

    // 2. specialist-lite + 外部 PAYMENT_GATE_POLICY_PORT spy -> 调用次数严格为 0，且 orderHospitalService 不创建 ChargeItem
    const liteDir = await makeTempDir('clinmesh-w2-5-lite-shortcircuit-')
    const liteGateSpy = vi.fn(async () => ({
      status: 'ready' as const,
      provider: 'external-adapter' as const,
      data: {
        policy: 'required' as const,
        gateDecision: 'block' as const,
        paymentStatus: 'unpaid' as const,
        requiresLocalPayment: false,
        reasonZh: '若被误调将阻断',
      },
    }))
    const liteExternalGate: PaymentGatePolicyPort = {
      portKey: 'payment-gate-policy',
      provider: 'external-adapter',
      evaluatePaymentGate: liteGateSpy,
    }
    const liteRuntime = await createClinMeshRuntime({
      ...baseRuntimeOptions(join(liteDir, 'lite.sqlite'), join(liteDir, 'data')),
      assembly: {
        capabilityScope: 'specialist-lite',
        paymentGatePolicy: 'external',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'outpatient',
          'diagnostics',
          'clinical-evidence',
          'cds',
          'case-simulation',
        ],
        externalPorts: [{
          token: PAYMENT_GATE_POLICY_PORT,
          implementation: liteExternalGate,
          providerModuleId: 'external',
        }],
      },
    })
    closeFns.push(() => liteRuntime.close())

    const liteRegistrarCookie = await signIn(liteRuntime, 'registrar@demo.clinmesh.local')
    const liteDoctorCookie = await signIn(liteRuntime, 'doctor@demo.clinmesh.local')
    const liteDefaults = await readRegistrationCatalogDefaults(liteRuntime, liteRegistrarCookie)
    const litePatient = await createSyntheticPatient(liteRuntime, liteRegistrarCookie, 'LITE-SC-1')
    const liteIntake = directIntakeResponseSchema.parse(await (await directIntakeViaHttp(liteRuntime, liteDoctorCookie, {
      ...liteDefaults,
      initialStatus: 'first-visit',
      intakeSource: 'direct-intake',
      patientId: litePatient.id,
    })).json()).data
    const litePrereq = await satisfyOutpatientOrderPrerequisites(liteRuntime, liteDoctorCookie, liteIntake.caseId)
    await draftAndIssueEcg(liteRuntime, liteDoctorCookie, liteIntake.encounterId, litePrereq.encounterVersion)
    expect(liteGateSpy).toHaveBeenCalledTimes(0)

    // orderHospitalService & completeHospitalService 在 !requiresLocalPayment 下不创建 ChargeItem
    const svcOrderRes = await liteRuntime.app.request(
      `/api/his/v1/encounters/${liteIntake.encounterId}/services/hospital-service-diabetes-education/actions/order`,
      {
        method: 'POST',
        headers: mutationHeaders(liteDoctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${liteIntake.encounterId}`]: litePrereq.encounterVersion },
          input: {},
        }),
      },
    )
    expect(svcOrderRes.status, await svcOrderRes.clone().text()).toBe(200)
    const svcOrdered = orderHospitalServiceResponseSchema.parse(await svcOrderRes.json()).data
    expect(svcOrdered.chargeItemId).toBeUndefined()
    expect(svcOrdered.totalFen).toBe(0)
    expect(countFhirChargeItems(liteRuntime)).toBe(0)

    const svcCompleteRes = await liteRuntime.app.request(
      `/api/his/v1/service-requests/${svcOrdered.serviceRequestId}/actions/complete`,
      {
        method: 'POST',
        headers: mutationHeaders(liteDoctorCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`ServiceRequest/${svcOrdered.serviceRequestId}`]: svcOrdered.serviceRequestVersion,
            [`Task/${svcOrdered.taskId}`]: svcOrdered.taskVersion,
          },
          input: {},
        }),
      },
    )
    expect(svcCompleteRes.status, await svcCompleteRes.clone().text()).toBe(200)
    const svcCompleted = completeHospitalServiceResponseSchema.parse(await svcCompleteRes.json()).data
    expect(svcCompleted.chargeItemId).toBeUndefined()
    expect(svcCompleted.status).toBe('completed')
    expect(countFhirChargeItems(liteRuntime)).toBe(0)

    // 3. full-hospital + waived（billing 关闭）+ 外部 PAYMENT_GATE_POLICY_PORT spy -> 调用次数严格为 0
    const waivedDir = await makeTempDir('clinmesh-w2-5-waived-shortcircuit-')
    const waivedGateSpy = vi.fn(async () => ({
      status: 'ready' as const,
      provider: 'external-adapter' as const,
      data: {
        policy: 'required' as const,
        gateDecision: 'block' as const,
        paymentStatus: 'unpaid' as const,
        requiresLocalPayment: false,
        reasonZh: 'waived 下不应被调用',
      },
    }))
    const waivedRuntime = await createClinMeshRuntime({
      ...baseRuntimeOptions(join(waivedDir, 'waived.sqlite'), join(waivedDir, 'data')),
      assembly: {
        capabilityScope: 'full-hospital',
        paymentGatePolicy: 'waived',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'outpatient',
          'diagnostics',
          'clinical-evidence',
          'cds',
        ],
        externalPorts: [{
          token: PAYMENT_GATE_POLICY_PORT,
          implementation: {
            portKey: 'payment-gate-policy',
            provider: 'external-adapter',
            evaluatePaymentGate: waivedGateSpy,
          } satisfies PaymentGatePolicyPort,
          providerModuleId: 'external',
        }],
      },
    })
    closeFns.push(() => waivedRuntime.close())

    const waivedRegistrar = await signIn(waivedRuntime, 'registrar@demo.clinmesh.local')
    const waivedDoctor = await signIn(waivedRuntime, 'doctor@demo.clinmesh.local')
    const waivedDefaults = await readRegistrationCatalogDefaults(waivedRuntime, waivedRegistrar)
    const waivedPatient = await createSyntheticPatient(waivedRuntime, waivedRegistrar, 'WAIVED-SC-1')
    const waivedIntake = directIntakeResponseSchema.parse(await (await directIntakeViaHttp(waivedRuntime, waivedDoctor, {
      ...waivedDefaults,
      initialStatus: 'first-visit',
      intakeSource: 'direct-intake',
      patientId: waivedPatient.id,
    })).json()).data
    const waivedPrereq = await satisfyOutpatientOrderPrerequisites(waivedRuntime, waivedDoctor, waivedIntake.caseId)
    await draftAndIssueEcg(waivedRuntime, waivedDoctor, waivedIntake.encounterId, waivedPrereq.encounterVersion)
    expect(waivedGateSpy).toHaveBeenCalledTimes(0)

    // 4. full-hospital + external（billing 关闭）：已提交幂等回执重放时跳过外部异步 evaluatePaymentGate，未提交新请求仍受门禁拦截
    const replayDir = await makeTempDir('clinmesh-w2-5-gate-replay-')
    let gateShouldPass = true
    const replayGateSpy = vi.fn(async () => ({
      status: 'ready' as const,
      provider: 'external-adapter' as const,
      data: gateShouldPass
        ? {
            policy: 'external' as const,
            gateDecision: 'pass' as const,
            paymentStatus: 'not-applicable' as const,
            requiresLocalPayment: false,
            reasonZh: '首次外部放行',
          }
        : {
            policy: 'required' as const,
            gateDecision: 'block' as const,
            paymentStatus: 'unpaid' as const,
            requiresLocalPayment: false,
            reasonZh: '后续外部收费拦截',
          },
    }))
    const replayRuntime = await createClinMeshRuntime({
      ...baseRuntimeOptions(join(replayDir, 'replay.sqlite'), join(replayDir, 'data')),
      assembly: {
        capabilityScope: 'full-hospital',
        paymentGatePolicy: 'external',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'outpatient',
          'diagnostics',
          'clinical-evidence',
          'cds',
        ],
        externalPorts: [{
          token: PAYMENT_GATE_POLICY_PORT,
          implementation: {
            portKey: 'payment-gate-policy',
            provider: 'external-adapter',
            evaluatePaymentGate: replayGateSpy,
          } satisfies PaymentGatePolicyPort,
          providerModuleId: 'external',
        }],
      },
    })
    closeFns.push(() => replayRuntime.close())

    const replayRegistrar = await signIn(replayRuntime, 'registrar@demo.clinmesh.local')
    const replayDoctor = await signIn(replayRuntime, 'doctor@demo.clinmesh.local')
    const replayDefaults = await readRegistrationCatalogDefaults(replayRuntime, replayRegistrar)
    const replayPatient = await createSyntheticPatient(replayRuntime, replayRegistrar, 'GATE-REPLAY-1')
    const replayIntake = directIntakeResponseSchema.parse(await (await directIntakeViaHttp(replayRuntime, replayDoctor, {
      ...replayDefaults,
      initialStatus: 'first-visit',
      intakeSource: 'direct-intake',
      patientId: replayPatient.id,
    })).json()).data
    const replayPrereq = await satisfyOutpatientOrderPrerequisites(replayRuntime, replayDoctor, replayIntake.caseId)
    const expectedVersions = { [`Encounter/${replayIntake.encounterId}`]: replayPrereq.encounterVersion }
    const draftRes = await replayRuntime.app.request(`/api/his/v1/encounters/${replayIntake.encounterId}/examination-request/draft`, {
      method: 'PUT',
      headers: mutationHeaders(replayDoctor),
      body: JSON.stringify({
        expectedVersions,
        input: {
          expectedDraftVersion: 0,
          indication: '幂等重放跳过外部门禁验证',
          serviceId: 'examination-ecg-12-lead',
        },
      }),
    })
    expect(draftRes.status).toBe(200)
    const draft = examinationRequestDraftResponseSchema.parse(await draftRes.json()).data

    const issueIdempotencyKey = randomUUID()
    const issueBody = JSON.stringify({
      expectedVersions,
      input: { expectedDraftVersion: draft.draftVersion },
    })
    const firstIssueRes = await replayRuntime.app.request(`/api/his/v1/encounters/${replayIntake.encounterId}/examination-request/actions/issue`, {
      method: 'POST',
      headers: mutationHeaders(replayDoctor, issueIdempotencyKey),
      body: issueBody,
    })
    expect(firstIssueRes.status).toBe(200)
    const firstIssuePayload = issueExaminationRequestResponseSchema.parse(await firstIssueRes.json())
    expect(replayGateSpy).toHaveBeenCalledTimes(1)

    // 切换外部收费门禁为拦截，用相同幂等键重放 -> 跳过 evaluatePaymentGate（spy 计数仍为 1）且原样返回既有回执
    gateShouldPass = false
    const replayedIssueRes = await replayRuntime.app.request(`/api/his/v1/encounters/${replayIntake.encounterId}/examination-request/actions/issue`, {
      method: 'POST',
      headers: mutationHeaders(replayDoctor, issueIdempotencyKey),
      body: issueBody,
    })
    expect(replayedIssueRes.status).toBe(200)
    expect(await replayedIssueRes.json()).toEqual(firstIssuePayload)
    expect(replayGateSpy).toHaveBeenCalledTimes(1)
  })
})
