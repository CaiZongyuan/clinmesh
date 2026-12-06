import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import {
  stagedDraftEditDiffRecordSchema,
  trajectoryDetailSchema,
  trajectoryListResponseSchema,
} from '@clinmesh/contracts/clinical-trajectory'
import {
  patientRecordListResponseSchema,
  patientRecordSnapshotDetailSchema,
} from '@clinmesh/contracts/patient-record'
import { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import { LocalFsBlobStore } from '@clinmesh/data-foundation/storage'
import {
  createClinicalDataReadAdapter,
  inferImagingModality,
} from '../src/composition/clinical-data-adapter.ts'
import {
  applyMigrations,
  openClinMeshDatabase,
  type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  DomainEventBus,
  OutboxHandlerRegistry,
  PortRegistry,
  type ActorContext,
  type ModuleRegistrationContext,
} from '../src/kernel/index.ts'
import {
  CLINICAL_DATA_MODULE_METADATA,
  CLINICAL_DATA_PORT,
  ClinicalDataService,
  canonicalHash,
  computeStagedDraftFieldDiffs,
  createClinicalDataModule,
  createClinicalDataRouter,
  scrubClinicalPayload,
} from '../src/modules/clinical-data/index.ts'
import { DATA_GOVERNANCE_PORT, type DataGovernancePort } from '../src/modules/data-governance/ports.ts'
import { IDENTITY_PORT, IdentityError, type IdentityPort } from '../src/modules/identity/ports.ts'

const TRUSTED_ORIGIN = 'http://localhost'
const WORKSPACE_ID = 'workspace-demo'
const EPOCH_1 = 'epoch-1'
const EPOCH_2 = 'epoch-2'
const PATIENT_ID = 'pat-pci-001'
const ENCOUNTER_ID = 'enc-pci-001'
const CASE_ID = 'case-pci-001'
const RUN_ID = 'run-pci-001'
const SESSION_ID = 'sess-pci-001'
const CLINICIAN_ACTOR_ID = 'actor-clinician-1'

interface TestHarness {
  readonly dir: string
  readonly db: ClinMeshDatabase
  readonly catalog: DataCatalogStore
  readonly blobStore: LocalFsBlobStore
  readonly service: ClinicalDataService
  readonly app: Hono
  readonly setActiveEpoch: (epoch: string) => void
  readonly advanceClockMs: (deltaMs: number) => void
  close(): Promise<void>
}

const activeHarnesses: TestHarness[] = []

afterEach(async () => {
  await Promise.all(activeHarnesses.splice(0).map(h => h.close()))
})

function createStubIdentityPort(getActiveEpoch: () => string): IdentityPort {
  const resolveActor = async (headers: Headers): Promise<ActorContext> => {
    const auth = headers.get('x-test-actor')
    if (!auth) {
      throw new IdentityError('AUTHENTICATION_REQUIRED', 'Authentication required')
    }
    const workspaceId = headers.get('x-test-workspace') ?? WORKSPACE_ID
    const roleCode = headers.get('x-test-role') ?? 'outpatient-doctor'
    return {
      actorId: auth,
      workspaceId,
      epoch: getActiveEpoch(),
      roleCode,
      practitionerId: 'prac-1',
      practitionerRoleId: 'pr-1',
      scenarioRunId: RUN_ID,
      actorType: 'human',
      userAccountId: 'user-1',
      sessionId: 'auth-sess-1',
      organizationId: 'org-1',
      locationId: 'loc-1',
    } as unknown as ActorContext
  }

  return {
    assertTrustedMutation(headers: Headers) {
      const origin = headers.get('origin')
      if (origin !== TRUSTED_ORIGIN) {
        throw new IdentityError('CSRF_REJECTED', 'Untrusted mutation origin')
      }
    },
    resolveRequestActor: (headers: Headers) => resolveActor(headers),
  } as unknown as IdentityPort
}

function expectValidParquetMagic(bytes: Uint8Array): void {
  expect(bytes.byteLength).toBeGreaterThanOrEqual(8)
  const header = new TextDecoder().decode(bytes.subarray(0, 4))
  const footer = new TextDecoder().decode(bytes.subarray(bytes.byteLength - 4))
  expect(header).toBe('PAR1')
  expect(footer).toBe('PAR1')
}

async function createTestHarness(): Promise<TestHarness> {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-data-'))
  const db = openClinMeshDatabase({
    databasePath: join(dir, 'clinmesh.sqlite'),
    busyTimeoutMs: 5_000,
  })
  applyMigrations(db)

  const catalog = new DataCatalogStore({
    databasePath: join(dir, 'clinmesh-catalog.sqlite'),
  })
  const blobStore = new LocalFsBlobStore(join(dir, 'blobs'))

  let currentEpoch = EPOCH_1
  let clockMs = Date.parse('2026-12-06T08:00:00.000Z')
  const now = () => new Date(clockMs)

  const readPort = createClinicalDataReadAdapter({ database: db })
  const service = new ClinicalDataService({
    database: db,
    readPort,
    blobStore,
    catalogStore: catalog,
    now,
  })

  const identity = createStubIdentityPort(() => currentEpoch)
  const app = new Hono()
  app.route('/', createClinicalDataRouter({ identity, clinicalData: service }))

  const harness: TestHarness = {
    dir,
    db,
    catalog,
    blobStore,
    service,
    app,
    setActiveEpoch(epoch: string) {
      currentEpoch = epoch
    },
    advanceClockMs(deltaMs: number) {
      clockMs += deltaMs
    },
    async close() {
      catalog.close()
      db.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
  activeHarnesses.push(harness)
  return harness
}

function seedBaselineClinicalWorkflow(db: ClinMeshDatabase): void {
  const driver = db.driver

  driver.prepare(
    `INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
     VALUES (?, ?, ?, 1, ?)`,
  ).run(WORKSPACE_ID, '测试教学医院', EPOCH_1, '2026-12-06T07:00:00.000Z')

  driver.prepare(
    `INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
     VALUES (?, ?, 'active', 'scenario-pci', ?, ?)`,
  ).run(WORKSPACE_ID, EPOCH_1, '2026-12-06T07:00:00.000Z', '2026-12-06T07:00:00.000Z')

  driver.prepare(
    `INSERT INTO scenario_run (workspace_id, epoch, scenario_run_id, scenario_id, status, started_at)
     VALUES (?, ?, ?, 'scenario-pci', 'active', ?)`,
  ).run(WORKSPACE_ID, EPOCH_1, RUN_ID, '2026-12-06T07:05:00.000Z')

  driver.prepare(
    `INSERT INTO scenario_definition (scenario_id, version, kind, schema_version)
     VALUES ('scenario-pci', '1.0.0', 'candidate', '1')`,
  ).run()

  driver.prepare(
    `INSERT INTO scenario_epoch_state (
       workspace_id, epoch, scenario_run_id, scenario_id,
       deterministic_seed, virtual_time, clock_revision, initial_state_hash
     ) VALUES (?, ?, ?, 'scenario-pci', 42, ?, 1, ?)`,
  ).run(WORKSPACE_ID, EPOCH_1, RUN_ID, '2026-12-06T08:00:00.000Z', '0'.repeat(64))

  driver.prepare(
    `INSERT INTO outpatient_catalog (workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen, version, active, config_json)
     VALUES (?, ?, 'dept-cardio', 'department', 'CARD', '心血管内科', 'Cardiology', 0, 1, 1, '{}')`,
  ).run(WORKSPACE_ID, EPOCH_1)

  driver.prepare(
    `INSERT INTO outpatient_case (
       workspace_id, epoch, case_id, scenario_run_id, patient_id, registration_id,
       encounter_id, account_id, department_id, location_id, initial_task_id,
       status, version, arrived_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'reg-1', ?, 'acct-1', 'dept-cardio', 'loc-1', 'triage-1', 'completed', 1, ?, ?)`,
  ).run(
    WORKSPACE_ID,
    EPOCH_1,
    CASE_ID,
    RUN_ID,
    PATIENT_ID,
    ENCOUNTER_ID,
    '2026-12-06T07:10:00.000Z',
    '2026-12-06T07:55:00.000Z',
  )

  driver.prepare(
    `INSERT INTO consultation (workspace_id, epoch, case_id, version)
     VALUES (?, ?, ?, 3)`,
  ).run(WORKSPACE_ID, EPOCH_1, CASE_ID)

  driver.prepare(
    `INSERT INTO consultation_turn (
       workspace_id, epoch, turn_id, case_id, sequence, speaker, kind, source,
       message_text, actor_id, recorded_at
     ) VALUES
     (?, ?, 'turn-1', ?, 1, 'doctor', 'text', 'doctor-typed', '请问胸痛持续多久，有无放射痛？', ?, '2026-12-06T07:15:00.000Z'),
     (?, ?, 'turn-2', ?, 2, 'patient', 'text', 'patient-agent', '活动后胸骨后压榨样痛 3 小时，伴出汗。', NULL, '2026-12-06T07:16:00.000Z')`,
  ).run(WORKSPACE_ID, EPOCH_1, CASE_ID, CLINICIAN_ACTOR_ID, WORKSPACE_ID, EPOCH_1, CASE_ID)

  // FHIR R5 resources covering history, encounter, treatment, perioperative, and discharge
  const fhirResources: Array<{ type: string; id: string; updated: string; content: Record<string, unknown> }> = [
    {
      type: 'Patient',
      id: PATIENT_ID,
      updated: '2026-12-06T07:10:00.000Z',
      content: {
        resourceType: 'Patient',
        id: PATIENT_ID,
        name: [{ text: '张测试' }],
        gender: 'male',
        birthDate: '1965-05-12',
        identifier: [{ system: 'urn:clinmesh:mrn', value: 'MRN-0001' }],
      },
    },
    {
      type: 'Encounter',
      id: ENCOUNTER_ID,
      updated: '2026-12-06T07:12:00.000Z',
      content: {
        resourceType: 'Encounter',
        id: ENCOUNTER_ID,
        status: 'completed',
        subject: { reference: `Patient/${PATIENT_ID}` },
        actualPeriod: { start: '2026-12-06T07:10:00.000Z', end: '2026-12-06T07:55:00.000Z' },
        serviceType: [{ concept: { text: '心血管内科门诊' } }],
      },
    },
    {
      type: 'Condition',
      id: 'cond-htn-history',
      updated: '2026-12-06T07:14:00.000Z',
      content: {
        resourceType: 'Condition',
        id: 'cond-htn-history',
        subject: { reference: `Patient/${PATIENT_ID}` },
        encounter: { reference: `Encounter/${ENCOUNTER_ID}` },
        category: [{ coding: [{ code: 'problem-list-item', display: '既往史' }] }],
        code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'I10', display: '原发性高血压' }] },
        verificationStatus: { coding: [{ code: 'confirmed' }] },
        onsetDateTime: '2018-01-01T00:00:00.000Z',
        recordedDate: '2026-12-06T07:14:00.000Z',
      },
    },
    {
      type: 'Observation',
      id: 'obs-troponin',
      updated: '2026-12-06T07:25:00.000Z',
      content: {
        resourceType: 'Observation',
        id: 'obs-troponin',
        status: 'final',
        subject: { reference: `Patient/${PATIENT_ID}` },
        encounter: { reference: `Encounter/${ENCOUNTER_ID}` },
        code: { coding: [{ system: 'http://loinc.org', code: '49563-0', display: '高敏肌钙蛋白I' }] },
        effectiveDateTime: '2026-12-06T07:20:00.000Z',
        issued: '2026-12-06T07:25:00.000Z',
        valueQuantity: { value: 0.42, unit: 'ng/mL' },
      },
    },
    {
      type: 'Procedure',
      id: 'proc-pci',
      updated: '2026-12-06T07:35:00.000Z',
      content: {
        resourceType: 'Procedure',
        id: 'proc-pci',
        status: 'completed',
        subject: { reference: `Patient/${PATIENT_ID}` },
        encounter: { reference: `Encounter/${ENCOUNTER_ID}` },
        code: { text: '经皮冠状动脉介入治疗 (PCI)' },
        occurrenceDateTime: '2026-12-06T07:30:00.000Z',
      },
    },
    {
      type: 'MedicationRequest',
      id: 'med-aspirin',
      updated: '2026-12-06T07:40:00.000Z',
      content: {
        resourceType: 'MedicationRequest',
        id: 'med-aspirin',
        status: 'active',
        intent: 'order',
        subject: { reference: `Patient/${PATIENT_ID}` },
        encounter: { reference: `Encounter/${ENCOUNTER_ID}` },
        medication: { concept: { text: '阿司匹林肠溶片 100mg qd' } },
        authoredOn: '2026-12-06T07:40:00.000Z',
      },
    },
    {
      type: 'DiagnosticReport',
      id: 'dr-ecg',
      updated: '2026-12-06T07:22:00.000Z',
      content: {
        resourceType: 'DiagnosticReport',
        id: 'dr-ecg',
        status: 'final',
        subject: { reference: `Patient/${PATIENT_ID}` },
        encounter: { reference: `Encounter/${ENCOUNTER_ID}` },
        code: { text: '12导联心电图' },
        issued: '2026-12-06T07:22:00.000Z',
        conclusion: 'V2-V4 导联 ST 段压低',
      },
    },
    {
      type: 'Composition',
      id: 'comp-discharge',
      updated: '2026-12-06T07:50:00.000Z',
      content: {
        resourceType: 'Composition',
        id: 'comp-discharge',
        status: 'final',
        title: '出院小结',
        subject: { reference: `Patient/${PATIENT_ID}` },
        encounter: { reference: `Encounter/${ENCOUNTER_ID}` },
        date: '2026-12-06T07:50:00.000Z',
      },
    },
  ]

  const insertFhir = driver.prepare(
    `INSERT INTO fhir_resource (
       workspace_id, epoch, resource_type, resource_id, version_id,
       last_updated, owner_kind, deleted, content_json, content_hash
     ) VALUES (?, ?, ?, ?, 1, ?, 'his', 0, ?, ?)`,
  )
  for (const res of fhirResources) {
    insertFhir.run(
      WORKSPACE_ID,
      EPOCH_1,
      res.type,
      res.id,
      res.updated,
      JSON.stringify(res.content),
      'a'.repeat(64),
    )
  }

  // Read-only imaging study metadata ref (NO pixels, NO imaging_case_binding)
  driver.prepare(
    `INSERT INTO clinical_request_context (
       workspace_id, epoch, case_id, outpatient_case_id, patient_id, encounter_id
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(WORKSPACE_ID, EPOCH_1, CASE_ID, CASE_ID, PATIENT_ID, ENCOUNTER_ID)

  driver.prepare(
    `INSERT INTO laboratory_request (
       workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id,
       indication_code, service_request_id, execution_task_id,
       status, version, authored_by, authored_at, reported_at, service_snapshot_json
     ) VALUES (?, ?, 'req-img-1', ?, 'imaging', 'svc-ct', 'chest-pain', 'sr-img-1', 'task-img-1', 'reported', 1, ?, ?, ?, '{}')`,
  ).run(WORKSPACE_ID, EPOCH_1, CASE_ID, CLINICIAN_ACTOR_ID, '2026-12-06T07:18:00.000Z', '2026-12-06T07:25:00.000Z')

  driver.prepare(
    `INSERT INTO imaging_study (
       workspace_id, epoch, study_id, request_id, case_id, exam_code,
       study_instance_uid, asset_id, asset_output_json, performed_at
     ) VALUES (?, ?, 'study-ct-1', 'req-img-1', ?, 'chest-ct-plain', '1.2.840.10008.999', 'asset-ct-1', ?, ?)`,
  ).run(
    WORKSPACE_ID,
    EPOCH_1,
    CASE_ID,
    JSON.stringify({ sha256: 'b'.repeat(64), byteLength: 4096 }),
    '2026-12-06T07:24:00.000Z',
  )

  // Seed Agent workflow tables + Action Trace + Audit Log + Model Usage Attempt
  driver.prepare(
    `INSERT INTO agent_page_context (
       workspace_id, epoch, context_id, scope_key, scenario_run_id, user_account_id,
       actor_id, practitioner_role_id, role_code, dsh_session_id, client_id,
       client_revision, view_id, view_revision, claim_json, allowed_operation_ids_json,
       status, issued_at, expires_at
     ) VALUES (?, ?, 'ctx-1', 'outpatient:enc-pci-001', ?, 'user-1', ?, 'pr-1', 'outpatient-doctor', ?, 'client-1', 1, 'view-1', 'v1', '{}', '["clinical-document.sign"]', 'active', ?, ?)`,
  ).run(
    WORKSPACE_ID,
    EPOCH_1,
    RUN_ID,
    CLINICIAN_ACTOR_ID,
    SESSION_ID,
    '2026-12-06T07:28:00.000Z',
    '2026-12-06T09:28:00.000Z',
  )

  driver.prepare(
    `INSERT INTO audit_log (
       workspace_id, epoch, audit_id, sequence, previous_hash, current_hash,
       real_timestamp, actor_id, practitioner_id, practitioner_role_id, role_code,
       scenario_run_id, operation, outcome, request_hash
     ) VALUES (?, ?, 'audit-sign-1', 1, 'genesis', 'hash-1', ?, ?, 'prac-1', 'pr-1', 'outpatient-doctor', ?, 'clinical-document.sign', 'succeeded', 'req-hash-1')`,
  ).run(WORKSPACE_ID, EPOCH_1, '2026-12-06T07:45:00.000Z', CLINICIAN_ACTOR_ID, RUN_ID)

  driver.prepare(
    `INSERT INTO action_trace (
       workspace_id, epoch, scenario_run_id, trace_id, sequence, actor_id,
       operation, outcome, effect_json, virtual_timestamp, request_id
     ) VALUES (?, ?, ?, 'trace-sign-1', 1, ?, 'clinical-document.sign', 'succeeded', ?, ?, 'req-sign-1')`,
  ).run(
    WORKSPACE_ID,
    EPOCH_1,
    RUN_ID,
    CLINICIAN_ACTOR_ID,
    JSON.stringify({ effects: [{ reference: 'Composition/comp-discharge' }] }),
    '2026-12-06T07:45:00.000Z',
  )

  driver.prepare(
    `INSERT INTO agent_tool_call (
       workspace_id, epoch, dsh_session_id, call_id, context_id, scenario_run_id,
       operation_id, request_id, audit_id, trace_id, proposal_id, status,
       input_hash, result_json, started_at, completed_at
     ) VALUES (?, ?, ?, 'call-draft-1', 'ctx-1', ?, 'clinical-document.draft', 'req-sign-1', 'audit-sign-1', 'trace-sign-1', 'prop-1', 'completed', 'in-hash-1', ?, ?, ?)`,
  ).run(
    WORKSPACE_ID,
    EPOCH_1,
    SESSION_ID,
    RUN_ID,
    JSON.stringify({ draftReady: true }),
    '2026-12-06T07:30:00.000Z',
    '2026-12-06T07:31:00.000Z',
  )

  driver.prepare(
    `INSERT INTO agent_proposal (
       workspace_id, epoch, proposal_id, context_id, dsh_session_id, call_id,
       operation_id, plan_hash, proposal_json, status, created_at
     ) VALUES (?, ?, 'prop-1', 'ctx-1', ?, 'call-draft-1', 'clinical-document.sign', 'plan-hash-1', ?, 'approved', ?)`,
  ).run(
    WORKSPACE_ID,
    EPOCH_1,
    SESSION_ID,
    JSON.stringify({
      chiefComplaint: '胸闷 2 小时',
      assessment: '疑似冠心病',
    }),
    '2026-12-06T07:32:00.000Z',
  )

  driver.prepare(
    `INSERT INTO agent_review_decision (
       workspace_id, epoch, decision_id, proposal_id, human_actor_id,
       decision, command_request_id, decided_at
     ) VALUES (?, ?, 'dec-1', 'prop-1', ?, 'approved', 'req-sign-1', ?)`,
  ).run(WORKSPACE_ID, EPOCH_1, CLINICIAN_ACTOR_ID, '2026-12-06T07:42:00.000Z')

  driver.prepare(
    `INSERT INTO model_usage_attempt (
       attempt_id, workspace_id, epoch, case_id, feature, provider,
       requested_model, actual_model, status, started_at, record_json
     ) VALUES (?, ?, ?, ?, 'doctor_delegation', 'openai-compatible', 'gpt-4.1-mini', 'gpt-4.1-mini-2026-04', 'succeeded', ?, ?)`,
  ).run(
    'mu-1',
    WORKSPACE_ID,
    EPOCH_1,
    CASE_ID,
    '2026-12-06T07:29:50.000Z',
    JSON.stringify({
      context: { encounterId: ENCOUNTER_ID },
      usage: { inputTokens: 1280, outputTokens: 320 },
      durationMs: 840,
      ttftMs: 185,
    }),
  )
}

describe('M1 clinical-data projections (Patient Record Snapshot v1 & Collaboration Trajectory v1)', () => {
  it('projects Patient Record Snapshot v1 with deterministic canonical contentHash on repeat export', async () => {
    const harness = await createTestHarness()
    seedBaselineClinicalWorkflow(harness.db)

    const headers = {
      'x-test-actor': CLINICIAN_ACTOR_ID,
      origin: TRUSTED_ORIGIN,
      'content-type': 'application/json',
    }

    const firstRes = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        patientId: PATIENT_ID,
        encounterId: ENCOUNTER_ID,
      }),
    })
    expect(firstRes.status).toBe(201)
    const first = patientRecordSnapshotDetailSchema.parse(await firstRes.json())

    expect(first.manifest.schemaVersion).toBe('clinmesh.patient-record.v1')
    expect(first.manifest.sourceEpoch).toBe(EPOCH_1)
    expect(first.manifest.nature).toBe('simulated')
    expect(first.manifest.classification).toBe('synthetic')
    expect(first.patient.displayName).toBe('张测试')
    expect(first.conversations).toHaveLength(2)
    expect(first.mediaRefs).toHaveLength(1)
    expect(first.mediaRefs[0]?.sha256).toBe('b'.repeat(64))
    expect(first.manifest.counts.fhirResources).toBe(8)
    expect(first.manifest.coverage.stages).toEqual(
      expect.arrayContaining(['history', 'encounter', 'perioperative', 'treatment', 'discharge']),
    )
    expect(first.manifest.files.map(f => f.path)).toEqual(
      expect.arrayContaining([
        'patient.json',
        'timeline.json',
        'timeline.ndjson',
        'timeline.parquet',
        'conversations.jsonl',
        'media-refs.json',
        'field-derivations.json',
        'fhir/Patient.ndjson',
        'fhir/Encounter.ndjson',
        'fhir/Observation.ndjson',
        'fhir/Procedure.ndjson',
      ]),
    )
    const timelineParquetFile = first.manifest.files.find(f => f.path === 'timeline.parquet')
    expect(timelineParquetFile?.format).toBe('parquet')
    expect(timelineParquetFile?.mediaType).toBe('application/vnd.apache.parquet')
    const recPrefix = first.blobKey.slice(0, first.blobKey.lastIndexOf('/'))
    expect(first.blobKey).toContain(`clinical-data/patient-records/${WORKSPACE_ID}/`)
    expect(first.blobKey).toContain(`-${first.manifest.contentHash.slice(0, 12)}/manifest.json`)
    expectValidParquetMagic(await harness.blobStore.get(`${recPrefix}/timeline.parquet`))

    // Registered immutably in DataCatalogStore
    const catalogAsset = harness.catalog.getAsset(first.assetId, first.assetVersion)
    expect(catalogAsset).toBeDefined()
    expect(catalogAsset?.manifest.packKind).toBe('patient-record-snapshot')
    expect(catalogAsset?.manifest.nature).toBe('simulated')
    expect(catalogAsset?.manifest.usagePolicy?.read).toBe('allow')

    // Advance wall clock and re-export identical frozen state -> contentHash MUST match deterministically
    harness.advanceClockMs(60_000)
    const secondRes = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        patientId: PATIENT_ID,
        encounterId: ENCOUNTER_ID,
      }),
    })
    expect(secondRes.status).toBe(201)
    const second = patientRecordSnapshotDetailSchema.parse(await secondRes.json())

    expect(second.manifest.contentHash).toBe(first.manifest.contentHash)
    expect(second.manifest.createdAt).not.toBe(first.manifest.createdAt)
  })

  it('projects Collaboration Trajectory v1 causal chain, actor separation, staged draft diffs, and model usage stats', async () => {
    const harness = await createTestHarness()
    seedBaselineClinicalWorkflow(harness.db)

    const headers = {
      'x-test-actor': CLINICIAN_ACTOR_ID,
      origin: TRUSTED_ORIGIN,
      'content-type': 'application/json',
    }

    // 1. Export Patient Record Snapshot first so we can link the trajectory to it
    const recordRes = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers,
      body: JSON.stringify({ patientId: PATIENT_ID, encounterId: ENCOUNTER_ID }),
    })
    expect(recordRes.status).toBe(201)
    const record = patientRecordSnapshotDetailSchema.parse(await recordRes.json())

    // 2. Clinician edits 2 fields in Agent Staged Draft before approving & signing
    const diffRes = await harness.app.request('/api/clinical-data/v1/draft-edits', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: SESSION_ID,
        encounterId: ENCOUNTER_ID,
        patientId: PATIENT_ID,
        targetKind: 'outpatient-clinical-document',
        initiatorId: `agent-session:${SESSION_ID}`,
        commandId: 'req-sign-1',
        agentProposed: {
          chiefComplaint: '胸闷 2 小时',
          assessment: '疑似冠心病',
          plan: '口服阿司匹林',
        },
        humanEdited: {
          chiefComplaint: '胸骨后压榨样痛 3 小时伴出汗',
          assessment: '急性非ST段抬高型心肌梗死',
          plan: '口服阿司匹林',
        },
        finalCommitted: {
          chiefComplaint: '胸骨后压榨样痛 3 小时伴出汗',
          assessment: '急性非ST段抬高型心肌梗死',
          plan: '口服阿司匹林',
        },
      }),
    })
    expect(diffRes.status).toBe(201)
    const diffRecord = stagedDraftEditDiffRecordSchema.parse(await diffRes.json())
    expect(diffRecord.fieldDiffs).toHaveLength(2)
    expect(diffRecord.totalProposedFields).toBe(3)
    expect(diffRecord.changedFieldCount).toBe(2)
    expect(diffRecord.editDiffRatio).toBe(0.6667)

    // 3. Export Collaboration Trajectory linked to Patient Record Snapshot
    const trajRes = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        runId: RUN_ID,
        encounterId: ENCOUNTER_ID,
        patientId: PATIENT_ID,
        sessionId: SESSION_ID,
        patientRecordExportId: record.exportId,
      }),
    })
    expect(trajRes.status).toBe(201)
    const trajectory = trajectoryDetailSchema.parse(await trajRes.json())

    expect(trajectory.manifest.schemaVersion).toBe('clinmesh.trajectory.v1')
    expect(trajectory.manifest.patientRecordRef).toEqual({
      id: record.assetId,
      version: record.assetVersion,
    })
    expect(trajectory.manifest.counts.draftEditDiffs).toBe(1)
    expect(trajectory.manifest.counts.averageEditDiffRatio).toBe(0.6667)

    const eventsParquetFile = trajectory.manifest.files.find(f => f.path === 'events.parquet')
    expect(eventsParquetFile?.format).toBe('parquet')
    expect(eventsParquetFile?.mediaType).toBe('application/vnd.apache.parquet')
    const trajPrefix = trajectory.blobKey.slice(0, trajectory.blobKey.lastIndexOf('/'))
    expect(trajectory.blobKey).toContain(`clinical-data/trajectories/${WORKSPACE_ID}/`)
    expectValidParquetMagic(await harness.blobStore.get(`${trajPrefix}/events.parquet`))

    const byKind = (kind: string) => trajectory.events.find(e => e.kind === kind)
    const commEvent = byKind('communication')
    const toolCallEvent = byKind('tool-call')
    const toolResultEvent = byKind('tool-result')
    const proposalEvent = byKind('proposal')
    const draftEditEvent = byKind('draft-edit')
    const approvalEvent = byKind('approval')
    const commandEvent = byKind('command')
    const stateChangeEvent = byKind('state-change')

    expect(commEvent).toBeDefined()
    expect(toolCallEvent).toBeDefined()
    expect(toolResultEvent?.parentEventId).toBe(toolCallEvent?.eventId)
    expect(proposalEvent?.parentEventId).toBe(toolCallEvent?.eventId)
    expect(draftEditEvent?.parentEventId).toBe(proposalEvent?.eventId)
    expect(approvalEvent?.parentEventId).toBe(draftEditEvent?.eventId)
    expect(commandEvent?.parentEventId).toBe(approvalEvent?.eventId)
    expect(stateChangeEvent?.parentEventId).toBe(commandEvent?.eventId)

    // Role separation without altering legal HIS Actor
    expect(commandEvent?.actor.id).toBe(CLINICIAN_ACTOR_ID)
    expect(commandEvent?.executorRef).toBe(CLINICIAN_ACTOR_ID)
    expect(commandEvent?.initiatorRef).toBe(`agent-session:${SESSION_ID}`)
    expect(commandEvent?.approverRef).toBe(CLINICIAN_ACTOR_ID)

    // Model usage stats attached from model_usage_attempt
    expect(toolCallEvent?.runtime).toEqual({
      modelVersion: 'gpt-4.1-mini-2026-04',
      provider: 'openai-compatible',
      promptTokens: 1280,
      completionTokens: 320,
      latencyMs: 840,
      ttftMs: 185,
    })

    // DataCatalogStore registration + upstream lineage link to Patient Record Snapshot
    const trajCatalogAsset = harness.catalog.getAsset(trajectory.assetId, trajectory.assetVersion)
    expect(trajCatalogAsset?.manifest.packKind).toBe('collaboration-trajectory')
    const lineage = harness.catalog.getUpstreamLineage(trajectory.assetId)
    expect(lineage.nodes).toContain(record.assetId)

    // Repeat export has deterministic canonical contentHash
    harness.advanceClockMs(30_000)
    const repeatRes = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        runId: RUN_ID,
        encounterId: ENCOUNTER_ID,
        patientId: PATIENT_ID,
        sessionId: SESSION_ID,
        patientRecordExportId: record.exportId,
      }),
    })
    expect(repeatRes.status).toBe(201)
    const repeated = trajectoryDetailSchema.parse(await repeatRes.json())
    expect(repeated.manifest.contentHash).toBe(trajectory.manifest.contentHash)
  })

  it('scrubs ALL Case Truth, private CoT/thinking, private media bindings, and credentials (negative security test)', async () => {
    const harness = await createTestHarness()
    seedBaselineClinicalWorkflow(harness.db)

    const CANARY_TRUTH = 'CANARY_CASE_TRUTH_HIDDEN_AORTIC_DISSECTION'
    const CANARY_COT = 'CANARY_PRIVATE_COT_STEP_BY_STEP_THINKING'
    const CANARY_INLINE_COT = 'CANARY_INLINE_THINK_TAG_SECRET'
    const CANARY_BEARER = 'sk-live-CANARYSUPERSECRET999999'
    const CANARY_COOKIE = 'CANARY_SESSION_COOKIE_VALUE_777'
    const CANARY_API_KEY = 'AIzaSyCANARYGOOGLEKEY123456789012345678'

    // 1. Seed actual scenario_hidden_fact row to confirm adapter never queries Case Truth table
    harness.db.driver.prepare(
      `INSERT INTO scenario_hidden_fact (workspace_id, epoch, fact_code, value_json)
       VALUES (?, ?, 'fact-secret-1', ?)`,
    ).run(WORKSPACE_ID, EPOCH_1, JSON.stringify({ hiddenFact: CANARY_TRUTH }))

    // 2. Poison FHIR Observation, agent proposal, tool result, and pi_entries with CoT, Case Truth, and credentials
    harness.db.driver.prepare(
      `UPDATE fhir_resource
       SET content_json = ?
       WHERE workspace_id = ? AND epoch = ? AND resource_type = 'Observation' AND resource_id = 'obs-troponin'`,
    ).run(
      JSON.stringify({
        resourceType: 'Observation',
        id: 'obs-troponin',
        status: 'final',
        subject: { reference: `Patient/${PATIENT_ID}` },
        encounter: { reference: `Encounter/${ENCOUNTER_ID}` },
        code: { text: `高敏肌钙蛋白I Authorization: Bearer ${CANARY_BEARER}` },
        caseTruth: { diagnosis: CANARY_TRUTH },
        imagingCaseBinding: { localPath: '/secret/dicom/raw.dcm' },
        pixelData: 'BASE64_RAW_PIXEL_BYTES',
        effectiveDateTime: '2026-12-06T07:20:00.000Z',
        valueQuantity: { value: 0.42, unit: 'ng/mL' },
      }),
      WORKSPACE_ID,
      EPOCH_1,
    )

    harness.db.driver.prepare(
      `UPDATE agent_proposal
       SET proposal_json = ?
       WHERE workspace_id = ? AND epoch = ? AND proposal_id = 'prop-1'`,
    ).run(
      JSON.stringify({
        thinking: CANARY_COT,
        reasoning_content: CANARY_COT,
        chainOfThought: CANARY_COT,
        caseTruth: CANARY_TRUTH,
        apiKey: CANARY_API_KEY,
        cookie: `better-auth.session_token=${CANARY_COOKIE}`,
        summary: `<think>${CANARY_INLINE_COT}</think> 建议尽快行冠脉造影 Bearer ${CANARY_BEARER}`,
      }),
      WORKSPACE_ID,
      EPOCH_1,
    )

    // 3. Create minimal pi-durable tables containing a thinking block & credential string
    harness.db.driver.exec(`
      CREATE TABLE IF NOT EXISTS pi_documents (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        owner_id INTEGER NOT NULL,
        retired_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_document_revisions (
        document_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        content TEXT NOT NULL,
        PRIMARY KEY (document_id, seq)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_entries (
        id INTEGER PRIMARY KEY,
        conversation_id INTEGER NOT NULL,
        record TEXT NOT NULL
      ) STRICT;
    `)
    harness.db.driver.prepare(
      `INSERT INTO pi_documents (id, kind, scope_kind, owner_id, retired_at)
       VALUES (1, 'clinmesh.session_meta', 'conversation', 100, NULL)`,
    ).run()
    harness.db.driver.prepare(
      `INSERT INTO pi_document_revisions (document_id, seq, content)
       VALUES (1, 1, ?)`,
    ).run(JSON.stringify({
      value: {
        sessionId: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        epoch: EPOCH_1,
        actorId: CLINICIAN_ACTOR_ID,
        roleCode: 'outpatient-doctor',
        encounterId: ENCOUNTER_ID,
        patientId: PATIENT_ID,
        createdAt: '2026-12-06T07:29:00.000Z',
      },
    }))
    harness.db.driver.prepare(
      `INSERT INTO pi_entries (id, conversation_id, record)
       VALUES (10, 100, ?)`,
    ).run(JSON.stringify({
      kind: 'assistant',
      createdAt: '2026-12-06T07:29:30.000Z',
      data: {
        content: [
          { type: 'thinking', thinking: CANARY_COT },
          { type: 'text', text: `<thinking>${CANARY_INLINE_COT}</thinking> 已汇总检验结果 Cookie: better-auth.session_token=${CANARY_COOKIE}` },
        ],
      },
    }))

    const headers = {
      'x-test-actor': CLINICIAN_ACTOR_ID,
      origin: TRUSTED_ORIGIN,
      'content-type': 'application/json',
    }

    const recRes = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers,
      body: JSON.stringify({ patientId: PATIENT_ID, encounterId: ENCOUNTER_ID }),
    })
    expect(recRes.status).toBe(201)
    const rec = patientRecordSnapshotDetailSchema.parse(await recRes.json())

    const trajRes = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        runId: RUN_ID,
        encounterId: ENCOUNTER_ID,
        patientId: PATIENT_ID,
        sessionId: SESSION_ID,
      }),
    })
    expect(trajRes.status).toBe(201)
    const traj = trajectoryDetailSchema.parse(await trajRes.json())

    // Inspect serialized API responses AND every single blob file stored on disk
    const blobEntries = await harness.blobStore.list('clinical-data/')
    expect(blobEntries.length).toBeGreaterThan(5)
    const decoder = new TextDecoder()
    const allBlobTexts = await Promise.all(
      blobEntries.map(async entry => decoder.decode(await harness.blobStore.get(entry.key))),
    )
    const fullDump = [JSON.stringify(rec), JSON.stringify(traj), ...allBlobTexts].join('\n')

    expect(fullDump).not.toContain(CANARY_TRUTH)
    expect(fullDump).not.toContain(CANARY_COT)
    expect(fullDump).not.toContain(CANARY_INLINE_COT)
    expect(fullDump).not.toContain(CANARY_BEARER)
    expect(fullDump).not.toContain(CANARY_COOKIE)
    expect(fullDump).not.toContain(CANARY_API_KEY)
    expect(fullDump).not.toContain('BASE64_RAW_PIXEL_BYTES')
    expect(fullDump).not.toContain('/secret/dicom/raw.dcm')

    expect(traj.manifest.redactionReport.strippedCoT).toBe(true)
    expect(traj.manifest.redactionReport.strippedCaseTruth).toBe(true)
    expect(traj.manifest.redactionReport.strippedCredentials).toBe(true)
    expect(traj.manifest.redactionReport.strippedCoTFieldCount).toBeGreaterThan(0)
    expect(traj.manifest.redactionReport.strippedCaseTruthCount).toBeGreaterThan(0)
    expect(traj.manifest.redactionReport.redactedSecretCount).toBeGreaterThan(0)
  })

  it('preserves published Patient Record Snapshot and Collaboration Trajectory across Epoch reset', async () => {
    const harness = await createTestHarness()
    seedBaselineClinicalWorkflow(harness.db)

    const headers = {
      'x-test-actor': CLINICIAN_ACTOR_ID,
      origin: TRUSTED_ORIGIN,
      'content-type': 'application/json',
    }

    const recRes = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers,
      body: JSON.stringify({ patientId: PATIENT_ID, encounterId: ENCOUNTER_ID }),
    })
    const rec = patientRecordSnapshotDetailSchema.parse(await recRes.json())

    const trajRes = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        runId: RUN_ID,
        encounterId: ENCOUNTER_ID,
        patientId: PATIENT_ID,
        patientRecordExportId: rec.exportId,
      }),
    })
    const traj = trajectoryDetailSchema.parse(await trajRes.json())

    // Simulate Epoch reset: close epoch-1, create and activate epoch-2
    harness.db.driver.prepare(
      `UPDATE workspace_epoch SET state = 'closed', closed_at = ? WHERE workspace_id = ? AND epoch = ?`,
    ).run('2026-12-06T09:00:00.000Z', WORKSPACE_ID, EPOCH_1)
    harness.db.driver.prepare(
      `INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
       VALUES (?, ?, 'active', 'scenario-pci', ?, ?)`,
    ).run(WORKSPACE_ID, EPOCH_2, '2026-12-06T09:00:00.000Z', '2026-12-06T09:00:00.000Z')
    harness.db.driver.prepare(
      `UPDATE workspace SET active_epoch = ? WHERE workspace_id = ?`,
    ).run(EPOCH_2, WORKSPACE_ID)
    harness.setActiveEpoch(EPOCH_2)

    // Now operating in epoch-2: cross-Epoch list and inspect MUST still serve epoch-1 published exports!
    const listRecRes = await harness.app.request('/api/clinical-data/v1/records', {
      headers: { 'x-test-actor': CLINICIAN_ACTOR_ID },
    })
    expect(listRecRes.status).toBe(200)
    const listRec = patientRecordListResponseSchema.parse(await listRecRes.json())
    expect(listRec.total).toBe(1)
    expect(listRec.items[0]?.exportId).toBe(rec.exportId)
    expect(listRec.items[0]?.sourceEpoch).toBe(EPOCH_1)

    const inspectRecRes = await harness.app.request(`/api/clinical-data/v1/records/${rec.exportId}`, {
      headers: { 'x-test-actor': CLINICIAN_ACTOR_ID },
    })
    expect(inspectRecRes.status).toBe(200)
    const inspectedRec = patientRecordSnapshotDetailSchema.parse(await inspectRecRes.json())
    expect(inspectedRec.manifest.contentHash).toBe(rec.manifest.contentHash)

    const listTrajRes = await harness.app.request('/api/clinical-data/v1/trajectories', {
      headers: { 'x-test-actor': CLINICIAN_ACTOR_ID },
    })
    expect(listTrajRes.status).toBe(200)
    const listTraj = trajectoryListResponseSchema.parse(await listTrajRes.json())
    expect(listTraj.total).toBe(1)
    expect(listTraj.items[0]?.exportId).toBe(traj.exportId)
    expect(listTraj.items[0]?.sourceEpoch).toBe(EPOCH_1)

    const inspectTrajRes = await harness.app.request(`/api/clinical-data/v1/trajectories/${traj.exportId}`, {
      headers: { 'x-test-actor': CLINICIAN_ACTOR_ID },
    })
    expect(inspectTrajRes.status).toBe(200)
    const inspectedTraj = trajectoryDetailSchema.parse(await inspectTrajRes.json())
    expect(inspectedTraj.manifest.contentHash).toBe(traj.manifest.contentHash)

    // Also intact in DataCatalogStore
    expect(harness.catalog.getAsset(rec.assetId, rec.assetVersion)).toBeDefined()
    expect(harness.catalog.getAsset(traj.assetId, traj.assetVersion)).toBeDefined()
  })

  it('enforces auth, trusted mutation origin, Zod validation, 404 semantics, and clean module registration', async () => {
    const harness = await createTestHarness()
    seedBaselineClinicalWorkflow(harness.db)

    // Unauthenticated GET -> 401
    const unauthRes = await harness.app.request('/api/clinical-data/v1/records')
    expect(unauthRes.status).toBe(401)

    // Untrusted Origin POST -> 403
    const untrustedRes = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers: {
        'x-test-actor': CLINICIAN_ACTOR_ID,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ patientId: PATIENT_ID }),
    })
    expect(untrustedRes.status).toBe(403)

    // Invalid Zod request (missing patientId) -> 400
    const badRecordReq = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers: {
        'x-test-actor': CLINICIAN_ACTOR_ID,
        origin: TRUSTED_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ patientId: '' }),
    })
    expect(badRecordReq.status).toBe(400)

    // Invalid Zod request (trajectory export with no scope filter) -> 400
    const badTrajReq = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers: {
        'x-test-actor': CLINICIAN_ACTOR_ID,
        origin: TRUSTED_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    })
    expect(badTrajReq.status).toBe(400)

    // Non-existent export -> 404
    const notFoundRec = await harness.app.request('/api/clinical-data/v1/records/nonexistent-id', {
      headers: { 'x-test-actor': CLINICIAN_ACTOR_ID },
    })
    expect(notFoundRec.status).toBe(404)

    // Non-existent linked patientRecordExportId -> 404
    const badLink = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers: {
        'x-test-actor': CLINICIAN_ACTOR_ID,
        origin: TRUSTED_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        runId: RUN_ID,
        patientRecordExportId: 'rec-does-not-exist',
      }),
    })
    expect(badLink.status).toBe(404)

    // Verify ModuleDefinition metadata and registration lifecycle
    expect(CLINICAL_DATA_MODULE_METADATA.id).toBe('clinical-data')
    expect(CLINICAL_DATA_MODULE_METADATA.layer).toBe(3)
    expect(CLINICAL_DATA_MODULE_METADATA.tier).toBe('domain')
    expect(CLINICAL_DATA_MODULE_METADATA.ownedTables).toEqual([
      'staged_draft_edit_diff',
      'clinical_export_snapshot',
    ])

    const ports = new PortRegistry()
    ports.register(IDENTITY_PORT, createStubIdentityPort(() => EPOCH_1), { providerModuleId: 'identity' })
    ports.register(
      DATA_GOVERNANCE_PORT,
      { catalog: harness.catalog, blobStore: harness.blobStore } as unknown as DataGovernancePort,
      { providerModuleId: 'data-governance' },
    )

    const mounted: Array<{ basePath: string; router: Hono }> = []
    const mod = createClinicalDataModule({
      database: harness.db,
      readPort: createClinicalDataReadAdapter({ database: harness.db }),
    })
    const regContext: ModuleRegistrationContext = {
      moduleId: 'clinical-data',
      ports,
      events: new DomainEventBus(),
      outbox: new OutboxHandlerRegistry(),
      mountRoutes(basePath, router) {
        mounted.push({ basePath, router })
      },
      registerHealthCheck() {},
    }
    const instance = await mod.register(regContext)
    expect(ports.has(CLINICAL_DATA_PORT)).toBe(true)
    expect(mounted).toHaveLength(1)
    expect(mounted[0]?.basePath).toBe('/')
    const health = await instance?.healthCheck?.()
    expect(health?.ok).toBe(true)

    // Malformed JSON -> 400 INVALID_JSON
    const badJson = await harness.app.request('/api/clinical-data/v1/draft-edits', {
      method: 'POST',
      headers: {
        'x-test-actor': CLINICIAN_ACTOR_ID,
        origin: TRUSTED_ORIGIN,
        'content-type': 'application/json',
      },
      body: '{not-valid-json',
    })
    expect(badJson.status).toBe(400)
  })

  it('produces key-order-independent canonicalHash and strips deep CoT/CaseTruth/secret patterns', () => {
    const hashA = canonicalHash({ b: 2, a: { y: true, x: [1, 2] }, skip: undefined })
    const hashB = canonicalHash({ a: { x: [1, 2], y: true }, b: 2 })
    expect(hashA).toBe(hashB)
    expect(hashA).toMatch(/^[a-f0-9]{64}$/)

    const diffs = computeStagedDraftFieldDiffs(
      { diagnosis: '冠心病', dose: 100 },
      { diagnosis: '急性冠脉综合征', dose: 100 },
      { diagnosis: '急性冠脉综合征', dose: 300 },
    )
    expect(diffs).toEqual({
      fieldDiffs: [
        {
          field: 'diagnosis',
          agentProposed: '冠心病',
          humanEdited: '急性冠脉综合征',
          finalCommitted: '急性冠脉综合征',
        },
        {
          field: 'dose',
          agentProposed: 100,
          humanEdited: 100,
          finalCommitted: 300,
        },
      ],
      totalProposedFields: 2,
      changedFieldCount: 2,
      editDiffRatio: 1,
    })

    const scrubbed = scrubClinicalPayload({
      note: 'Bearer tok_1234567890 <think>internal secret</think> <thought>private thought</thought> ok <reasoning>unclosed secret tail',
      reasoning: 'private chain of thought',
      case_truth: { hidden: 'yes' },
      blocks: [
        { type: 'thinking', text: 'do not export' },
        { type: 'redacted-thinking', text: 'also do not export' },
        { type: 'chain_of_thought', text: 'cot secret' },
        { type: 'text', text: 'visible clinical summary' },
      ],
      headers: {
        authorization: 'Bearer should-be-removed',
        cookie: 'session=abc',
      },
    })
    expect(scrubbed.stats.strippedCoTFieldCount).toBe(7)
    expect(scrubbed.stats.strippedCaseTruthCount).toBe(1)
    expect(scrubbed.stats.redactedSecretCount).toBeGreaterThanOrEqual(3)
    expect(JSON.stringify(scrubbed.value)).not.toContain('tok_1234567890')
    expect(JSON.stringify(scrubbed.value)).not.toContain('internal secret')
    expect(JSON.stringify(scrubbed.value)).not.toContain('private thought')
    expect(JSON.stringify(scrubbed.value)).not.toContain('unclosed secret tail')
    expect(JSON.stringify(scrubbed.value)).not.toContain('private chain of thought')
    expect(JSON.stringify(scrubbed.value)).not.toContain('do not export')
    expect(JSON.stringify(scrubbed.value)).not.toContain('cot secret')
    expect(JSON.stringify(scrubbed.value)).not.toContain('case_truth')
    expect(JSON.stringify(scrubbed.value)).toContain('visible clinical summary')
  })

  it('enforces explicit RBAC (403 CLINICAL_DATA_FORBIDDEN), draft-edit scope ownership, and generic 500 error masking', async () => {
    const harness = await createTestHarness()
    seedBaselineClinicalWorkflow(harness.db)

    // Unauthorized roles (cashier, registrar) -> 403 CLINICAL_DATA_FORBIDDEN on every endpoint
    for (const forbiddenRole of ['cashier', 'registrar']) {
      const getHeaders = {
        'x-test-actor': `actor-${forbiddenRole}`,
        'x-test-role': forbiddenRole,
      }
      const postHeaders = {
        ...getHeaders,
        origin: TRUSTED_ORIGIN,
        'content-type': 'application/json',
      }

      const listRec = await harness.app.request('/api/clinical-data/v1/records', { headers: getHeaders })
      expect(listRec.status).toBe(403)
      expect(await listRec.json()).toMatchObject({ error: { code: 'CLINICAL_DATA_FORBIDDEN' } })

      const exportRec = await harness.app.request('/api/clinical-data/v1/records/export', {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({ patientId: PATIENT_ID }),
      })
      expect(exportRec.status).toBe(403)
      expect(await exportRec.json()).toMatchObject({ error: { code: 'CLINICAL_DATA_FORBIDDEN' } })

      const listTraj = await harness.app.request('/api/clinical-data/v1/trajectories', { headers: getHeaders })
      expect(listTraj.status).toBe(403)

      const exportTraj = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({ runId: RUN_ID }),
      })
      expect(exportTraj.status).toBe(403)

      const draftEdit = await harness.app.request('/api/clinical-data/v1/draft-edits', {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({
          targetKind: 'outpatient-clinical-document',
          agentProposed: { a: '1' },
          humanEdited: { a: '2' },
        }),
      })
      expect(draftEdit.status).toBe(403)
      expect(await draftEdit.json()).toMatchObject({ error: { code: 'CLINICAL_DATA_FORBIDDEN' } })
    }

    // Clinical nursing/pharmacy roles: allowed on draft-edits (with valid scope), forbidden on records/trajectories
    for (const role of ['triage-nurse', 'ward-nurse', 'pharmacist']) {
      const listRec = await harness.app.request('/api/clinical-data/v1/records', {
        headers: { 'x-test-actor': `actor-${role}`, 'x-test-role': role },
      })
      expect(listRec.status).toBe(403)

      const draftRes = await harness.app.request('/api/clinical-data/v1/draft-edits', {
        method: 'POST',
        headers: {
          'x-test-actor': `actor-${role}`,
          'x-test-role': role,
          origin: TRUSTED_ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          patientId: PATIENT_ID,
          encounterId: ENCOUNTER_ID,
          targetKind: 'nursing-note',
          agentProposed: { note: 'draft' },
          humanEdited: { note: 'edited' },
        }),
      })
      expect(draftRes.status).toBe(201)
    }

    // Draft-edit rejects unknown patientId or encounterId not belonging to actor's workspace/epoch (404)
    const badScopeRes = await harness.app.request('/api/clinical-data/v1/draft-edits', {
      method: 'POST',
      headers: {
        'x-test-actor': CLINICIAN_ACTOR_ID,
        'x-test-role': 'outpatient-doctor',
        origin: TRUSTED_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        patientId: 'pat-does-not-exist',
        encounterId: ENCOUNTER_ID,
        targetKind: 'outpatient-clinical-document',
        agentProposed: { a: '1' },
        humanEdited: { a: '2' },
      }),
    })
    expect(badScopeRes.status).toBe(404)

    // Generic 500 error masking: unexpected internal error must NOT leak raw error.message
    const brokenApp = new Hono()
    brokenApp.route('/', createClinicalDataRouter({
      identity: createStubIdentityPort(() => EPOCH_1),
      clinicalData: {
        recordStagedDraftEditDiff: (actor, input) => harness.service.recordStagedDraftEditDiff(actor, input),
        listPatientRecords() {
          throw new Error('SECRET_SQLITE_PATH_C:/internal/secret.db')
        },
        exportPatientRecord: (actor, input) => harness.service.exportPatientRecord(actor, input),
        inspectPatientRecord: (actor, exportId) => harness.service.inspectPatientRecord(actor, exportId),
        listTrajectories: (actor, filter) => harness.service.listTrajectories(actor, filter),
        exportTrajectory: (actor, input) => harness.service.exportTrajectory(actor, input),
        inspectTrajectory: (actor, exportId) => harness.service.inspectTrajectory(actor, exportId),
      },
    }))
    const errRes = await brokenApp.request('/api/clinical-data/v1/records', {
      headers: { 'x-test-actor': CLINICIAN_ACTOR_ID, 'x-test-role': 'administrator' },
    })
    expect(errRes.status).toBe(500)
    const errBody = await errRes.text()
    expect(errBody).not.toContain('SECRET_SQLITE_PATH')
    expect(errBody).not.toContain('secret.db')
  })

  it('enforces cross-workspace isolation, snapshot immutability (409), and fails closed on tampered manifests/blobs', async () => {
    const harness = await createTestHarness()
    seedBaselineClinicalWorkflow(harness.db)

    // Seed workspace-other with the SAME patientId so we test workspace isolation & collision protection
    const WS_OTHER = 'workspace-other'
    harness.db.driver.prepare(
      `INSERT INTO workspace (workspace_id, name, active_epoch, policy_version, created_at)
       VALUES (?, '另一医院', ?, 1, ?)`,
    ).run(WS_OTHER, EPOCH_1, '2026-12-06T07:00:00.000Z')
    harness.db.driver.prepare(
      `INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
       VALUES (?, ?, 'active', 'scenario-pci', ?, ?)`,
    ).run(WS_OTHER, EPOCH_1, '2026-12-06T07:00:00.000Z', '2026-12-06T07:00:00.000Z')
    harness.db.driver.prepare(
      `INSERT INTO fhir_resource (
         workspace_id, epoch, resource_type, resource_id, version_id,
         last_updated, owner_kind, deleted, content_json, content_hash
       ) VALUES (?, ?, 'Patient', ?, 1, ?, 'his', 0, ?, ?)`,
    ).run(
      WS_OTHER,
      EPOCH_1,
      PATIENT_ID,
      '2026-12-06T07:10:00.000Z',
      JSON.stringify({ resourceType: 'Patient', id: PATIENT_ID, name: [{ text: '另一院患者' }] }),
      'c'.repeat(64),
    )

    const wsAHeaders = {
      'x-test-actor': CLINICIAN_ACTOR_ID,
      'x-test-workspace': WORKSPACE_ID,
      'x-test-role': 'administrator',
      origin: TRUSTED_ORIGIN,
      'content-type': 'application/json',
    }
    const wsBHeaders = {
      'x-test-actor': 'actor-other',
      'x-test-workspace': WS_OTHER,
      'x-test-role': 'administrator',
      origin: TRUSTED_ORIGIN,
      'content-type': 'application/json',
    }

    const expARes = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers: wsAHeaders,
      body: JSON.stringify({ patientId: PATIENT_ID, encounterId: ENCOUNTER_ID, version: '1.0.0' }),
    })
    expect(expARes.status).toBe(201)
    const expA = patientRecordSnapshotDetailSchema.parse(await expARes.json())

    const expBRes = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers: wsBHeaders,
      body: JSON.stringify({ patientId: PATIENT_ID, version: '1.0.0' }),
    })
    expect(expBRes.status).toBe(201)
    const expB = patientRecordSnapshotDetailSchema.parse(await expBRes.json())

    // Distinct workspace-scoped assetIds and blob prefixes; 0-event record B still emits valid PAR1 Parquet!
    expect(expA.assetId).not.toBe(expB.assetId)
    expect(expA.blobKey).toContain(`/patient-records/${WORKSPACE_ID}/`)
    expect(expB.blobKey).toContain(`/patient-records/${WS_OTHER}/`)
    const bPrefix = expB.blobKey.slice(0, expB.blobKey.lastIndexOf('/'))
    expectValidParquetMagic(await harness.blobStore.get(`${bPrefix}/timeline.parquet`))

    // Workspace B cannot inspect Workspace A's export
    const crossInspect = await harness.app.request(`/api/clinical-data/v1/records/${expA.exportId}`, {
      headers: { 'x-test-actor': 'actor-other', 'x-test-workspace': WS_OTHER, 'x-test-role': 'administrator' },
    })
    expect(crossInspect.status).toBe(404)

    // Snapshot immutability: mutating clinical data and reusing explicit version '1.0.0' MUST fail with 409 SNAPSHOT_CONFLICT
    harness.db.driver.prepare(
      `UPDATE fhir_resource SET content_json = ? WHERE workspace_id = ? AND epoch = ? AND resource_type = 'Patient' AND resource_id = ?`,
    ).run(
      JSON.stringify({ resourceType: 'Patient', id: PATIENT_ID, name: [{ text: '变更后的姓名' }] }),
      WORKSPACE_ID,
      EPOCH_1,
      PATIENT_ID,
    )
    const overwriteAttempt = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers: wsAHeaders,
      body: JSON.stringify({ patientId: PATIENT_ID, encounterId: ENCOUNTER_ID, version: '1.0.0' }),
    })
    expect(overwriteAttempt.status).toBe(409)
    expect(await overwriteAttempt.json()).toMatchObject({ error: { code: 'SNAPSHOT_CONFLICT' } })

    // Tamper detection on inspectPatientRecord: altering manifest.workspaceId or contentHash fails closed (500 SNAPSHOT_CORRUPTED)
    const tamperedManifest = { ...expA.manifest, workspaceId: WS_OTHER }
    await harness.blobStore.put(
      expA.blobKey,
      new TextEncoder().encode(`${JSON.stringify(tamperedManifest)}\n`),
      { contentType: 'application/json' },
    )
    const tamperedInspect = await harness.app.request(`/api/clinical-data/v1/records/${expA.exportId}`, {
      headers: { 'x-test-actor': CLINICIAN_ACTOR_ID, 'x-test-workspace': WORKSPACE_ID, 'x-test-role': 'administrator' },
    })
    expect(tamperedInspect.status).toBe(500)
    expect(await tamperedInspect.json()).toMatchObject({ error: { code: 'SNAPSHOT_CORRUPTED' } })

    // Tamper detection on inspectTrajectory: altering events.json breaks manifest SHA-256 verification
    const trajExpRes = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers: wsAHeaders,
      body: JSON.stringify({ runId: RUN_ID, encounterId: ENCOUNTER_ID }),
    })
    expect(trajExpRes.status).toBe(201)
    const trajExp = trajectoryDetailSchema.parse(await trajExpRes.json())
    const trajPrefix = trajExp.blobKey.slice(0, trajExp.blobKey.lastIndexOf('/'))
    await harness.blobStore.put(
      `${trajPrefix}/events.json`,
      new TextEncoder().encode('[]\n'),
      { contentType: 'application/json' },
    )
    const tamperedTrajInspect = await harness.app.request(`/api/clinical-data/v1/trajectories/${trajExp.exportId}`, {
      headers: { 'x-test-actor': CLINICIAN_ACTOR_ID, 'x-test-workspace': WORKSPACE_ID, 'x-test-role': 'administrator' },
    })
    expect(tamperedTrajInspect.status).toBe(500)
    expect(await tamperedTrajInspect.json()).toMatchObject({ error: { code: 'SNAPSHOT_CORRUPTED' } })
  })

  it('enforces admin-only de-identification compliance, rejects missing/false attestation, and scrubs all direct identifiers', async () => {
    const harness = await createTestHarness()
    seedBaselineClinicalWorkflow(harness.db)

    // Embed direct identifiers (name, MRN, phone, national ID) into consultation turn & patient resource
    harness.db.driver.prepare(
      `UPDATE consultation_turn
       SET message_text = ?
       WHERE workspace_id = ? AND epoch = ? AND turn_id = 'turn-1'`,
    ).run(
      '患者张测试，病案号 MRN-0001，身份证 110101196505121234，电话 13812345678，出生 1965-05-12，胸痛 3 小时。',
      WORKSPACE_ID,
      EPOCH_1,
    )

    const doctorHeaders = {
      'x-test-actor': CLINICIAN_ACTOR_ID,
      'x-test-role': 'outpatient-doctor',
      origin: TRUSTED_ORIGIN,
      'content-type': 'application/json',
    }
    const adminHeaders = {
      'x-test-actor': 'actor-admin',
      'x-test-role': 'administrator',
      origin: TRUSTED_ORIGIN,
      'content-type': 'application/json',
    }

    // 1. Non-admin cannot request observed or de-identified classification -> 403
    const nonAdminDeid = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers: doctorHeaders,
      body: JSON.stringify({
        patientId: PATIENT_ID,
        classification: 'controlled-deidentified',
        deidentification: { method: 'safe-harbor', noDirectIdentifiers: true },
      }),
    })
    expect(nonAdminDeid.status).toBe(403)

    const nonAdminObserved = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers: doctorHeaders,
      body: JSON.stringify({
        runId: RUN_ID,
        nature: 'observed',
        classification: 'controlled-deidentified',
        deidentification: { method: 'safe-harbor', noDirectIdentifiers: true },
      }),
    })
    expect(nonAdminObserved.status).toBe(403)

    // 2. Admin WITHOUT attestation or with noDirectIdentifiers: false -> 400 DEIDENTIFICATION_ATTESTATION_REQUIRED
    const missingAttest = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        patientId: PATIENT_ID,
        classification: 'controlled-deidentified',
      }),
    })
    expect(missingAttest.status).toBe(400)
    expect(await missingAttest.json()).toMatchObject({ error: { code: 'DEIDENTIFICATION_ATTESTATION_REQUIRED' } })

    const falseAttest = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        runId: RUN_ID,
        classification: 'public-deidentified',
        deidentification: { method: 'manual', noDirectIdentifiers: false },
      }),
    })
    expect(falseAttest.status).toBe(400)
    expect(await falseAttest.json()).toMatchObject({ error: { code: 'DEIDENTIFICATION_ATTESTATION_REQUIRED' } })

    // 3. Admin WITH valid attestation -> 201 AND direct identifiers actually scrubbed across record & trajectory blobs
    const deidRecRes = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        patientId: PATIENT_ID,
        encounterId: ENCOUNTER_ID,
        nature: 'observed',
        classification: 'controlled-deidentified',
        deidentification: {
          method: 'hipaa-safe-harbor-cn-v1',
          attestedBy: 'privacy-officer-1',
          noDirectIdentifiers: true,
          notes: 'Verified by IRB',
        },
      }),
    })
    expect(deidRecRes.status).toBe(201)
    const deidRec = patientRecordSnapshotDetailSchema.parse(await deidRecRes.json())
    expect(deidRec.patient.displayName).toBe('De-identified Patient')
    expect(deidRec.patient.birthDate).toBe('1965')
    expect(deidRec.patient.identifiers[0]?.value).toMatch(/^PSEUDO-[a-f0-9]{16}$/)

    const catalogAsset = harness.catalog.getAsset(deidRec.assetId, deidRec.assetVersion)
    expect(catalogAsset?.manifest.deidentification?.method).toBe('hipaa-safe-harbor-cn-v1')
    expect(catalogAsset?.manifest.deidentification?.attestedBy).toBe('privacy-officer-1')

    const deidTrajRes = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        runId: RUN_ID,
        encounterId: ENCOUNTER_ID,
        patientId: PATIENT_ID,
        nature: 'observed',
        classification: 'controlled-deidentified',
        deidentification: {
          method: 'hipaa-safe-harbor-cn-v1',
          attestedBy: 'privacy-officer-1',
          noDirectIdentifiers: true,
        },
      }),
    })
    expect(deidTrajRes.status).toBe(201)
    const deidTraj = trajectoryDetailSchema.parse(await deidTrajRes.json())

    // Inspect serialized responses AND all written blobs on disk -> zero direct identifiers!
    const blobEntries = await harness.blobStore.list('clinical-data/')
    const decoder = new TextDecoder()
    const blobDump = (await Promise.all(
      blobEntries.map(async entry => decoder.decode(await harness.blobStore.get(entry.key))),
    )).join('\n')
    const fullText = [JSON.stringify(deidRec), JSON.stringify(deidTraj), blobDump].join('\n')

    expect(fullText).not.toContain('张测试')
    expect(fullText).not.toContain('MRN-0001')
    expect(fullText).not.toContain('110101196505121234')
    expect(fullText).not.toContain('13812345678')
    expect(fullText).not.toContain('1965-05-12')
  })

  it('prevents cross-encounter/cross-patient leakage in encounterId-scoped trajectories, enforces strict CoT allowlist, and infers modalities case-insensitively', async () => {
    const harness = await createTestHarness()
    seedBaselineClinicalWorkflow(harness.db)

    // Seed a SECOND patient + encounter inside the EXACT SAME workspace, epoch, and scenario_run_id!
    const OTHER_PATIENT_ID = 'pat-other-002'
    const OTHER_ENCOUNTER_ID = 'enc-other-002'
    const OTHER_CASE_ID = 'case-other-002'
    const OTHER_SESSION_ID = 'sess-other-002'
    const LEAK_MARKER = 'OTHER_ENCOUNTER_SENSITIVE_LEAK_MARKER'

    const driver = harness.db.driver
    driver.prepare(
      `INSERT INTO outpatient_case (
         workspace_id, epoch, case_id, scenario_run_id, patient_id, registration_id,
         encounter_id, account_id, department_id, location_id, initial_task_id,
         status, version, arrived_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'reg-2', ?, 'acct-2', 'dept-cardio', 'loc-1', 'triage-2', 'completed', 1, ?, ?)`,
    ).run(WORKSPACE_ID, EPOCH_1, OTHER_CASE_ID, RUN_ID, OTHER_PATIENT_ID, OTHER_ENCOUNTER_ID, '2026-12-06T07:11:00.000Z', '2026-12-06T07:56:00.000Z')

    driver.prepare(
      `INSERT INTO consultation (workspace_id, epoch, case_id, version) VALUES (?, ?, ?, 1)`,
    ).run(WORKSPACE_ID, EPOCH_1, OTHER_CASE_ID)

    driver.prepare(
      `INSERT INTO consultation_turn (
         workspace_id, epoch, turn_id, case_id, sequence, speaker, kind, source,
         message_text, actor_id, recorded_at
       ) VALUES (?, ?, 'turn-other-1', ?, 1, 'patient', 'text', 'patient-agent', ?, NULL, '2026-12-06T07:17:00.000Z')`,
    ).run(WORKSPACE_ID, EPOCH_1, OTHER_CASE_ID, `${LEAK_MARKER}_CONSULT`)

    driver.prepare(
      `INSERT INTO fhir_resource (
         workspace_id, epoch, resource_type, resource_id, version_id,
         last_updated, owner_kind, deleted, content_json, content_hash
       ) VALUES (?, ?, 'Composition', 'comp-other-1', 1, ?, 'his', 0, ?, ?)`,
    ).run(
      WORKSPACE_ID,
      EPOCH_1,
      '2026-12-06T07:51:00.000Z',
      JSON.stringify({
        resourceType: 'Composition',
        id: 'comp-other-1',
        subject: { reference: `Patient/${OTHER_PATIENT_ID}` },
        encounter: { reference: `Encounter/${OTHER_ENCOUNTER_ID}` },
        title: LEAK_MARKER,
      }),
      'd'.repeat(64),
    )

    driver.prepare(
      `INSERT INTO agent_page_context (
         workspace_id, epoch, context_id, scope_key, scenario_run_id, user_account_id,
         actor_id, practitioner_role_id, role_code, dsh_session_id, client_id,
         client_revision, view_id, view_revision, claim_json, allowed_operation_ids_json,
         status, issued_at, expires_at
       ) VALUES (?, ?, 'ctx-other-2', ?, ?, 'user-2', 'actor-other-doc', 'pr-2', 'outpatient-doctor', ?, 'client-2', 1, 'view-2', 'v1', ?, '["clinical-document.sign"]', 'active', ?, ?)`,
    ).run(
      WORKSPACE_ID,
      EPOCH_1,
      `outpatient:${OTHER_ENCOUNTER_ID}`,
      RUN_ID,
      OTHER_SESSION_ID,
      JSON.stringify({ encounterId: OTHER_ENCOUNTER_ID, patientId: OTHER_PATIENT_ID }),
      '2026-12-06T07:28:00.000Z',
      '2026-12-06T09:28:00.000Z',
    )

    driver.prepare(
      `INSERT INTO audit_log (
         workspace_id, epoch, audit_id, sequence, previous_hash, current_hash,
         real_timestamp, actor_id, practitioner_id, practitioner_role_id, role_code,
         scenario_run_id, operation, outcome, request_hash
       ) VALUES (?, ?, 'audit-other-2', 2, 'hash-1', 'hash-2', ?, 'actor-other-doc', 'prac-2', 'pr-2', 'outpatient-doctor', ?, 'clinical-document.sign', 'succeeded', 'req-hash-2')`,
    ).run(WORKSPACE_ID, EPOCH_1, '2026-12-06T07:46:00.000Z', RUN_ID)

    driver.prepare(
      `INSERT INTO action_trace (
         workspace_id, epoch, scenario_run_id, trace_id, sequence, actor_id,
         operation, outcome, effect_json, virtual_timestamp, request_id
       ) VALUES (?, ?, ?, 'trace-other-2', 2, 'actor-other-doc', 'clinical-document.sign', 'succeeded', ?, ?, 'req-other-2')`,
    ).run(
      WORKSPACE_ID,
      EPOCH_1,
      RUN_ID,
      JSON.stringify({ effects: [{ reference: 'Composition/comp-other-1' }], note: `${LEAK_MARKER}_TRACE` }),
      '2026-12-06T07:46:00.000Z',
    )

    driver.prepare(
      `INSERT INTO agent_tool_call (
         workspace_id, epoch, dsh_session_id, call_id, context_id, scenario_run_id,
         operation_id, request_id, audit_id, trace_id, proposal_id, status,
         input_hash, result_json, started_at, completed_at
       ) VALUES (?, ?, ?, 'call-other-2', 'ctx-other-2', ?, 'clinical-document.draft', 'req-other-2', 'audit-other-2', 'trace-other-2', 'prop-other-2', 'completed', 'in-hash-2', ?, ?, ?)`,
    ).run(
      WORKSPACE_ID,
      EPOCH_1,
      OTHER_SESSION_ID,
      RUN_ID,
      JSON.stringify({ note: `${LEAK_MARKER}_TOOL` }),
      '2026-12-06T07:30:00.000Z',
      '2026-12-06T07:31:00.000Z',
    )

    driver.prepare(
      `INSERT INTO agent_proposal (
         workspace_id, epoch, proposal_id, context_id, dsh_session_id, call_id,
         operation_id, plan_hash, proposal_json, status, created_at
       ) VALUES (?, ?, 'prop-other-2', 'ctx-other-2', ?, 'call-other-2', 'clinical-document.sign', 'plan-hash-2', ?, 'approved', ?)`,
    ).run(WORKSPACE_ID, EPOCH_1, OTHER_SESSION_ID, JSON.stringify({ note: `${LEAK_MARKER}_PROP` }), '2026-12-06T07:32:00.000Z')

    driver.prepare(
      `INSERT INTO agent_review_decision (
         workspace_id, epoch, decision_id, proposal_id, human_actor_id,
         decision, command_request_id, decided_at
       ) VALUES (?, ?, 'dec-other-2', 'prop-other-2', 'actor-other-doc', 'approved', 'req-other-2', ?)`,
    ).run(WORKSPACE_ID, EPOCH_1, '2026-12-06T07:43:00.000Z')

    // Also insert a NULL case_id global model_usage_attempt and an OTHER_CASE_ID attempt
    driver.prepare(
      `INSERT INTO model_usage_attempt (
         attempt_id, workspace_id, epoch, case_id, feature, provider,
         requested_model, actual_model, status, started_at, record_json
       ) VALUES
       ('mu-other', ?, ?, ?, 'doctor_delegation', 'other-provider', 'other-model', 'other-model', 'succeeded', '2026-12-06T07:20:00.000Z', ?),
       ('mu-global-null', ?, ?, NULL, 'doctor_delegation', 'global-provider', 'global-model', 'global-model', 'succeeded', '2026-12-06T07:19:00.000Z', '{}')`,
    ).run(
      WORKSPACE_ID,
      EPOCH_1,
      OTHER_CASE_ID,
      JSON.stringify({ context: { encounterId: OTHER_ENCOUNTER_ID } }),
      WORKSPACE_ID,
      EPOCH_1,
    )

    // Seed pi_entries with non-allowlisted CoT variants (redacted-thinking, chain_of_thought, internal_monologue, scratchpad, <thought>, unclosed <think>)
    driver.exec(`
      CREATE TABLE IF NOT EXISTS pi_documents (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        owner_id INTEGER NOT NULL,
        retired_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_document_revisions (
        document_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        content TEXT NOT NULL,
        PRIMARY KEY (document_id, seq)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_entries (
        id INTEGER PRIMARY KEY,
        conversation_id INTEGER NOT NULL,
        record TEXT NOT NULL
      ) STRICT;
    `)
    driver.prepare(
      `INSERT INTO pi_documents (id, kind, scope_kind, owner_id, retired_at) VALUES (1, 'clinmesh.session_meta', 'conversation', 101, NULL)`,
    ).run()
    driver.prepare(
      `INSERT INTO pi_document_revisions (document_id, seq, content) VALUES (1, 1, ?)`,
    ).run(JSON.stringify({
      value: {
        sessionId: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        epoch: EPOCH_1,
        actorId: CLINICIAN_ACTOR_ID,
        roleCode: 'outpatient-doctor',
        encounterId: ENCOUNTER_ID,
        patientId: PATIENT_ID,
        createdAt: '2026-12-06T07:29:00.000Z',
      },
    }))
    driver.prepare(
      `INSERT INTO pi_entries (id, conversation_id, record) VALUES (11, 101, ?)`,
    ).run(JSON.stringify({
      kind: 'assistant',
      createdAt: '2026-12-06T07:29:30.000Z',
      data: {
        content: [
          { type: 'redacted-thinking', data: 'CANARY_REDACTED_THINKING' },
          { type: 'chain_of_thought', text: 'CANARY_CHAIN_OF_THOUGHT' },
          { type: 'internal_monologue', text: 'CANARY_INTERNAL_MONOLOGUE' },
          { type: 'scratchpad', text: 'CANARY_SCRATCHPAD' },
          { type: 'output_text', text: '<thought>CANARY_THOUGHT_TAG</thought> 临床建议：复查心电图 <think>CANARY_UNCLOSED_THINK' },
        ],
      },
    }))

    // Export trajectory scoped ONLY by encounterId (NO runId, NO patientId, NO sessionId!)
    const trajRes = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers: {
        'x-test-actor': CLINICIAN_ACTOR_ID,
        'x-test-role': 'outpatient-doctor',
        origin: TRUSTED_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ encounterId: ENCOUNTER_ID }),
    })
    expect(trajRes.status).toBe(201)
    const traj = trajectoryDetailSchema.parse(await trajRes.json())
    const serializedTraj = JSON.stringify(traj)

    // ZERO cross-encounter leakage!
    expect(serializedTraj).not.toContain(LEAK_MARKER)
    expect(serializedTraj).not.toContain(OTHER_ENCOUNTER_ID)
    expect(serializedTraj).not.toContain(OTHER_PATIENT_ID)
    expect(serializedTraj).not.toContain(OTHER_SESSION_ID)
    expect(serializedTraj).not.toContain('trace-other-2')
    expect(serializedTraj).not.toContain('prop-other-2')
    expect(serializedTraj).not.toContain('call-other-2')
    expect(serializedTraj).not.toContain('other-provider')
    expect(serializedTraj).not.toContain('global-provider')

    // Target encounter data IS present
    expect(serializedTraj).toContain('trace-sign-1')
    expect(serializedTraj).toContain('临床建议：复查心电图')

    // Strict CoT allowlist + <thought> + unclosed <think> stripped & counted
    expect(serializedTraj).not.toContain('CANARY_REDACTED_THINKING')
    expect(serializedTraj).not.toContain('CANARY_CHAIN_OF_THOUGHT')
    expect(serializedTraj).not.toContain('CANARY_INTERNAL_MONOLOGUE')
    expect(serializedTraj).not.toContain('CANARY_SCRATCHPAD')
    expect(serializedTraj).not.toContain('CANARY_THOUGHT_TAG')
    expect(serializedTraj).not.toContain('CANARY_UNCLOSED_THINK')
    expect(traj.manifest.redactionReport.strippedCoTFieldCount).toBeGreaterThanOrEqual(6)

    // Case-insensitive modality inference (CT / MR / MRI / US / XA / DX / CR)
    expect(inferImagingModality('chest-ct-plain')).toBe('CT')
    expect(inferImagingModality('CHEST_CT_CONTRAST')).toBe('CT')
    expect(inferImagingModality('brain-mri-contrast')).toBe('MR')
    expect(inferImagingModality('MR_KNEE')).toBe('MR')
    expect(inferImagingModality('abdomen_us')).toBe('US')
    expect(inferImagingModality('coronary-XA')).toBe('XA')
    expect(inferImagingModality('CHEST_DX')).toBe('DX')
    expect(inferImagingModality('chest-radiograph')).toBe('CR')
    expect(inferImagingModality('chest-cr')).toBe('CR')

    // Verify real imaging_study SQLite table with chest-radiograph -> CR alongside chest-ct-plain -> CT
    driver.prepare(
      `INSERT INTO laboratory_request (
         workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id,
         indication_code, service_request_id, execution_task_id,
         status, version, authored_by, authored_at, reported_at, service_snapshot_json
       ) VALUES (?, ?, 'req-img-2', ?, 'imaging', 'svc-cr', 'chest-pain', 'sr-img-2', 'task-img-2', 'reported', 1, ?, ?, ?, '{}')`,
    ).run(WORKSPACE_ID, EPOCH_1, CASE_ID, CLINICIAN_ACTOR_ID, '2026-12-06T07:19:00.000Z', '2026-12-06T07:26:00.000Z')
    driver.prepare(
      `INSERT INTO imaging_study (
         workspace_id, epoch, study_id, request_id, case_id, exam_code,
         study_instance_uid, asset_id, asset_output_json, performed_at
       ) VALUES (?, ?, 'study-cr-1', 'req-img-2', ?, 'chest-radiograph', '1.2.840.10008.1004', 'asset-cr-1', '{}', '2026-12-06T07:28:00.000Z')`,
    ).run(WORKSPACE_ID, EPOCH_1, CASE_ID)

    const recRes = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers: {
        'x-test-actor': CLINICIAN_ACTOR_ID,
        'x-test-role': 'outpatient-doctor',
        origin: TRUSTED_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ patientId: PATIENT_ID, encounterId: ENCOUNTER_ID }),
    })
    expect(recRes.status).toBe(201)
    const rec = patientRecordSnapshotDetailSchema.parse(await recRes.json())
    const modalityByStudy = Object.fromEntries(rec.mediaRefs.map(m => [m.mediaId, m.modality]))
    expect(modalityByStudy).toMatchObject({
      'imaging:study-ct-1': 'CT',
      'imaging:study-cr-1': 'CR',
    })

    // 0-event trajectory export still writes valid PAR1 events.parquet cleanly
    const emptyTrajRes = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers: {
        'x-test-actor': CLINICIAN_ACTOR_ID,
        'x-test-role': 'outpatient-doctor',
        origin: TRUSTED_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ encounterId: 'enc-nonexistent-empty' }),
    })
    expect(emptyTrajRes.status).toBe(201)
    const emptyTraj = trajectoryDetailSchema.parse(await emptyTrajRes.json())
    expect(emptyTraj.events).toHaveLength(0)
    const emptyPrefix = emptyTraj.blobKey.slice(0, emptyTraj.blobKey.lastIndexOf('/'))
    expectValidParquetMagic(await harness.blobStore.get(`${emptyPrefix}/events.parquet`))
  })

  it('scrubs direct identifiers inside Patient.text/extension during de-identification and exports pi-durable-only sessions without scenario_run_id', async () => {
    const harness = await createTestHarness()
    seedBaselineClinicalWorkflow(harness.db)
    const driver = harness.db.driver

    // 1. Seed a Patient FHIR resource containing direct identifiers inside text.div & extension
    const patWithNarrativeId = 'pat-narrative-deid-1'
    driver.prepare(
      `INSERT INTO fhir_resource (
         workspace_id, epoch, resource_type, resource_id, version_id,
         last_updated, owner_kind, deleted, content_json, content_hash
       ) VALUES (?, ?, 'Patient', ?, 1, ?, 'his', 0, ?, ?)`,
    ).run(
      WORKSPACE_ID,
      EPOCH_1,
      patWithNarrativeId,
      '2026-12-06T08:00:00.000Z',
      JSON.stringify({
        resourceType: 'Patient',
        id: patWithNarrativeId,
        name: [{ text: '陈敏锐' }],
        birthDate: '1982-09-17',
        identifier: [{ system: 'urn:clinmesh:mrn', value: 'MRN-NARR-8821' }],
        text: { status: 'generated', div: '<div>患者陈敏锐，病历号 MRN-NARR-8821，出生 1982-09-17</div>' },
        extension: [{ url: 'urn:clinmesh:note', valueString: '随访联系人：陈敏锐 (MRN-NARR-8821)' }],
      }),
      'b'.repeat(64),
    )

    const deidRes = await harness.app.request('/api/clinical-data/v1/records/export', {
      method: 'POST',
      headers: {
        'x-test-actor': 'actor-admin-1',
        'x-test-role': 'administrator',
        origin: TRUSTED_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        patientId: patWithNarrativeId,
        nature: 'observed',
        classification: 'public-deidentified',
        deidentification: {
          method: 'safe-harbor-narrative-scrub',
          noDirectIdentifiers: true,
        },
      }),
    })
    expect(deidRes.status).toBe(201)
    const deidRecord = patientRecordSnapshotDetailSchema.parse(await deidRes.json())
    const deidPrefix = deidRecord.blobKey.slice(0, deidRecord.blobKey.lastIndexOf('/'))
    const patientNdjsonBytes = await harness.blobStore.get(`${deidPrefix}/fhir/Patient.ndjson`)
    expect(patientNdjsonBytes).toBeDefined()
    const patientNdjsonText = new TextDecoder().decode(patientNdjsonBytes!)
    expect(patientNdjsonText).not.toContain('陈敏锐')
    expect(patientNdjsonText).not.toContain('MRN-NARR-8821')
    expect(patientNdjsonText).not.toContain('1982-09-17')

    // 2. Seed a standalone pi-durable session with NO outpatient_case / scenario_run_id
    const standaloneSessionId = 'pi-only-session-777'
    driver.exec(`
      CREATE TABLE IF NOT EXISTS pi_documents (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        owner_id INTEGER NOT NULL,
        retired_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_document_revisions (
        document_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        content TEXT NOT NULL,
        PRIMARY KEY (document_id, seq)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_entries (
        id INTEGER PRIMARY KEY,
        conversation_id INTEGER NOT NULL,
        record TEXT NOT NULL
      ) STRICT;
    `)
    driver.prepare(
      `INSERT INTO pi_documents (id, kind, scope_kind, owner_id, retired_at) VALUES (901, 'clinmesh.session_meta', 'conversation', 901, NULL)`,
    ).run()
    driver.prepare(
      `INSERT INTO pi_document_revisions (document_id, seq, content) VALUES (901, 1, ?)`,
    ).run(JSON.stringify({
      value: {
        sessionId: standaloneSessionId,
        workspaceId: WORKSPACE_ID,
        epoch: EPOCH_1,
        actorId: CLINICIAN_ACTOR_ID,
        roleCode: 'outpatient-doctor',
        createdAt: '2026-12-06T08:10:00.000Z',
      },
    }))
    driver.prepare(
      `INSERT INTO pi_entries (id, conversation_id, record) VALUES (901, 901, ?)`,
    ).run(JSON.stringify({
      kind: 'assistant',
      createdAt: '2026-12-06T08:10:15.000Z',
      data: { content: [{ type: 'output_text', text: '独立助手会话建议：先完善血常规与胸片检查。' }] },
    }))

    const piOnlyRes = await harness.app.request('/api/clinical-data/v1/trajectories/export', {
      method: 'POST',
      headers: {
        'x-test-actor': CLINICIAN_ACTOR_ID,
        'x-test-role': 'outpatient-doctor',
        origin: TRUSTED_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId: standaloneSessionId }),
    })
    expect(piOnlyRes.status).toBe(201)
    const piOnlyTraj = trajectoryDetailSchema.parse(await piOnlyRes.json())
    expect(piOnlyTraj.events.some(e => e.kind === 'communication')).toBe(true)
    expect(JSON.stringify(piOnlyTraj.events)).toContain('独立助手会话建议')
  })
})
