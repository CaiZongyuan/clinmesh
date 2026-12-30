import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  billingCaseSchema,
  createPatientResponseSchema,
  doctorCaseDetailSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
  workspaceClockSchema,
} from '@clinmesh/contracts/his'
import {
  activeHisOperationsResponseSchema,
} from '@clinmesh/contracts/his-operations'
import {
  offlineReferenceInventoryListSchema,
  referenceDataReleaseListSchema,
} from '@clinmesh/contracts/reference-data'
import { afterEach, describe, expect, it } from 'vitest'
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
  CommandExecutor,
  FhirRepository,
  getTableOwner,
  getTablesByOwner,
} from '../src/kernel/index.ts'
import { BILLING_SIMULATOR_PORT } from '../src/modules/billing/index.ts'
import {
  DIAGNOSTICS_OUTBOX_HANDLER_KINDS,
  DiagnosticsRepository,
  createDiagnosticsRouter,
  type DiagnosticsPort,
} from '../src/modules/diagnostics/index.ts'
import { provisionWorkspaceSystemActors } from '../src/modules/identity/index.ts'
import type { IdentityPort } from '../src/modules/identity/ports.ts'
import { PHARMACY_OUTBOX_HANDLER_KINDS } from '../src/modules/pharmacy/index.ts'
import type { ClinMeshSliceRuntime } from '../src/runtime.ts'
import { createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime } from './fixtures/request-role.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const DEMO_PASSWORD = 'Synthetic-w2-4-password-2026!'
const ORIGIN = 'http://localhost'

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

