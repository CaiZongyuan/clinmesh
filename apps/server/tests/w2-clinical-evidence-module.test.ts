import { randomUUID } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  clinicalFactLedgerSchema,
  clinicalFactVerificationResponseSchema,
} from '@clinmesh/contracts/clinical-fact-ledger'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { conceptVocabularyCatalogResponseSchema } from '@clinmesh/contracts/concept-vocabulary'
import {
  diseasePackCatalogListSchema,
  diseasePackRuntimeBundleSchema,
} from '@clinmesh/contracts/disease-pack'
import { dsapExamRunResponseSchema } from '@clinmesh/contracts/disease-pack-exam'
import {
  ingestLocalSourceBatchResponseSchema,
  listIdentityQuarantineResponseSchema,
} from '@clinmesh/contracts/local-source-ingestion'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { InpatientService } from '../src/composition/inpatient-service.ts'
import { WorkflowService } from '../src/composition/workflow-service.ts'
import {
  backupDatabase,
  canonicalStateHash,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  CLINMESH_MODULE_CATALOG_BY_ID,
  CommandExecutor,
  FhirRepository,
  InTransactionHookRegistry,
  ModuleHost,
  SqliteUnitOfWork,
  WorkspaceRepository,
  applyMigrations,
  createBusinessClock,
  getTablesByOwner,
  openClinMeshDatabase,
} from '../src/kernel/index.ts'
import { createBillingModule } from '../src/modules/billing/index.ts'
import {
  CDS_PORT,
  CdsService,
  createCdsModule,
} from '../src/modules/cds/index.ts'
import {
  CLINICAL_EVIDENCE_PORT,
  ClinicalEvidenceService,
  DISEASE_PACK_EXAM_SCORER_PORT,
  EXTERNAL_EVIDENCE_SOURCE_PORT,
  INPATIENT_SUBJECT_RESOLVER_PORT,
  OUTPATIENT_SUBJECT_RESOLVER_PORT,
  createClinicalEvidenceModule,
  createUnconnectedExternalEvidenceSourceProvider,
} from '../src/modules/clinical-evidence/index.ts'
import {
  DataGovernanceService,
  createDataGovernanceModule,
} from '../src/modules/data-governance/index.ts'
import {
  createDiagnosticsModule,
  type DiagnosticsPort,
} from '../src/modules/diagnostics/index.ts'
import {
  HospitalPackService,
  ReferenceDataService,
  SqliteReferenceProvider,
  createHospitalCatalogModule,
} from '../src/modules/hospital-catalog/index.ts'
import {
  IdentityService,
  createIdentityModule,
} from '../src/modules/identity/index.ts'
import { createInpatientModule } from '../src/modules/inpatient/index.ts'
import { createOutpatientModule } from '../src/modules/outpatient/index.ts'
import {
  PharmacyService,
  createPharmacyModule,
} from '../src/modules/pharmacy/index.ts'

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))
const ORIGIN = 'http://localhost'
const TEST_SECRET = 'w2-clinical-evidence-secret-with-at-least-32-chars'

function createProxyStub<T extends object>(portName: string, overrides: Partial<T> = {}): T {
  return new Proxy(overrides as T, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) {
        return Reflect.get(target, prop, receiver)
      }
      if (typeof prop === 'symbol') return undefined
      return () => {
        throw new Error(`Stub ${portName}.${prop} not implemented in W2-1 clinical-evidence test`)
      }
    },
  })
}

function createStubDiagnosticsPort(): DiagnosticsPort {
  return createProxyStub<DiagnosticsPort>('DiagnosticsPort', {
    attachEventBus: () => undefined,
    detachEventBus: () => undefined,
  })
}

