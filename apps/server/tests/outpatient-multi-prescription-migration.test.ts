import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  confirmDiagnosisResponseSchema,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  issuePrescriptionResponseSchema,
  prescriptionDraftResponseSchema,
} from '@clinmesh/contracts/his'
import {
  applyMigrations,
  backupDatabase,
  canonicalStateHash,
  expectedSchemaVersion,
  openClinMeshDatabase,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { WorkspaceRepository } from '../src/kernel/index.ts'
import { FinancialAcceptanceProvider } from './fixtures/complete-synthetic-outpatient.ts'
import { signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'
import { signInitialOutpatientDocument } from './fixtures/outpatient-order-gate.ts'
import { seedPatientChannelPrincipals } from './fixtures/patient-channel-migration.ts'
import { FAST_TEST_PASSWORD_HASHER, createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const MIGRATION = '0203_outpatient-multi-prescription.sql'
const NOW = '2026-08-24T09:00:00.000Z'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function createDatabaseAt0202(legacy: boolean) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-0203-migration-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const database = openClinMeshDatabase({
    databasePath: join(directory, 'hospital.sqlite'),
    busyTimeoutMs: 5000,
  })
  cleanups.push(async () => database.close())

  if (legacy) {
    const priorDir = join(directory, 'migrations')
    const sourceDir = resolve(import.meta.dirname, '../drizzle')
    await mkdir(priorDir)
    for (const file of await readdir(sourceDir)) {
      if (file < MIGRATION && file.endsWith('.sql')) {
        await copyFile(join(sourceDir, file), join(priorDir, file))
      }
    }
    applyMigrations(database, priorDir)
  } else {
    applyMigrations(database)
  }

  new WorkspaceRepository(database).install({
    workspaceId: 'w',
    workspaceName: '合成多处方迁移',
    epoch: 'e',
    scenarioId: 's',
    scenarioRunId: 'r',
    createdAt: NOW,
  })
  database.driver.exec(`
    UPDATE registration_number_authority SET authority_id = '00000000-0000-4000-8000-000000000803' WHERE singleton = 1;
    INSERT INTO scenario_epoch_state (workspace_id, epoch, scenario_run_id, scenario_id, deterministic_seed, virtual_time, clock_revision, initial_state_hash)
      VALUES ('w', 'e', 'r', 's', 1, '${NOW}', 1, 'initial');
    INSERT INTO outpatient_catalog (workspace_id, epoch, item_id, kind, code, name_zh, name_en)
      VALUES ('w', 'e', 'dept', 'department', 'D', '合成科', 'Synthetic');
    INSERT INTO outpatient_case (workspace_id, epoch, case_id, scenario_run_id, patient_id, registration_id, encounter_id, account_id, department_id, location_id, initial_task_id, status, arrived_at, updated_at)
      VALUES
        ('w', 'e', 'case-local', 'r', 'pat-1', 'reg-1', 'enc-1', 'acc-1', 'dept', 'loc', 'task-1', 'first-visit', '${NOW}', '${NOW}'),
        ('w', 'e', 'case-ext', 'r', 'pat-2', 'reg-2', 'enc-2', 'acc-2', 'dept', 'loc', 'task-2', 'first-visit', '${NOW}', '${NOW}');
    INSERT INTO prescription (workspace_id, epoch, prescription_id, case_id, prescription_number, status, version, authored_by, authored_at, signed_at${legacy ? '' : ', prescription_category, batch_id, batch_sequence, batch_total'})
      VALUES
        ('w', 'e', 'rx-local', 'case-local', 'CM-RX-0001', 'signed', 1, 'doctor', '${NOW}', '${NOW}'${legacy ? '' : ", 'western-or-patent', 'rx-local', 1, 1"}),
        ('w', 'e', 'rx-ext', 'case-ext', 'CM-RX-0002', 'signed', 1, 'doctor', '${NOW}', '${NOW}'${legacy ? '' : ", 'external', 'rx-ext', 1, 1"});
    INSERT INTO prescription_item (workspace_id, epoch, prescription_id, medication_request_id, medication_id, medication_snapshot_json, quantity, dose_text, frequency_code, route_code, course_days)
      VALUES
        ('w', 'e', 'rx-local', 'mr-local', 'med-1', '{"code":"MED1","display":"合成院内药"}', 10, '5 mg', 'QD', 'PO', 10),
        ('w', 'e', 'rx-ext', 'mr-ext', 'ref-1', '{"genericName":"合成外延参考药","strength":"10 mg"}', 5, '10 mg', 'QD', 'PO', 5);
  `)
  return { database, directory }
}

describe('0203_outpatient-multi-prescription migration', () => {
  it('从 0202 升级至 0203 回填处方类别与批次元数据、放开同病例多张有效处方约束，并与新建/备份恢复哈希一致', async () => {
    const { database, directory } = await createDatabaseAt0202(true)

    expect(applyMigrations(database)).toEqual({
      applied: [MIGRATION, '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    // Idempotent re-run
    expect(applyMigrations(database)).toEqual({
      applied: [],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(database.driver.pragma('foreign_key_check')).toEqual([])
    expect(database.driver.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])

    const rows = database.driver.prepare(`
      SELECT prescription_id, prescription_category, batch_id, batch_sequence, batch_total
      FROM prescription
      ORDER BY prescription_id ASC
    `).all()
    expect(rows).toEqual([
      {
        prescription_id: 'rx-ext',
        prescription_category: 'external',
        batch_id: 'rx-ext',
        batch_sequence: 1,
        batch_total: 1,
      },
      {
        prescription_id: 'rx-local',
        prescription_category: 'western-or-patent',
        batch_id: 'rx-local',
        batch_sequence: 1,
        batch_total: 1,
      },
    ])

    // Old unique index dropped; new composite index created
    expect(database.driver.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'prescription_active_case_idx'",
    ).all()).toEqual([])
    expect(database.driver.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'prescription_case_status_idx'",
    ).all()).toHaveLength(1)

    const { database: fresh } = await createDatabaseAt0202(false)
    seedPatientChannelPrincipals(fresh)
    seedPatientChannelPrincipals(database)
    expect(canonicalStateHash(database)).toBe(canonicalStateHash(fresh))

    // Backup & restore canonical state hash parity
    const backupPath = join(directory, 'backup.sqlite')
    const backup = await backupDatabase(database, backupPath)
    const restored = await restoreDatabase({
      authorityDatabasePath: database.databasePath,
      backupPath,
      destinationPath: join(directory, 'restored.sqlite'),
      busyTimeoutMs: 5000,
      expectedSchemaVersion: expectedSchemaVersion(),
    })
    expect(restored.canonicalStateHash).toBe(backup.canonicalStateHash)

    // Multiple active prescriptions per case allowed; CHECK constraints enforced
    database.driver.exec(`
      INSERT INTO prescription (
        workspace_id, epoch, prescription_id, case_id, prescription_number, status, version,
        authored_by, authored_at, signed_at, prescription_category, batch_id, batch_sequence, batch_total
      ) VALUES (
        'w', 'e', 'rx-local-2', 'case-local', 'CM-RX-0003', 'signed', 1,
        'doctor', '${NOW}', '${NOW}', 'western-or-patent', 'batch-2', 1, 2
      );
    `)
    expect(() => database.driver.exec(`
      INSERT INTO prescription (
        workspace_id, epoch, prescription_id, case_id, prescription_number, status, version,
        authored_by, authored_at, signed_at, prescription_category, batch_id, batch_sequence, batch_total
      ) VALUES (
        'w', 'e', 'rx-bad-cat', 'case-local', 'CM-RX-BAD1', 'signed', 1,
        'doctor', '${NOW}', '${NOW}', 'invalid-category', 'batch-bad', 1, 1
      );
    `)).toThrow(/CHECK/)
    expect(() => database.driver.exec(`
      INSERT INTO prescription (
        workspace_id, epoch, prescription_id, case_id, prescription_number, status, version,
        authored_by, authored_at, signed_at, prescription_category, batch_id, batch_sequence, batch_total
      ) VALUES (
        'w', 'e', 'rx-bad-seq', 'case-local', 'CM-RX-BAD2', 'signed', 1,
        'doctor', '${NOW}', '${NOW}', 'western-or-patent', 'batch-bad', 0, 1
      );
    `)).toThrow(/CHECK/)
  })

  it('历史单数 { draftVersion, prescription } 命令回执重放时无损归一化为复数 prescriptions[] 且不改写原回执', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-0203-replay-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      chatCompletionsProvider: new FinancialAcceptanceProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => runtime.close())

    const started = await startConsultationCase(runtime, password)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const encounterRef = `Encounter/${started.encounterId}`
    const startRes = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctor,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        expectedVersions: {
          [encounterRef]: started.encounterVersion,
          [`Task/${started.doctorTaskId}`]: '1',
        },
        input: {},
      }),
    })
    expect(startRes.status, await startRes.clone().text()).toBe(200)
    await signInitialOutpatientDocument(runtime, doctor, started.outpatientCaseId)
    const detailAfterSign = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, { headers: { cookie: doctor } })).json(),
    )
    const dxDraft = diagnosisDraftResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: doctor,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: detailAfterSign.encounter.versionId },
          input: { expectedDraftVersion: 0, entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary' }] },
        }),
      },
    )).json()).data
    const confirmed = confirmDiagnosisResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctor,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: detailAfterSign.encounter.versionId },
          input: { expectedDraftVersion: dxDraft.draftVersion },
        }),
      },
    )).json()).data

    const rxDraft = prescriptionDraftResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: doctor,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: confirmed.encounterVersion },
          input: {
            expectedDraftVersion: 0,
            items: [{
              catalogItemId: 'medication-oseltamivir',
              courseDays: 5,
              doseText: '75 mg',
              frequencyCode: 'BID',
              quantity: 10,
              routeCode: 'PO',
            }],
          },
        }),
      },
    )).json()).data

    const idemKey = `legacy-singular-issue-${randomUUID()}`
    const issueBody = JSON.stringify({
      expectedVersions: { [encounterRef]: confirmed.encounterVersion },
      input: { expectedDraftVersion: rxDraft.draftVersion },
    })
    const firstIssue = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctor,
          'idempotency-key': idemKey,
          origin: 'http://localhost',
        },
        body: issueBody,
      },
    )
    expect(firstIssue.status, await firstIssue.clone().text()).toBe(200)
    const firstParsed = issuePrescriptionResponseSchema.parse(await firstIssue.json())
    const issuedRx = firstParsed.data.prescriptions[0]!

    // Downgrade the persisted command_receipt JSON to legacy pre-0203 singular shape { draftVersion, prescription }
    const receiptRow = runtime.database.driver.prepare(
      "SELECT response_json FROM command_receipt WHERE operation = 'encounter.issue-prescription' AND idempotency_key = ?",
    ).get(idemKey) as { response_json: string }
    const originalReceipt = JSON.parse(receiptRow.response_json) as Record<string, unknown>
    const legacyReceiptJson = JSON.stringify({
      ...originalReceipt,
      data: {
        draftVersion: firstParsed.data.draftVersion,
        prescription: issuedRx,
      },
    })
    runtime.database.driver.prepare(
      "UPDATE command_receipt SET response_json = ? WHERE operation = 'encounter.issue-prescription' AND idempotency_key = ?",
    ).run(legacyReceiptJson, idemKey)

    // Replay the exact same command: must normalize to plural prescriptions[] without mutating stored receipt
    const replay = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctor,
          'idempotency-key': idemKey,
          origin: 'http://localhost',
        },
        body: issueBody,
      },
    )
    expect(replay.status, await replay.clone().text()).toBe(200)
    const replayedParsed = issuePrescriptionResponseSchema.parse(await replay.json())
    expect(replayedParsed.data).toEqual({
      draftVersion: firstParsed.data.draftVersion,
      prescriptions: [issuedRx],
    })
    const storedAfter = runtime.database.driver.prepare(
      "SELECT response_json FROM command_receipt WHERE operation = 'encounter.issue-prescription' AND idempotency_key = ?",
    ).get(idemKey) as { response_json: string }
    expect(storedAfter.response_json).toBe(legacyReceiptJson)
  }, 60_000)
})