function baseSliceOptions(databasePath: string, dataRoot: string) {
  return {
    authBaseUrl: ORIGIN,
    authSecret: 'test-w2-4-auth-secret-at-least-32-chars',
    cursorSecret: 'test-w2-4-cursor-secret-at-least-32-chars',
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

describe('Preview W2-4: simulation decoupling, background processors, business clock, reference-data & FK drop', () => {
  it('assigns clinical_request_context ownership to kernel and removes it from diagnostics', () => {
    expect(getTableOwner('clinical_request_context')).toBe('kernel')
    expect(getTablesByOwner('kernel')).toContain('clinical_request_context')
    expect(getTablesByOwner('diagnostics')).not.toContain('clinical_request_context')
  })

  it('rebuilds scenario_epoch_state in 0137 to drop scenario_definition FK with deterministic canonicalStateHash across fresh, upgrade, and backup/restore paths', async () => {
    const dir = await makeTempDir('clinmesh-w2-4-migration-0137-')
    const targetMigration = '0137_drop-scenario-epoch-state-definition-fk.sql'
    const fixedTimestamp = '2026-12-08T10:00:00.000Z'

    const seedDeterministicState = (database: ReturnType<typeof openClinMeshDatabase>) => {
      database.driver.prepare(
        "UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000137' WHERE singleton = 1",
      ).run()
      database.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
        VALUES ('ws-0137', 'Migration 0137 Workspace', 'epoch-1', 1, ?)
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at)
        VALUES ('ws-0137', 'epoch-1', 'active', 'scenario-0137', ?)
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
        VALUES ('ws-0137', 'epoch-1', 'run-0137', 'scenario-0137', 'active', ?)
      `).run(fixedTimestamp)
      database.driver.prepare(`
        INSERT INTO scenario_definition (scenario_id, version, kind, schema_version)
        VALUES ('scenario-0137', '1.0.0', 'candidate', '1.0')
      `).run()
      database.driver.prepare(`
        INSERT INTO scenario_epoch_state (
          workspace_id, epoch, scenario_run_id, scenario_id, deterministic_seed,
          virtual_time, clock_revision, initial_state_hash
        ) VALUES ('ws-0137', 'epoch-1', 'run-0137', 'scenario-0137', 42, ?, 3, ?)
      `).run(fixedTimestamp, 'a'.repeat(64))
      database.driver.prepare(`
        INSERT INTO scenario_hidden_fact (workspace_id, epoch, fact_code, value_json)
        VALUES ('ws-0137', 'epoch-1', 'fact-0137', '{"ok":true}')
      `).run()
      database.driver.prepare(`
        INSERT INTO scenario_simulator_rule (workspace_id, epoch, simulator, rule_code, outcome, config_json)
        VALUES ('ws-0137', 'epoch-1', 'payment', 'rule-0137', 'approve', '{}')
      `).run()
      database.driver.prepare(`
        INSERT INTO outpatient_catalog (
          workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen, version, active, config_json
        ) VALUES ('ws-0137', 'epoch-1', 'dept-0137', 'department', 'GM', '全科', 'General', 0, 1, 1, '{}')
      `).run()
      database.driver.prepare(`
        INSERT INTO diagnosis_catalog (
          workspace_id, epoch, item_id, code_system, code, name_zh, name_en, version, active
        ) VALUES ('ws-0137', 'epoch-1', 'diag-0137', 'icd-10', 'I10', '高血压', 'Hypertension', 1, 1)
      `).run()
      provisionWorkspaceSystemActors(database, { workspaceId: 'ws-0137' })
    }

    const preDir = join(dir, 'pre-0137')
    await mkdir(preDir)
    const preFiles = (await readdir(DRIZZLE_DIR))
      .filter(file => /^\d{4}_[a-z0-9-]+\.sql$/.test(file) && file < targetMigration)
      .toSorted()
    await Promise.all(preFiles.map(file => copyFile(join(DRIZZLE_DIR, file), join(preDir, file))))

    // Path 1: Fresh database
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ databasePath: freshPath, busyTimeoutMs: 5_000 })
    closeFns.push(() => { if (freshDb.driver.open) freshDb.close() })
    const freshResult = applyMigrations(freshDb)
    expect(freshResult.applied).toContain(targetMigration)
    expect(freshResult.schemaVersion).toBe(expectedSchemaVersion())
    const freshFks = foreignKeyListSchema.parse(freshDb.driver.pragma('foreign_key_list("scenario_epoch_state")'))
    expect(freshFks.map(fk => fk.table)).not.toContain('scenario_definition')
    expect(new Set(freshFks.map(fk => fk.table))).toEqual(new Set(['workspace_epoch', 'scenario_run']))
    expect(freshDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(freshDb.diagnostics().integrity).toBe('ok')
    seedDeterministicState(freshDb)
    const freshHash = canonicalStateHash(freshDb)

    // Verify scenario_epoch_state accepts a scenario_id without a scenario_definition row,
    // while keeping scenario_id NOT NULL.
    freshDb.driver.prepare(`
      INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
      VALUES ('ws-nodef', 'No Def Workspace', 'epoch-1', 1, ?)
    `).run(fixedTimestamp)
    freshDb.driver.prepare(`
      INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at)
      VALUES ('ws-nodef', 'epoch-1', 'active', 'live-baseline', ?)
    `).run(fixedTimestamp)
    freshDb.driver.prepare(`
      INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
      VALUES ('ws-nodef', 'epoch-1', 'run-nodef', 'live-baseline', 'active', ?)
    `).run(fixedTimestamp)
    expect(() => {
      freshDb.driver.prepare(`
        INSERT INTO scenario_epoch_state (
          workspace_id, epoch, scenario_run_id, scenario_id, deterministic_seed,
          virtual_time, clock_revision, initial_state_hash
        ) VALUES ('ws-nodef', 'epoch-1', 'run-nodef', 'live-baseline', 1, ?, 1, 'hash-nodef')
      `).run(fixedTimestamp)
    }).not.toThrow()
    expect(() => {
      freshDb.driver.prepare(`
        INSERT INTO scenario_epoch_state (
          workspace_id, epoch, scenario_run_id, scenario_id, deterministic_seed,
          virtual_time, clock_revision, initial_state_hash
        ) VALUES ('ws-nodef', 'epoch-2', 'run-nodef-2', NULL, 1, ?, 1, 'hash-null')
      `).run(fixedTimestamp)
    }).toThrow(/NOT NULL/)
    freshDb.close()

    // Path 2: Legacy pre-0137 database upgraded to latest (preserving scenario_epoch_state + child FKs)
    const legacyPath = join(dir, 'legacy.sqlite')
    const legacyDb = openClinMeshDatabase({ databasePath: legacyPath, busyTimeoutMs: 5_000 })
    closeFns.push(() => { if (legacyDb.driver.open) legacyDb.close() })
    expect(applyMigrations(legacyDb, preDir).schemaVersion).toBe(preFiles.length)
    const preUpgradeFks = foreignKeyListSchema.parse(legacyDb.driver.pragma('foreign_key_list("scenario_epoch_state")'))
    expect(preUpgradeFks.map(fk => fk.table)).toContain('scenario_definition')
    seedDeterministicState(legacyDb)

    expect(applyMigrations(legacyDb)).toEqual({
      applied: [targetMigration, '0138_fhir-resource-source-module.sql', '0139_hospital-concept-mapping.sql', '0140_outpatient-intake-and-payment-policies.sql', '0141_inbound-reliability-and-system-background.sql', '0142_external-report-receipt-and-finding-link.sql', '0143_launch-ticket-jti.sql', '0144_inbound-processed-message.sql', '0145_command-delegation-columns.sql', '0146_practitioner-role-followup-nurse.sql', '0147_thyroid-neck-examination.sql', '0148_care-team-assignment.sql', '0149_model-usage-feature-quotas.sql', '0150_clinical-changeset.sql', '0151_agent-action-proposal.sql', '0152_clinician-assistant-actor.sql', '0153_care-team-longitudinal-sources.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0155_duty-roster-entry.sql', '0156_clinical-prompt-action-context.sql', '0157_registration-authority-takeover.sql', '0158_drop-doctor-recommendations.sql', '0159_clinical-reported-facts.sql', '0160_disease-pack-version.sql', '0161_downstream-return.sql', '0162_disease-pack-enablement.sql', '0163_patient-pack-binding.sql', '0166_diagnostic-closure.sql', '0167_external-report-placer.sql', '0168_patient-channel-session.sql', '0169_patient-channel-consent.sql', '0170_ambient-scribe.sql', '0172_changeset-return-source.sql', '0173_subject-stage-audit.sql', '0176_closure-actions.sql', '0177_care-plan.sql', '0178_patient-document.sql', '0179_previsit-intake.sql', '0180_consultation-roleplay.sql', '0181_care-work-item.sql', '0182_care-outreach-attempt.sql', '0183_document-material.sql', '0184_outpatient-advice.sql', '0185_same-visit-report-views.sql', '0186_clinician-consultation.sql', '0187_coronary-handoff.sql', '0188_sandbox-simulation-actors.sql', '0189_previsit-rounds-and-coronary-handoff.sql', '0190_visit-facts.sql', '0191_business-clock.sql', '0192_previsit-task.sql', '0193_signed-document-origins.sql', '0194_ambient-runs.sql', '0195_advice-runs.sql', '0199_no-medication-withdrawal.sql', '0200_consultation-grant.sql', '0201_clinical-changeset-dismissed-drafts.sql', '0202_previsit-task-baseline.sql', '0203_outpatient-multi-prescription.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(legacyDb.diagnostics().foreignKeys).toBe(true)
    expect(legacyDb.driver.pragma('foreign_key_check')).toEqual([])
    expect(legacyDb.diagnostics().integrity).toBe('ok')
    const upgradedFks = foreignKeyListSchema.parse(legacyDb.driver.pragma('foreign_key_list("scenario_epoch_state")'))
    expect(upgradedFks.map(fk => fk.table)).not.toContain('scenario_definition')
    expect(
      legacyDb.driver.prepare(`
        SELECT scenario_id, deterministic_seed, clock_revision, virtual_time
        FROM scenario_epoch_state WHERE workspace_id = 'ws-0137' AND epoch = 'epoch-1'
      `).get(),
    ).toEqual({
      scenario_id: 'scenario-0137',
      deterministic_seed: 42,
      clock_revision: 3,
      virtual_time: fixedTimestamp,
    })
    const upgradedHash = canonicalStateHash(legacyDb)
    expect(upgradedHash).toBe(freshHash)

    // Path 3: Backup and restore from upgraded database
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
    const restoredFks = foreignKeyListSchema.parse(restoredDb.driver.pragma('foreign_key_list("scenario_epoch_state")'))
    expect(restoredFks.map(fk => fk.table)).not.toContain('scenario_definition')
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
    expect(canonicalStateHash(restoredDb)).toBe(upgradedHash)
  })

  it('boots a slice without case-simulation (zero scenario_definition rows), serves /api/his/v1/workspace/clock & /api/his/v1/reference-data/*, and consumes diagnostics + pharmacy outbox flows', async () => {
    const dir = await makeTempDir('clinmesh-w2-4-slice-nosim-')
    const slice = await createClinMeshRuntime({
      ...baseSliceOptions(join(dir, 'slice.sqlite'), join(dir, 'data')),
      assembly: {
        capabilityScope: 'full-hospital',
        paymentGatePolicy: 'required',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'clinical-evidence',
          'cds',
          'billing',
          'diagnostics',
          'pharmacy',
          'outpatient',
        ],
        // Payment channel simulator decoupling is W2-5; inject a minimal external payment channel
        // stub so the slice without case-simulation exercises the full cashier payment -> outbox flow.
        externalPorts: [
          {
            token: BILLING_SIMULATOR_PORT,
            implementation: { readPaymentSimulatorRule: () => 'success' as const },
            providerModuleId: 'external-payment-channel-stub',
          },
        ],
      },
    })
    closeFns.push(() => slice.close())

    expect(slice.bootedModules).not.toContain('case-simulation')

    // Kernel seeded scenario_epoch_state without writing scenario_definition
    const scenarioDefCount = (slice.database.driver.prepare(
      'SELECT COUNT(*) AS count FROM scenario_definition',
    ).get() as { count: number }).count
    expect(scenarioDefCount).toBe(0)

    const epochStateRow = slice.database.driver.prepare(
      "SELECT scenario_id, clock_revision FROM scenario_epoch_state WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'",
    ).get() as { scenario_id: string; clock_revision: number }
    expect(epochStateRow).toEqual({
      scenario_id: 'slice-bootstrap',
      clock_revision: 1,
    })

    // Background processors belong to diagnostics (14) and pharmacy (1) even with case-simulation disabled
    for (const kind of DIAGNOSTICS_OUTBOX_HANDLER_KINDS) {
      expect(slice.moduleHost.outbox.getOwner(kind)).toBe('diagnostics')
    }
    for (const kind of PHARMACY_OUTBOX_HANDLER_KINDS) {
      expect(slice.moduleHost.outbox.getOwner(kind)).toBe('pharmacy')
    }

    // 1. Unified business clock endpoint: unauthenticated -> 401; clinical/admin roles -> 200
    expect((await slice.app.request('/api/his/v1/workspace/clock')).status).toBe(401)
    const adminCookie = await signIn(slice, 'admin@demo.clinmesh.local')
    const registrarCookie = await signIn(slice, 'registrar@demo.clinmesh.local')
    const triageCookie = await signIn(slice, 'triage@demo.clinmesh.local')
    const doctorCookie = await signIn(slice, 'doctor@demo.clinmesh.local')
    const cashierCookie = await signIn(slice, 'cashier@demo.clinmesh.local')

    for (const cookie of [adminCookie, doctorCookie, cashierCookie]) {
      const clockRes = await slice.app.request('/api/his/v1/workspace/clock', {
        headers: { cookie },
      })
      expect(clockRes.status).toBe(200)
      const clockBody = workspaceClockSchema.parse(await clockRes.json())
      expect(clockBody.mode).toBe('virtual')
      expect(clockBody.revision).toBe(1)
      expect(Number.isFinite(Date.parse(clockBody.now))).toBe(true)
    }

    // 2. Reference-data routes moved to /api/his/v1/reference-data/* and exposed in operation discovery
    const releasesAdmin = await slice.app.request('/api/his/v1/reference-data/releases', {
      headers: { cookie: adminCookie },
    })
    expect(releasesAdmin.status).toBe(200)
    expect(referenceDataReleaseListSchema.parse(await releasesAdmin.json()).items.length).toBeGreaterThan(0)

    const releasesDoctor = await slice.app.request('/api/his/v1/reference-data/releases', {
      headers: { cookie: doctorCookie },
    })
    expect(releasesDoctor.status).toBe(403)

    const inventoriesAdmin = await slice.app.request('/api/his/v1/reference-data/offline-inventories?page=1&pageSize=10', {
      headers: { cookie: adminCookie },
    })
    expect(inventoriesAdmin.status).toBe(200)
    expect(offlineReferenceInventoryListSchema.parse(await inventoriesAdmin.json())).toMatchObject({
      items: [],
      page: 1,
      pageSize: 10,
      total: 0,
    })

    const inventoriesDoctor = await slice.app.request('/api/his/v1/reference-data/offline-inventories', {
      headers: { cookie: doctorCookie },
    })
    expect(inventoriesDoctor.status).toBe(403)

    // Old /api/sim/v1/reference-data/* routes are gone
    expect((await slice.app.request('/api/sim/v1/reference-data/releases', {
      headers: { cookie: adminCookie },
    })).status).toBe(404)
    expect((await slice.app.request('/api/sim/v1/reference-data/offline-inventories', {
      headers: { cookie: adminCookie },
    })).status).toBe(404)

    // /api/his/v1/operations includes the 3 new catalog queries even without case-simulation
    const opsRes = await slice.app.request('/api/his/v1/operations', {
      headers: { cookie: adminCookie },
    })
    expect(opsRes.status).toBe(200)
    const ops = activeHisOperationsResponseSchema.parse(await opsRes.json())
    const opIds = new Set(ops.operations.map(op => op.id))
    expect(opIds.has('workspace.clock.read')).toBe(true)
    expect(opIds.has('reference.releases.list')).toBe(true)
    expect(opIds.has('reference.offline-inventories.list')).toBe(true)

    // 3. End-to-end outpatient examination request + payment + background Outbox consumption without case-simulation
    const regCatalogRes = await slice.app.request('/api/his/v1/catalogs/registration', {
      headers: { cookie: registrarCookie },
    })
    expect(regCatalogRes.status).toBe(200)
    const regCatalog = registrationCatalogSchema.parse(await regCatalogRes.json())

    const createPatientRes = await slice.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': `w2-4-patient-${randomUUID()}`,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1980-05-01',
          gender: 'male',
          identifier: 'SYN-W2-4-NOSIM-001',
          name: '合成解耦测试患者',
        },
      }),
    })
    expect(createPatientRes.status, await createPatientRes.clone().text()).toBe(200)
    const createdPatient = createPatientResponseSchema.parse(await createPatientRes.json())

    const createRegRes = await slice.app.request('/api/his/v1/registrations/actions/register', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': `w2-4-reg-${randomUUID()}`,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        expectedVersions: {
          [`Patient/${createdPatient.data.patient.id}`]: createdPatient.data.patient.versionId,
        },
        input: {
          departmentId: regCatalog.departments[0]!.id,
          locationId: regCatalog.locations[0]!.id,
          patientId: createdPatient.data.patient.id,
          visitDate: regCatalog.virtualDate,
          visitTypeId: regCatalog.visitTypes[0]!.id,
        },
      }),
    })
    expect(createRegRes.status, await createRegRes.clone().text()).toBe(200)
    const createdReg = registrationResponseSchema.parse(await createRegRes.json())

    const triageRes = await slice.app.request(`/api/his/v1/encounters/${createdReg.data.encounterId}/actions/record-triage`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: triageCookie,
        'idempotency-key': `w2-4-triage-${randomUUID()}`,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${createdReg.data.encounterId}`]: '1',
          [`Task/${createdReg.data.queueTaskId}`]: '1',
        },
        input: {
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 80, systolicMmHg: 120 },
          chiefComplaint: '胸闷 2 天',
          oxygenSaturationPct: 99,
          pulseBpm: 76,
          respirationBpm: 18,
          temperatureC: 36.6,
        },
      }),
    })
    expect(triageRes.status, await triageRes.clone().text()).toBe(200)
    const triage = triageResponseSchema.parse(await triageRes.json())

    const startVisitRes = await slice.app.request(
      `/api/his/v1/encounters/${createdReg.data.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          'idempotency-key': `w2-4-start-visit-${randomUUID()}`,
          origin: ORIGIN,
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${createdReg.data.encounterId}`]: '2',
            [`Task/${triage.data.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      },
    )
    expect(startVisitRes.status, await startVisitRes.clone().text()).toBe(200)
    startVisitResponseSchema.parse(await startVisitRes.json())

    const doctorQueueRes = await slice.app.request('/api/his/v1/doctor/queue', {
      headers: { cookie: doctorCookie },
    })
    expect(doctorQueueRes.status).toBe(200)
    const doctorQueue = (await doctorQueueRes.json()) as {
      items: Array<{ caseId: string; encounterId: string }>
    }
    const doctorCase = doctorQueue.items.find(item => item.encounterId === createdReg.data.encounterId)
    expect(doctorCase).toBeDefined()
    const caseId = doctorCase!.caseId

    // Manual registration does not attach a synthetic patient dialogue; seed the consultation
    // marker so the doctor can issue modern examination-request drafts on this case.
    slice.database.driver.prepare(
      "INSERT INTO consultation (workspace_id, epoch, case_id, version) VALUES ('workspace-demo', 'epoch-1', ?, 1)",
    ).run(caseId)

    const examCatalogRes = await slice.app.request(
      `/api/his/v1/doctor/cases/${caseId}/examination-services`,
      { headers: { cookie: doctorCookie } },
    )
    expect(examCatalogRes.status, await examCatalogRes.clone().text()).toBe(200)
    const examCatalog = (await examCatalogRes.json()) as {
      items: Array<{ service: { id: string } }>
    }
    expect(examCatalog.items.length).toBeGreaterThan(0)
    const serviceId = examCatalog.items[0]!.service.id

    const prereq = await satisfyOutpatientOrderPrerequisites(
      slice as unknown as Parameters<typeof satisfyOutpatientOrderPrerequisites>[0],
      doctorCookie,
      caseId,
    )

    const saveExamDraftRes = await slice.app.request(
      `/api/his/v1/encounters/${createdReg.data.encounterId}/examination-request/draft`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          'idempotency-key': `w2-4-exam-draft-${randomUUID()}`,
          origin: ORIGIN,
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${createdReg.data.encounterId}`]: prereq.encounterVersion,
          },
          input: {
            expectedDraftVersion: 0,
            indication: '胸闷排查心电图改变',
            serviceId,
          },
        }),
      },
    )
    expect(saveExamDraftRes.status, await saveExamDraftRes.clone().text()).toBe(200)
    const examDraft = (await saveExamDraftRes.json()) as { data: { draftVersion: number } }

    const issueExamRes = await slice.app.request(
      `/api/his/v1/encounters/${createdReg.data.encounterId}/examination-request/actions/issue`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          'idempotency-key': `w2-4-exam-issue-${randomUUID()}`,
          origin: ORIGIN,
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${createdReg.data.encounterId}`]: prereq.encounterVersion,
          },
          input: {
            expectedDraftVersion: examDraft.data.draftVersion,
          },
        }),
      },
    )
    expect(issueExamRes.status, await issueExamRes.clone().text()).toBe(200)
    const issuedExam = (await issueExamRes.json()) as {
      data: { request: { billing: { chargeItemId: string }; id: string; status: string } }
    }
    expect(issuedExam.data.request.status).toBe('issued')

    // Cashier settles the examination charge -> enqueues examination.accept-request
    const billingCaseRes = await slice.app.request(`/api/his/v1/billing/cases/${caseId}`, {
      headers: { cookie: cashierCookie },
    })
    expect(billingCaseRes.status, await billingCaseRes.clone().text()).toBe(200)
    const billingCase = billingCaseSchema.parse(await billingCaseRes.json())
    const examCharge = billingCase.charges.find(
      item => item.chargeItemId === issuedExam.data.request.billing.chargeItemId,
    )
    expect(examCharge).toBeDefined()
    const chargeExpectedVersions = {
      [`ChargeItem/${examCharge!.chargeItemId}`]: String(examCharge!.chargeVersion),
    }

    const previewPayRes = await slice.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cashierCookie,
        'idempotency-key': `w2-4-pay-prev-${randomUUID()}`,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        expectedVersions: chargeExpectedVersions,
        input: {
          caseId,
          category: 'examination',
          chargeItemId: examCharge!.chargeItemId,
          simulatorRule: 'success',
        },
      }),
    })
    expect(previewPayRes.status, await previewPayRes.clone().text()).toBe(200)
    const previewPay = paymentPreviewResponseSchema.parse(await previewPayRes.json())

    const confirmPayRes = await slice.app.request(
      `/api/his/v1/payments/${previewPay.data.previewId}/actions/confirm`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: cashierCookie,
          'idempotency-key': `w2-4-pay-conf-${randomUUID()}`,
          origin: ORIGIN,
        },
        body: JSON.stringify({
          expectedVersions: chargeExpectedVersions,
          input: {
            commitToken: previewPay.data.commitToken,
          },
        }),
      },
    )
    expect(confirmPayRes.status, await confirmPayRes.clone().text()).toBe(200)
    expect(paymentResponseSchema.parse(await confirmPayRes.json()).data.outcome).toBe('success')

    // Dispatch all queued Outbox events (accept -> start -> report-request)
    await slice.dispatchPending()

    // Examination request progressed cleanly to in-progress (not stuck at issued!)
    const updatedDetailRes = await slice.app.request(`/api/his/v1/doctor/cases/${caseId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(updatedDetailRes.status).toBe(200)
    const updatedDetail = doctorCaseDetailSchema.parse(await updatedDetailRes.json())
    const updatedRequest = updatedDetail.examinationRequests?.requests.find(
      item => item.id === issuedExam.data.request.id,
    )
    expect(updatedRequest?.status).toBe('in-progress')

    // Enqueue pharmacy.ready directly and verify pharmacy module consumes it cleanly without case-simulation
    const executor = new CommandExecutor(slice.database, new FhirRepository(slice.database))
    const pharmacyDedupKey = `w2-4-pharmacy-ready-${randomUUID()}`
    executor.execute({
      context: {
        actorId: 'actor-cashier',
        epoch: 'epoch-1',
        roleCode: 'cashier',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      dataSchema: z.object({ queued: z.boolean() }),
      expectedVersions: {},
      idempotencyKey: `idem-${pharmacyDedupKey}`,
      input: { prescriptionId: 'rx-w2-4-1' },
      operation: 'test.enqueue-pharmacy-ready',
    }, tx => {
      tx.enqueue({
        dedupKey: pharmacyDedupKey,
        kind: 'pharmacy.ready',
        payload: { caseId, prescriptionId: 'rx-w2-4-1' },
      })
      return { data: { queued: true }, effects: [] }
    })

    await slice.dispatchPending()

    // Zero backlog / dead-letters across both diagnostics and pharmacy outbox events
    const uncompleted = slice.database.driver.prepare(
      "SELECT kind, status, attempt FROM outbox_event WHERE status != 'completed'",
    ).all()
    expect(uncompleted).toEqual([])
    const pharmacyRow = slice.database.driver.prepare(
      'SELECT status, attempt FROM outbox_event WHERE dedup_key = ?',
    ).get(pharmacyDedupKey) as { status: string; attempt: number }
    expect(pharmacyRow).toEqual({ status: 'completed', attempt: 1 })
  })

  it('mounts the 4 imaging/pathology asset-preview routes in diagnostics ONLY in sandbox world (not in live world)', async () => {
    const called: string[] = []
    const stubIdentity = {
      resolveSessionContext: async () => ({
        actor: {
          actorId: 'actor-admin',
          epoch: 'epoch-1',
          practitionerRoleId: 'practitioner-role-administrator',
          roleCode: 'administrator' as const,
          scenarioRunId: 'scenario-run-1',
          workspaceId: 'workspace-demo',
        },
        availableRoles: [],
        user: { email: 'admin@demo.clinmesh.local', id: 'user-admin', name: '管理员' },
      }),
    } as unknown as IdentityPort

    const stubDiagnostics = {
      describeImagingAsset: async () => {
        called.push('describeImagingAsset')
        return { assetId: 'img-1' }
      },
      readImagingAssetBlock: async () => {
        called.push('readImagingAssetBlock')
        return new Uint8Array([1, 2, 3])
      },
      describePathologyAsset: async () => {
        called.push('describePathologyAsset')
        return { assetId: 'path-1' }
      },
      readPathologyAssetTile: async () => {
        called.push('readPathologyAssetTile')
        return new Uint8Array([4, 5, 6])
      },
    } as unknown as DiagnosticsPort

    const previewPaths = [
      '/api/sim/v1/admin/imaging-assets/img-1',
      '/api/sim/v1/admin/imaging-assets/img-1/series/0/frames/0/blocks/0',
      '/api/sim/v1/admin/pathology-assets/path-1',
      '/api/sim/v1/admin/pathology-assets/path-1/series/0/levels/0/tiles/0/0',
    ] as const

    // sandbox router mounts all 4 asset-preview routes
    const sandboxRouter = createDiagnosticsRouter({
      identity: stubIdentity,
      diagnostics: stubDiagnostics,
      worldMode: 'sandbox',
    })
    for (const path of previewPaths) {
      const response = await sandboxRouter.request(path)
      expect(response.status).toBe(200)
    }
    expect(called).toEqual([
      'describeImagingAsset',
      'readImagingAssetBlock',
      'describePathologyAsset',
      'readPathologyAssetTile',
    ])

    // live router does NOT mount any of the 4 asset-preview routes
    called.length = 0
    const liveRouter = createDiagnosticsRouter({
      identity: stubIdentity,
      diagnostics: stubDiagnostics,
      worldMode: 'live',
    })
    for (const path of previewPaths) {
      const response = await liveRouter.request(path)
      expect(response.status).toBe(404)
    }
    expect(called).toEqual([])
  })

  it('throws clean errors on missing clinical_request_context and ZodError on corrupted diagnostic rows without raw casts', () => {
    const db = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: ':memory:' })
    try {
      applyMigrations(db)
      const repo = new DiagnosticsRepository(db)
      const scope = { workspaceId: 'ws-corrupt', epoch: 'epoch-1' }

      // Missing clinical_request_context throws a clear Error (not an awkward ZodError from parse(undefined))
      let missingContextError: unknown
      try {
        repo.findInpatientDispatchStatus(scope, 'req-missing', 'case-missing')
      } catch (error) {
        missingContextError = error
      }
      expect(missingContextError).toBeInstanceOf(Error)
      expect(missingContextError).not.toBeInstanceOf(z.ZodError)
      expect((missingContextError as Error).message).toContain('Clinical request context not found')

      // Corrupted SQLite row (e.g. blank case_id / invalid fields) throws ZodError BEFORE requestContext lookup instead of returning undefined
      db.driver.exec('PRAGMA foreign_keys = OFF')
      db.driver.prepare(`
        INSERT INTO laboratory_request (
          workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id,
          reference_json, service_snapshot_json, indication_code,
          service_request_id, execution_task_id, status, version, authored_by, authored_at
        ) VALUES (
          'ws-corrupt', 'epoch-1', 'req-corrupt-lab', '', 'laboratory', 'lab-cbc',
          '{}', NULL, '', 'sr-1', 'task-1', 'issued', 1, 'actor-doc', '2026-12-08T10:00:00Z'
        )
      `).run()
      db.driver.prepare(`
        INSERT INTO laboratory_request (
          workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id,
          reference_json, service_snapshot_json, indication_code,
          service_request_id, execution_task_id, status, version, authored_by, authored_at
        ) VALUES (
          'ws-corrupt', 'epoch-1', 'req-corrupt-exam', '', 'examination', 'exam-ecg',
          '{}', '{}', 'chest-pain', 'sr-2', 'task-2', 'issued', 1, 'actor-doc', '2026-12-08T10:00:00Z'
        )
      `).run()
      db.driver.prepare(`
        INSERT INTO examination_request_detail (
          workspace_id, epoch, request_id, exam_code, indication
        ) VALUES ('ws-corrupt', 'epoch-1', 'req-corrupt-exam', 'ecg-12-lead', '')
      `).run()
      db.driver.exec('PRAGMA foreign_keys = ON')

      expect(() => repo.findLaboratoryRequestCommandRow(scope, 'req-corrupt-lab')).toThrow(z.ZodError)
      expect(() => repo.findExaminationRequestRow(scope, 'req-corrupt-exam')).toThrow(z.ZodError)
    } finally {
      db.close()
    }
  })
})