describe('W2-1 L2 clinical-evidence module extraction, cds prompt cards & zero transition exceptions', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('registers clinical-evidence (8 tables), consolidates prompt cards in cds (7 tables), shrinks case-simulation (21 tables), and removes all runtime git calls', () => {
    const ceCatalog = CLINMESH_MODULE_CATALOG_BY_ID['clinical-evidence']
    expect(ceCatalog).toEqual({
      id: 'clinical-evidence',
      layer: 2,
      tier: 'domain',
      worlds: ['sandbox', 'live'],
      disabledRoutePrefixes: [],
    })

    const ceTables = getTablesByOwner('clinical-evidence')
    expect(ceTables).toEqual([
      'clinical_fact_verification',
      'disease_pack_activation_override',
      'disease_pack_exit_state',
      'disease_pack_registry_activation',
      'disease_pack_stage_audit',
      'local_ingestion_batch',
      'local_ingestion_quarantine',
      'local_ingestion_record',
    ])

    const cdsTables = getTablesByOwner('cds')
    expect(cdsTables).toEqual([
      'bedside_questionnaire_answers',
      'clinical_prompt_card_dismissal',
      'clinical_prompt_card_snapshot',
      'clinical_prompt_safety_block_audit',
      'clinical_quality_override',
      'clinical_risk_assessment',
      'inpatient_guideline_advice',
    ])

    const simTables = getTablesByOwner('case-simulation')
    expect(simTables).toHaveLength(21)
    for (const moved of [...ceTables, 'clinical_prompt_card_dismissal', 'clinical_prompt_card_snapshot', 'clinical_prompt_safety_block_audit']) {
      expect(simTables).not.toContain(moved)
    }

    // Zero runtime git or child_process subprocess calls inside modules/clinical-evidence/**
    const ceFiles = globSync('**/*.ts', { cwd: resolve(SERVER_SRC_DIR, 'modules/clinical-evidence') })
    expect(ceFiles.length).toBeGreaterThan(0)
    for (const rel of ceFiles) {
      const source = readFileSync(resolve(SERVER_SRC_DIR, 'modules/clinical-evidence', rel), 'utf8')
      expect(source, `modules/clinical-evidence/${rel} must not import child_process`).not.toMatch(/child_process/)
      expect(source, `modules/clinical-evidence/${rel} must not invoke execFileSync/spawn/git`).not.toMatch(
        /\b(?:execFileSync|execSync|spawnSync|spawn)\s*\(/,
      )
    }

    // Verify unconnected provider contract
    const unconnected = createUnconnectedExternalEvidenceSourceProvider('外部互认源尚未配置')
    expect(unconnected.portKey).toBe('external-evidence-source')
    expect(unconnected.provider).toBe('unconnected')
    expect(unconnected.queryPatientEvidence({
      context: { workspaceId: 'ws-1', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-1', patientId: 'patient-1' },
    })).toEqual({
      status: 'unconnected',
      provider: 'unconnected',
      reason: '外部互认源尚未配置',
    })
  })

  it('serves all DSAP clinical-evidence & cds HTTP routes with case-simulation disabled/unmounted and without /api/sim/v1/local-ingestion/*', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-ce-http-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const dbPath = join(dir, 'clinmesh.sqlite')
    const database = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: dbPath })
    cleanups.push(() => database.close())
    applyMigrations(database)

    const nowIso = '2026-08-24T10:00:00+08:00'
    const fixedNow = () => new Date(nowIso)
    const businessClock = createBusinessClock({ mode: 'virtual', database })
    const inTransactionHooks = new InTransactionHookRegistry({ database })
    const fhir = new FhirRepository(database, { cursorSecret: TEST_SECRET, now: fixedNow })
    const commands = new CommandExecutor(database, fhir, {
      businessClock,
      inTransactionHooks,
      now: fixedNow,
    })
    const workspaceRepo = new WorkspaceRepository(database)
    const unitOfWork = new SqliteUnitOfWork({
      businessClock,
      commands,
      database,
      fhir,
      inTransactionHooks,
      now: fixedNow,
      workspaces: workspaceRepo,
    })

    // Install minimal workspace + scenario_epoch_state without booting case-simulation
    database.driver.prepare(`
      INSERT INTO scenario_definition (scenario_id, version, kind, schema_version)
      VALUES ('w2-ce-no-sim', '1.0.0', 'candidate', '1.0')
    `).run()
    workspaceRepo.install({
      workspaceId: 'workspace-demo',
      workspaceName: 'ClinMesh 无仿真测试空间',
      epoch: 'epoch-1',
      scenarioId: 'w2-ce-no-sim',
      scenarioRunId: 'run-1',
    })
    businessClock.state.seedEpochState({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      scenarioRunId: 'run-1',
      scenarioId: 'w2-ce-no-sim',
      deterministicSeed: 42,
      virtualTime: nowIso,
      clockRevision: 1,
      initialStateHash: '0'.repeat(64),
    })

    const password = 'W2-Test-Password-2026!'
    const identity = new IdentityService(database, {
      authBaseUrl: ORIGIN,
      authSecret: TEST_SECRET,
      commands,
      now: fixedNow,
      trustedOrigins: [ORIGIN],
    })
    await identity.seedSyntheticAccounts({
      password,
      workspaceId: 'workspace-demo',
    })

    const referenceProvider = new SqliteReferenceProvider()
    const referenceData = new ReferenceDataService()
    const hospitalCatalog = new HospitalPackService({ referenceProvider })
    const dataGovernance = new DataGovernanceService({
      catalogDatabasePath: ':memory:',
      hospitalCatalog,
      now: fixedNow,
      runtimeDataDir: join(dir, 'data-gov'),
    })
    cleanups.push(() => dataGovernance.close())

    const workflow = new WorkflowService(database, fhir, commands, {
      businessClock,
      inTransactionHooks,
      now: fixedNow,
      referenceData,
      skipStartupExamVerification: true,
      tokenSecret: TEST_SECRET,
    })
    const inpatient = new InpatientService(
      database,
      fhir,
      commands,
      referenceData,
      workflow,
      null,
      context => identity.modelTaskContextStatus(context),
      (context, ops) => identity.modelTaskContextStatus(context, ops),
    )
    const billing = inpatient.billingService
    cleanups.push(() => billing.close())

    workflow.clinicalScores.attachInpatientData(inpatient.cdsInpatientPort)
    const cds = new CdsService({
      clinicalData: workflow.cdsClinicalData,
      clinicalQuality: workflow.clinicalQuality,
      clinicalScores: workflow.clinicalScores,
      fhir,
      guidelineAdvice: inpatient.guidelineAdvice,
      inpatientData: inpatient.cdsInpatientPort,
      promptCards: workflow.promptCards,
    })
    cds.setDiseasePacks(workflow.diseasePacks)

    const diagnostics = createStubDiagnosticsPort()
    workflow.orderSets.attachDependencies({ cds, diagnostics })
    const pharmacy = new PharmacyService({
      events: workflow.pharmacyEvents,
      inpatientOrders: inpatient.orders,
      orderSets: workflow.orderSets,
      outpatientPrescriptions: workflow.outpatientPrescriptions,
    })
    pharmacy.setDiseasePacks(workflow.diseasePacks)

    const clinicalEvidence = new ClinicalEvidenceService({
      factLedger: workflow.clinicalFactLedger,
      localIngestion: workflow.localIngestion,
      diseasePacks: workflow.diseasePacks,
      diseasePackExam: workflow.diseasePackExam,
      knowledgePipeline: workflow.knowledgePipeline,
      knowledgeSemantics: workflow.knowledgeSemantics,
      externalEvidenceSource: workflow.clinicalFactLedger.externalEvidenceSource,
      inpatientHost: inpatient,
    })

    workflow.attachRuntimePorts({ billing, cds, diagnostics, pharmacy })
    const outpatient = workflow.outpatientService
    inpatient.attachRuntimePorts({ billing, cds, diagnostics, pharmacy, outpatient })
    workflow.attachInpatientPort(inpatient.moduleService)

    // Boot ModuleHost explicitly WITHOUT case-simulation or agent-mirage!
    const host = await ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({
          hospitalPackService: hospitalCatalog,
          referenceData,
        }),
        createDataGovernanceModule({ dataGovernance, syncOnBoot: false, closeOnShutdown: false }),
        createBillingModule({ billing, closeOnShutdown: false }),
        createClinicalEvidenceModule({ clinicalEvidence }),
        createCdsModule({ cds }),
        createDiagnosticsModule({ diagnostics }),
        createPharmacyModule({ pharmacy }),
        createOutpatientModule({ outpatient }),
        createInpatientModule({ inpatient: inpatient.moduleService }),
      ],
      enabledModules: [
        'identity',
        'hospital-catalog',
        'data-governance',
        'billing',
        'clinical-evidence',
        'cds',
        'diagnostics',
        'pharmacy',
        'outpatient',
        'inpatient',
      ],
      unitOfWork,
      businessClock,
      commands,
      fhir,
      inTransactionHooks,
    })
    cleanups.push(() => host.shutdown())

    const app = new Hono()
    host.mountRoutes(app)

    expect(host.bootedModules).not.toContain('case-simulation')
    expect(host.bootedModules).toContain('clinical-evidence')
    expect(host.bootedModules).toContain('cds')
    expect(host.bootedModules.indexOf('clinical-evidence')).toBeLessThan(host.bootedModules.indexOf('cds'))

    // Verify all W2-1 ports are registered and linked
    expect(host.ports.resolve(CLINICAL_EVIDENCE_PORT)).toBe(clinicalEvidence)
    expect(host.ports.resolve(CDS_PORT)).toBe(cds)
    expect(host.ports.resolve(EXTERNAL_EVIDENCE_SOURCE_PORT).portKey).toBe('external-evidence-source')
    expect(host.ports.resolve(EXTERNAL_EVIDENCE_SOURCE_PORT).provider).toBe('internal')
    expect(host.ports.has(DISEASE_PACK_EXAM_SCORER_PORT)).toBe(true)
    expect(host.ports.has(OUTPATIENT_SUBJECT_RESOLVER_PORT)).toBe(true)
    expect(host.ports.has(INPATIENT_SUBJECT_RESOLVER_PORT)).toBe(true)
    expect(workflow.diseasePackExam.attachedExamScorer).toBeDefined()

    // Seed FHIR Practitioner / Location / PractitionerRole for demo admin & doctor in (workspace-demo, epoch-1)
    const doctorActor = {
      actorId: 'actor-outpatient-doctor',
      epoch: 'epoch-1',
      locationId: 'dept-cardiology',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-outpatient-doctor',
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      roleCode: 'outpatient-doctor' as const,
      scenarioRunId: 'run-1',
      workspaceId: 'workspace-demo',
    }
    for (const roleSeed of [
      {
        locationId: 'location-administrator',
        locationName: '信息科',
        practitionerId: 'practitioner-administrator',
        practitionerName: '合成管理员',
        roleCode: 'administrator',
        roleId: 'practitioner-role-administrator',
      },
      {
        locationId: 'location-outpatient-doctor',
        locationName: '心血管内科门诊',
        practitionerId: 'practitioner-outpatient-doctor',
        practitionerName: '合成门诊医生',
        roleCode: 'outpatient-doctor',
        roleId: 'practitioner-role-outpatient-doctor',
      },
    ]) {
      fhir.create(doctorActor, {
        resourceType: 'Practitioner',
        id: roleSeed.practitionerId,
        name: [{ text: roleSeed.practitionerName }],
      })
      fhir.create(doctorActor, {
        resourceType: 'Location',
        id: roleSeed.locationId,
        name: roleSeed.locationName,
      })
      fhir.create(doctorActor, {
        resourceType: 'PractitionerRole',
        id: roleSeed.roleId,
        active: true,
        practitioner: { reference: `Practitioner/${roleSeed.practitionerId}` },
        location: [{ reference: `Location/${roleSeed.locationId}` }],
        code: [{ coding: [{ code: roleSeed.roleCode, system: 'https://clinmesh.local/roles' }] }],
      })
    }

    // Sign in as admin & outpatient-doctor against ModuleHost Hono app
    const signIn = async (email: string) => {
      const res = await app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ email, password }),
      })
      expect(res.status, await res.clone().text()).toBe(200)
      return res.headers.getSetCookie().map(c => c.split(';')[0]!).join('; ')
    }
    const adminCookie = await signIn('admin@demo.clinmesh.local')
    const doctorCookie = await signIn('doctor@demo.clinmesh.local')

    // Seed a real hospital department + Patient + outpatient_case + Condition (zero case-simulation!)
    database.driver.prepare(`
      INSERT INTO outpatient_catalog (
        workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen
      ) VALUES ('workspace-demo', 'epoch-1', 'dept-cardiology', 'department', 'dept-cardiology', '心血管内科', 'Cardiology', 0)
    `).run()
    const patientId = `patient-w2-${randomUUID()}`
    const encounterId = `enc-w2-${randomUUID()}`
    const caseId = `case-w2-${randomUUID()}`
    const nationalId = '110101196804120015'

    fhir.create(doctorActor, {
      resourceType: 'Patient',
      id: patientId,
      name: [{ text: '王明远' }],
      gender: 'male',
      birthDate: '1968-04-12',
      identifier: [{ system: 'urn:oid:1.2.156.112605.1.1', value: nationalId }],
    })
    fhir.create(doctorActor, {
      resourceType: 'Encounter',
      id: encounterId,
      status: 'in-progress',
      subject: { reference: `Patient/${patientId}` },
    })
    fhir.create(doctorActor, {
      resourceType: 'Condition',
      id: `cond-w2-${randomUUID()}`,
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
      verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
      code: { coding: [{ code: 'I21.4', display: '急性非ST段抬高型心肌梗死', system: 'http://hl7.org/fhir/sid/icd-10' }], text: '急性非ST段抬高型心肌梗死' },
      subject: { reference: `Patient/${patientId}` },
      encounter: { reference: `Encounter/${encounterId}` },
      recordedDate: nowIso,
    })
    fhir.create(doctorActor, {
      resourceType: 'Condition',
      id: `cond-w2-chest-${randomUUID()}`,
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
      verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
      code: { coding: [{ code: 'R07.4', display: '胸痛', system: 'http://hl7.org/fhir/sid/icd-10' }], text: '胸痛' },
      subject: { reference: `Patient/${patientId}` },
      encounter: { reference: `Encounter/${encounterId}` },
      recordedDate: nowIso,
    })
    fhir.create(doctorActor, {
      resourceType: 'Observation',
      id: `obs-w2-trop-${randomUUID()}`,
      status: 'final',
      category: [{ coding: [{ code: 'laboratory', system: 'http://terminology.hl7.org/CodeSystem/observation-category' }] }],
      code: { coding: [{ code: '89579-7', display: '高敏肌钙蛋白 I', system: 'http://loinc.org' }], text: '高敏肌钙蛋白 I' },
      subject: { reference: `Patient/${patientId}` },
      encounter: { reference: `Encounter/${encounterId}` },
      effectiveDateTime: nowIso,
      issued: nowIso,
      valueQuantity: { code: 'ng/L', system: 'http://unitsofmeasure.org', unit: 'ng/L', value: 45 },
    })
    const doctorTaskId = `task-doc-${randomUUID()}`
    fhir.create(doctorActor, {
      resourceType: 'Task',
      id: doctorTaskId,
      intent: 'order',
      status: 'in-progress',
      for: { reference: `Patient/${patientId}` },
      encounter: { reference: `Encounter/${encounterId}` },
    })
    database.driver.prepare(`
      INSERT INTO outpatient_case (
        workspace_id, epoch, case_id, scenario_run_id, patient_id, registration_id,
        encounter_id, account_id, department_id, location_id, initial_task_id, doctor_task_id,
        status, arrived_at, updated_at
      ) VALUES (?, ?, ?, 'run-1', ?, ?, ?, ?, 'dept-cardiology', 'dept-cardiology', ?, ?, 'first-visit', ?, ?)
    `).run(
      'workspace-demo',
      'epoch-1',
      caseId,
      patientId,
      `reg-${randomUUID()}`,
      encounterId,
      `acct-${randomUUID()}`,
      `task-init-${randomUUID()}`,
      doctorTaskId,
      nowIso,
      nowIso,
    )
    database.driver.prepare(`
      INSERT INTO outpatient_case_responsibility (
        workspace_id, epoch, case_id, practitioner_role_id, assigned_at
      ) VALUES ('workspace-demo', 'epoch-1', ?, 'practitioner-role-outpatient-doctor', ?)
    `).run(caseId, nowIso)

    // Attach a non-simulation external evidence record via the narrow port to verify external verification without case-simulation
    clinicalEvidence.attachExternalVisibleHistoryReader(input => (
      input.subject.patientId === patientId
        ? [{
            entryId: 'ext-w2-entry-1',
            sourceReference: 'ext-w2-crea-1',
            resourceType: 'Observation',
            clinicalDate: '2026-08-20T09:00:00+08:00',
            title: '外院肾功能检查报告',
            clinical: {
              title: '外院肾功能检查报告',
              code: { coding: [{ code: '2160-0', display: '血清肌酐', system: 'http://loinc.org' }], text: '血清肌酐' },
              effectiveDateTime: '2026-08-20T09:00:00+08:00',
              issued: '2026-08-20T09:30:00+08:00',
              status: 'final',
              valueQuantity: { code: 'umol/L', system: 'http://unitsofmeasure.org', unit: 'umol/L', value: 132 },
            },
          }]
        : []
    ))

    // 1. Disease Pack Catalog (clinical-evidence)
    const catalogRes = await app.request('/api/his/v1/catalogs/disease-packs', {
      headers: { cookie: doctorCookie },
    })
    expect(catalogRes.status, await catalogRes.clone().text()).toBe(200)
    const catalog = diseasePackCatalogListSchema.parse(await catalogRes.json())
    expect(catalog.items.some(p => p.id === 'coronary-cad')).toBe(true)

    // 2. Concept Vocabulary (clinical-evidence)
    const vocabRes = await app.request('/api/his/v1/catalogs/concept-vocabulary?packId=coronary-cad', {
      headers: { cookie: doctorCookie },
    })
    expect(vocabRes.status, await vocabRes.clone().text()).toBe(200)
    expect(conceptVocabularyCatalogResponseSchema.parse(await vocabRes.json()).vocabulary.nodes.length).toBeGreaterThan(0)

    // 3. Old /api/sim/v1/local-ingestion/batches MUST NOT exist (404)
    const legacySimIngestRes = await app.request('/api/sim/v1/local-ingestion/batches', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `idem-legacy-${randomUUID()}`,
        origin: ORIGIN,
      },
      body: JSON.stringify({}),
    })
    expect(legacySimIngestRes.status).toBe(404)

    // 4. New POST /api/his/v1/local-ingestion/batches works cleanly without case-simulation
    const ingestRes = await app.request('/api/his/v1/local-ingestion/batches', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `idem-ingest-${randomUUID()}`,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        batchId: `batch-w2-${randomUUID()}`,
        expectedItemCount: 1,
        hospitalId: 'hospital-synthetic-clinmesh',
        sourceSystemId: 'clinmesh-sim-lis-v2',
        specimen_barcode: `SPEC-W2-${randomUUID()}`,
        patient_ref: {
          externalPatientId: `EXT-W2-${randomUUID()}`,
          localPatientId: patientId,
          fullName: '王明远',
          birthDate: '1968-04-12',
          nationalId,
        },
        records: [{
          externalReportId: `RPT-W2-${randomUUID()}`,
          orderId: `ORD-W2-${randomUUID()}`,
          analyte_local_code: 'CREA',
          analyte_label: '血清肌酐',
          result_num: 1.5,
          uom_text: 'mg/dL',
          collected_ts: '2026-08-24T08:30:00+08:00',
          released_ts: '2026-08-24T09:15:00+08:00',
          report_status: 'final',
          version: 1,
        }],
      }),
    })
    expect(ingestRes.status, await ingestRes.clone().text()).toBe(200)
    const ingestBody = ingestLocalSourceBatchResponseSchema.parse(await ingestRes.json())
    expect(ingestBody.data.visibleInClinicalLedger).toBe(true)

    // 5. Identity Quarantine query (clinical-evidence)
    const quarantineRes = await app.request('/api/his/v1/identity-quarantine', {
      headers: { cookie: adminCookie },
    })
    expect(quarantineRes.status, await quarantineRes.clone().text()).toBe(200)
    expect(listIdentityQuarantineResponseSchema.parse(await quarantineRes.json()).items).toBeDefined()

    // 6. Outpatient Fact Ledger + External Fact Verification (clinical-evidence)
    const ledgerRes = await app.request(`/api/his/v1/outpatient/cases/${caseId}/clinical-fact-ledger`, {
      headers: { cookie: doctorCookie },
    })
    expect(ledgerRes.status, await ledgerRes.clone().text()).toBe(200)
    const ledger = clinicalFactLedgerSchema.parse(await ledgerRes.json())
    expect(ledger.facts.some(f => f.itemCode.code === '2160-0' && f.provenance.sourceSystemId === 'clinmesh-sim-lis-v2')).toBe(true)
    expect(ledger.facts.some(f => f.itemCode.code === 'I21.4')).toBe(true)
    const externalFact = ledger.facts.find(f => f.institutionScope === 'external' && f.itemCode.code === '2160-0')
    expect(externalFact).toBeDefined()
    expect(externalFact!.eligibleForScoringAndRedLine).toBe(false)

    const verifyRes = await app.request(`/api/his/v1/outpatient/cases/${caseId}/clinical-fact-verifications`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': `idem-verify-${randomUUID()}`,
        origin: ORIGIN,
      },
      body: JSON.stringify({
        factId: externalFact!.factId,
        decision: 'verified',
        expectedSourceVersion: externalFact!.provenance.recordVersion,
        note: '核对外院纸质报告与检验单编号一致',
      }),
    })
    expect(verifyRes.status, await verifyRes.clone().text()).toBe(200)
    expect(clinicalFactVerificationResponseSchema.parse(await verifyRes.json()).data.verification.decision).toBe('verified')

    // 7. Outpatient Disease Packs read + toggle (clinical-evidence)
    const packsRes = await app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs`, {
      headers: { cookie: doctorCookie },
    })
    expect(packsRes.status, await packsRes.clone().text()).toBe(200)
    const packsBody = diseasePackRuntimeBundleSchema.parse(await packsRes.json())
    expect(packsBody.packs.some(p => p.packId === 'coronary-cad')).toBe(true)

    const toggleRes = await app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs/coronary-cad/toggle`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': `idem-toggle-${randomUUID()}`,
        origin: ORIGIN,
      },
      body: JSON.stringify({ overrideMode: 'enabled', note: '无仿真环境手动确认启用冠心病专病包' }),
    })
    expect(toggleRes.status, await toggleRes.clone().text()).toBe(200)

    // 8. Outpatient Clinical Prompt Cards read & dismiss (cds -> clinical-evidence one-way)
    const promptsRes = await app.request(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, {
      headers: { cookie: doctorCookie },
    })
    expect(promptsRes.status, await promptsRes.clone().text()).toBe(200)
    const prompts = clinicalPromptBundleSchema.parse(await promptsRes.json())
    expect(prompts.cards.length).toBeGreaterThan(0)

    const dismissTarget = prompts.cards.find(c => c.blockingTier !== 'red-line')
    expect(dismissTarget).toBeDefined()
    const dismissRes = await app.request(
      `/api/his/v1/doctor/cases/${caseId}/clinical-prompts/${encodeURIComponent(dismissTarget!.cardId)}/dismiss`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          'idempotency-key': `idem-dismiss-${randomUUID()}`,
          origin: ORIGIN,
        },
        body: JSON.stringify({
          input: {
            note: '临床已评估并在无仿真模式下核实',
            reasonCode: 'clinical-judgement',
            timing: 'encounter-open',
          },
        }),
      },
    )
    expect(dismissRes.status, await dismissRes.clone().text()).toBe(200)

    // 9. Disease Pack Exam Runner works without case-simulation and without runtime git calls
    const examRes = await app.request('/api/his/v1/admin/disease-packs/exam/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: ORIGIN,
      },
      body: JSON.stringify({ packId: 'coronary-cad' }),
    })
    expect(examRes.status, await examRes.clone().text()).toBe(200)
    const exam = dsapExamRunResponseSchema.parse(await examRes.json())
    expect(exam.passed).toBe(true)
    expect(exam.report.packAdditionAudit.measurementBasis).toBe('static-source-scan')
    expect(exam.report.packAdditionAudit.platformChangesZero).toBe(true)
  }, 60_000)

  it('keeps canonicalStateHash deterministic across fresh, upgraded, and backup/restore paths with clinical-evidence & cds prompt card data', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-hash-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const seedState = (db: ReturnType<typeof openClinMeshDatabase>) => {
      db.driver.prepare(`
        UPDATE registration_number_authority
        SET authority_id = '11111111-1111-4111-8111-111111111111'
        WHERE singleton = 1
      `).run()
      db.driver.prepare(`
        INSERT OR IGNORE INTO scenario_definition (scenario_id, version, kind, schema_version)
        VALUES ('w2-hash-scenario', '1.0.0', 'candidate', '1.0')
      `).run()
      new WorkspaceRepository(db).install({
        createdAt: '2026-08-24T08:00:00+08:00',
        workspaceId: 'ws-hash',
        workspaceName: 'W2 Hash Workspace',
        epoch: 'epoch-1',
        scenarioId: 'w2-hash-scenario',
        scenarioRunId: 'run-1',
      })
      db.driver.prepare(`
        INSERT INTO clinical_fact_verification (
          workspace_id, epoch, verification_id, subject_kind, subject_id, patient_id,
          fact_id, item_code, source_reference, source_version, decision, note,
          actor_id, practitioner_id, practitioner_role_id, verified_at
        ) VALUES (
          'ws-hash', 'epoch-1', 'ver-1', 'outpatient', 'case-1', 'patient-1',
          'fact-1', '2160-0', 'ext-ref-1', '1', 'verified', '外院报告核实一致',
          'actor-doc', 'practitioner-doc', 'role-doc', '2026-08-24T10:00:00+08:00'
        )
      `).run()
      db.driver.prepare(`
        INSERT INTO disease_pack_activation_override (
          workspace_id, epoch, subject_kind, subject_id, pack_id, override_mode,
          note, updated_by_actor_id, updated_at, version
        ) VALUES (
          'ws-hash', 'epoch-1', 'outpatient', 'case-1', 'coronary-cad', 'enabled',
          '医生手动确认启用', 'actor-doc', '2026-08-24T10:01:00+08:00', 1
        )
      `).run()
      db.driver.prepare(`
        INSERT INTO clinical_prompt_card_dismissal (
          workspace_id, epoch, subject_kind, subject_id, card_id, pack_id,
          reason_code, note, actor_id, dismissed_at, audit_id
        ) VALUES (
          'ws-hash', 'epoch-1', 'outpatient', 'case-1', 'card-1', 'coronary-cad',
          'clinical-judgement', '已评估', 'actor-doc', '2026-08-24T10:02:00+08:00', 'audit-1'
        )
      `).run()
    }

    // Path 1: Fresh database
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: freshPath })
    cleanups.push(() => freshDb.close())
    applyMigrations(freshDb)
    seedState(freshDb)
    const freshHash = canonicalStateHash(freshDb)
    expect(freshHash).toMatch(/^[a-f0-9]{64}$/)
    expect(canonicalStateHash(freshDb)).toBe(freshHash)

    // Path 2: Upgraded database (re-running applyMigrations on an existing database)
    const upgradePath = join(dir, 'upgrade.sqlite')
    const upgradeDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: upgradePath })
    cleanups.push(() => upgradeDb.close())
    applyMigrations(upgradeDb)
    seedState(upgradeDb)
    applyMigrations(upgradeDb)
    const upgradedHash = canonicalStateHash(upgradeDb)
    expect(upgradedHash).toBe(freshHash)

    // Path 3: Backup and restore
    const backupPath = join(dir, 'backup.sqlite')
    const restoredPath = join(dir, 'restored.sqlite')
    const backupInfo = await backupDatabase(upgradeDb, backupPath)
    expect(backupInfo.canonicalStateHash).toBe(freshHash)

    const restoreInfo = await restoreDatabase({
      authorityDatabasePath: upgradePath,
      backupPath,
      busyTimeoutMs: 5_000,
      destinationPath: restoredPath,
      expectedSchemaVersion: upgradeDb.diagnostics().schemaVersion,
    })
    expect(restoreInfo.canonicalStateHash).toBe(freshHash)

    const restoredDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: restoredPath })
    cleanups.push(() => restoredDb.close())
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
  })
})
