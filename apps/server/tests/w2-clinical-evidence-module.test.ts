import { installAndEnableFixturePack } from './fixtures/disease-pack-install.ts'
import { randomUUID } from 'node:crypto'
import { copyFileSync, globSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  clinicalFactLedgerSchema,
  clinicalFactVerificationResponseSchema,
} from '@clinmesh/contracts/clinical-fact-ledger'
import {
  clinicalPromptBundleSchema,
  clinicalPromptDismissResponseSchema,
} from '@clinmesh/contracts/clinical-prompt-cards'
import { conceptVocabularyCatalogResponseSchema } from '@clinmesh/contracts/concept-vocabulary'
import {
  adminDiseasePackEnablementResponseSchema,
  diseasePackCatalogListSchema,
  diseasePackRuntimeBundleSchema,
  diseasePackToggleResponseSchema,
  diseasePackTaskFactsResponseSchema,
  diseasePackTaskReadinessResultSchema,
  diseasePackToolAuthorizeResponseSchema,
} from '@clinmesh/contracts/disease-pack'
import {
  dsapExamRunResponseSchema,
} from '@clinmesh/contracts/disease-pack-exam'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import {
  diseasePackKnowledgeEvaluationSchema,
  type ClinicalReviewerRecord,
} from '@clinmesh/contracts/knowledge-claims'
import {
  adjudicateConflictResultSchema,
  conceptMappingImpactReportSchema,
  guidelineSourceDiffReportSchema,
  offlineGuidelineSearchResponseSchema,
  offlineKnowledgePipelineResultSchema,
  syntheticTestGuidelineDocSchema,
  type DraftedKnowledgeClaimCandidate,
} from '@clinmesh/contracts/knowledge-pipeline'
import {
  confirmIdentityQuarantineMergeResponseSchema,
  ingestLocalSourceBatchResponseSchema,
  listIdentityQuarantineResponseSchema,
} from '@clinmesh/contracts/local-source-ingestion'
import { createEphemeralExamHarness } from '../src/dsap-exam-harness.ts'
import { practitionerRoleHeader, rememberCookiePractitionerRole } from './fixtures/request-role.ts'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import {
  backupDatabase,
  canonicalStateHash,
  restoreDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { provisionWorkspaceSystemActors } from '../src/modules/identity/index.ts'
import { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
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
  createCdsModule,
  type GuidelineDocument,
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
  type DiseasePackExamScorerPort,
} from '../src/modules/clinical-evidence/index.ts'
import {
  DataGovernanceService,
  createDataGovernanceModule,
} from '../src/modules/data-governance/index.ts'
import { createDiagnosticsModule } from '../src/modules/diagnostics/index.ts'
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
import { createPharmacyModule } from '../src/modules/pharmacy/index.ts'

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))
const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url))
const SYNTHETIC_PACK_DIR = resolve(import.meta.dirname, 'fixtures/disease-packs/synthetic-test-syndrome-pack')
const SYNTHETIC_GUIDELINES_DIR = resolve(import.meta.dirname, 'fixtures/synthetic-guidelines')
const ORIGIN = 'http://localhost'
const TEST_SECRET = 'w2-clinical-evidence-secret-with-at-least-32-chars'

const REVIEWER: ClinicalReviewerRecord = {
  licenseVerified: true,
  nameZh: '陈主任',
  reviewerId: 'clinician-rev-w2-01',
  specialty: 'cardiology',
}

describe('W2-1 L2 clinical-evidence module extraction, cds prompt cards & zero transition exceptions', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('registers clinical-evidence ownership, consolidates prompt cards in cds (9 tables), verifies case-simulation (24 tables), removes runtime git calls, and decouples dsap-exam-harness from cds', () => {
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
      'clinical_finding_link',
      'clinical_reported_fact',
      'disease_pack_activation_override',
      'disease_pack_enablement',
      'disease_pack_exit_state',
      'disease_pack_registry_activation',
      'disease_pack_stage_audit',
      'disease_pack_version',
      'external_report_receipt',
      'local_ingestion_batch',
      'local_ingestion_quarantine',
      'local_ingestion_record',
      'patient_document',
      'patient_pack_binding',
      'visit_fact_snapshot',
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
      'outpatient_advice_revision',
      'outpatient_advice_run',
    ])

    const simTables = getTablesByOwner('case-simulation')
    expect(simTables).toHaveLength(24)
    expect(simTables).toContain('coronary_handoff')
    for (const moved of [...ceTables, 'clinical_prompt_card_snapshot', 'clinical_prompt_card_dismissal', 'clinical_prompt_safety_block_audit']) {
      expect(simTables).not.toContain(moved)
    }

    // Zero runtime git / child_process calls anywhere inside clinical-evidence
    const ceFiles = globSync('modules/clinical-evidence/**/*.ts', { cwd: SERVER_SRC_DIR })
    expect(ceFiles.length).toBeGreaterThan(0)
    for (const rel of ceFiles) {
      const source = readFileSync(resolve(SERVER_SRC_DIR, rel), 'utf8')
      expect(source, `${rel} must not import child_process`).not.toMatch(/child_process/)
      expect(source, `${rel} must not spawn git subprocesses`).not.toMatch(/execFileSync\(\s*['"]git['"]/)
    }

    // Ephemeral exam harness must not import or directly instantiate ClinicalScoreService / modules/cds
    const harnessSource = readFileSync(resolve(SERVER_SRC_DIR, 'dsap-exam-harness.ts'), 'utf8')
    expect(harnessSource).not.toMatch(/modules\/cds/)
    expect(harnessSource).not.toMatch(/new\s+ClinicalScoreService\b/)

    // Unconnected external-evidence-source narrow port reports explicit status (never empty ready array)
    const unconnected = createUnconnectedExternalEvidenceSourceProvider()
    expect(unconnected.portKey).toBe('external-evidence-source')
    expect(unconnected.provider).toBe('unconnected')
    expect(unconnected.queryPatientEvidence({
      context: { workspaceId: 'ws-1', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-1', patientId: 'patient-1' },
    })).toMatchObject({
      status: 'unconnected',
      provider: 'unconnected',
    })
  })

  it('serves all 32 migrated clinical-evidence & cds HTTP routes without case-simulation, drives exam scoring via DISEASE_PACK_EXAM_SCORER_PORT, and blocks /api/sim/v1/local-ingestion/*', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-ce-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const dbPath = join(dir, 'clinmesh.sqlite')
    const database = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: dbPath })
    cleanups.push(() => database.close())
    applyMigrations(database)

    const guidelineDbPath = join(dir, 'guidelines.sqlite')
    const guidelineCorpus = new GuidelineCorpus({ databasePath: guidelineDbPath })
    cleanups.push(() => guidelineCorpus.close())
    const miGuidelineDoc: GuidelineDocument = {
      passages: [
        {
          locator: 'PDF 物理第 12 页',
          text: '急性心肌梗死患者应立即完善12导联心电图及高敏肌钙蛋白检查。',
        },
      ],
      source: {
        documentType: 'guideline',
        format: 'pdf',
        id: 'synthetic-mi-guideline-w2',
        license: { id: 'CC0', url: 'https://example.test/license', usage: 'open' },
        population: 'adult',
        publisher: '合成心血管指南机构',
        scope: 'W2-1 无仿真离线指南检索验证',
        sha256: 'e'.repeat(64),
        specialty: 'cardiology',
        status: 'active',
        title: '合成急性心肌梗死诊疗测试指南',
        topics: [{ diagnosisQueries: ['心肌梗死'], terms: ['心肌梗死'] }],
        url: 'https://example.test/mi-guideline',
        version: '2026',
      },
    }
    guidelineCorpus.importDocuments([miGuidelineDoc])

    const nowIso = '2026-08-24T10:00:00+08:00'
    const fixedNow = () => new Date(nowIso)
    const businessClock = createBusinessClock({ mode: 'virtual', database, now: () => new Date(0) })
    const inTransactionHooks = new InTransactionHookRegistry({ database })
    const fhir = new FhirRepository(database, { cursorSecret: TEST_SECRET, now: fixedNow })
    const commands = new CommandExecutor(database, fhir, { businessClock, inTransactionHooks, now: fixedNow })
    const workspaces = new WorkspaceRepository(database)
    const unitOfWork = new SqliteUnitOfWork({
      businessClock,
      commands,
      database,
      fhir,
      inTransactionHooks,
      now: fixedNow,
      workspaces,
    })

    // Seed minimal workspace + epoch + virtual clock WITHOUT case-simulation
    database.driver.prepare(`
      INSERT OR IGNORE INTO scenario_definition (scenario_id, version, kind, schema_version)
      VALUES ('w2-live-ready-test', '1.0.0', 'candidate', '1.0')
    `).run()
    workspaces.install({
      workspaceId: 'workspace-demo',
      workspaceName: 'W2 Platform Test Workspace',
      epoch: 'epoch-1',
      scenarioId: 'w2-live-ready-test',
      scenarioRunId: 'run-1',
    })
    businessClock.state.seedEpochState({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      scenarioRunId: 'run-1',
      scenarioId: 'w2-live-ready-test',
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

    // Boot ModuleHost explicitly WITHOUT case-simulation or agent-mirage using 3-phase self-assembly!
    const host = await ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({
          hospitalPackService: hospitalCatalog,
          referenceData,
        }),
        createDataGovernanceModule({ dataGovernance, syncOnBoot: false, closeOnShutdown: false }),
        createBillingModule({ tokenSecret: TEST_SECRET, now: fixedNow }),
        createClinicalEvidenceModule({
          createExamHarness: createEphemeralExamHarness,
          diseasePackDirs: [SYNTHETIC_PACK_DIR],
          guidelines: guidelineCorpus,
          now: fixedNow,
          registeredClinicianReviewers: [
            {
              licenseVerified: true,
              nameZh: '合成测试审核人',
              reviewerId: 'reviewer-syn-cardio-01',
              specialty: 'cardiology',
            },
            REVIEWER,
          ],
          skipStartupExamVerification: true,
          tokenSecret: TEST_SECRET,
          verifyStartupActivePacks: false,
        }),
        createCdsModule({ guidelines: guidelineCorpus }),
        createDiagnosticsModule({}),
        createPharmacyModule({}),
        createOutpatientModule({ now: fixedNow, tokenSecret: TEST_SECRET }),
        createInpatientModule({}),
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

    const clinicalEvidence = host.ports.resolve(CLINICAL_EVIDENCE_PORT) as ClinicalEvidenceService
    const cds = host.ports.resolve(CDS_PORT)

    const app = new Hono()
    host.mountRoutes(app)
    hospitalCatalog.bindEpochPack({ workspaceId: 'workspace-demo', epoch: 'epoch-1' })

    expect(host.bootedModules).not.toContain('case-simulation')
    expect(host.bootedModules).toContain('clinical-evidence')
    expect(host.bootedModules).toContain('cds')
    expect(host.bootedModules.indexOf('clinical-evidence')).toBeLessThan(host.bootedModules.indexOf('cds'))

    // Verify all W2-1 ports are registered and linked
    expect(host.ports.resolve(CLINICAL_EVIDENCE_PORT)).toBe(clinicalEvidence)
    expect(host.ports.resolve(CDS_PORT)).toBe(cds)
    expect(host.ports.resolve(EXTERNAL_EVIDENCE_SOURCE_PORT).portKey).toBe('external-evidence-source')
    expect(host.ports.resolve(EXTERNAL_EVIDENCE_SOURCE_PORT).provider).toBe('internal')
    expect(() => host.ports.resolve(EXTERNAL_EVIDENCE_SOURCE_PORT).queryPatientEvidence({
      context: { workspaceId: '   ', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-1', patientId: 'patient-1' },
    })).toThrow()
    expect(host.ports.has(DISEASE_PACK_EXAM_SCORER_PORT)).toBe(true)
    expect(host.ports.has(OUTPATIENT_SUBJECT_RESOLVER_PORT)).toBe(true)
    expect(host.ports.has(INPATIENT_SUBJECT_RESOLVER_PORT)).toBe(true)
    const cdsExamScorerPort = host.ports.resolve(DISEASE_PACK_EXAM_SCORER_PORT)
    expect(clinicalEvidence.diseasePackExam.attachedExamScorer).toBe(cdsExamScorerPort)

    // Spy on external-evidence-source.queryPatientEvidence to confirm zero duplicate queries per ledger read
    const realQueryPatientEvidence = clinicalEvidence.externalEvidenceSource.queryPatientEvidence.bind(
      clinicalEvidence.externalEvidenceSource,
    )
    let externalEvidenceQueryCount = 0
    clinicalEvidence.externalEvidenceSource.queryPatientEvidence = (input) => {
      externalEvidenceQueryCount += 1
      return realQueryPatientEvidence(input)
    }

    // Seed FHIR Practitioner / Location / PractitionerRole for demo admin, doctor & inpatient-doctor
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
      {
        locationId: 'ward-general',
        locationName: '心血管内科病区',
        practitionerId: 'practitioner-inpatient-doctor',
        practitionerName: '合成住院医生',
        roleCode: 'inpatient-doctor',
        roleId: 'practitioner-role-inpatient-doctor',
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

    const signIn = async (email: string) => {
      const res = await app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ email, password }),
      })
      expect(res.status, await res.clone().text()).toBe(200)
      const cookie = res.headers.getSetCookie().map(c => c.split(';')[0]!).join('; ')
      await rememberCookiePractitionerRole({ app }, cookie)
      return cookie
    }
    const adminCookie = await signIn('admin@demo.clinmesh.local')
    await installAndEnableFixturePack({ app, identity }, adminCookie, SYNTHETIC_PACK_DIR)
    const doctorCookie = await signIn('doctor@demo.clinmesh.local')
    const inpatientDoctorCookie = await signIn('inpatient-doctor@demo.clinmesh.local')

    // Seed hospital department, ward, bed, Patient, outpatient_case & inpatient_admission (ZERO case-simulation!)
    database.driver.prepare(`
      INSERT INTO outpatient_catalog (
        workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen
      ) VALUES ('workspace-demo', 'epoch-1', 'dept-cardiology', 'department', 'dept-cardiology', '心血管内科', 'Cardiology', 0)
    `).run()
    database.driver.prepare(`
      INSERT INTO inpatient_ward (
        workspace_id, epoch, ward_id, organization_id, name
      ) VALUES ('workspace-demo', 'epoch-1', 'ward-general', 'organization-inpatient-medicine', '心血管内科病区')
    `).run()
    database.driver.prepare(`
      INSERT INTO inpatient_bed (
        workspace_id, epoch, bed_id, ward_id, room_id, name, daily_price_fen
      ) VALUES ('workspace-demo', 'epoch-1', 'bed-general-1', 'ward-general', 'room-1', '1床', 12000)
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
    const w2ActorId = (database.driver.prepare(
      "SELECT actor_id FROM workspace_actor WHERE workspace_id = 'workspace-demo' LIMIT 1",
    ).get() as { actor_id: string }).actor_id
    const nowUtc = new Date(Date.parse(nowIso)).toISOString()
    database.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id, status,
        readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
        assigned_by_actor_id, assigned_at, ended_at
      ) VALUES (
        'workspace-demo', 'epoch-1', ?, ?, 'outpatient', ?,
        'outpatient-attending', 'dept-cardiology', NULL, 'practitioner-role-outpatient-doctor', 'active',
        NULL, 'outpatient-claim', ?, NULL,
        ?, ?, NULL
      )
    `).run(`cta-w2-op-${caseId}`, patientId, caseId, `Encounter/${encounterId}`, w2ActorId, nowUtc)

    // Seed an admitted inpatient stay for the same patient (zero case-simulation!)
    const admissionId = `adm-w2-${randomUUID()}`
    fhir.create(doctorActor, {
      resourceType: 'Encounter',
      id: admissionId,
      status: 'in-progress',
      class: [{ coding: [{ code: 'IMP', system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode' }] }],
      subject: { reference: `Patient/${patientId}` },
    })
    database.driver.prepare(`
      INSERT INTO inpatient_admission (
        workspace_id, epoch, admission_id, patient_id, inpatient_number, admission_route,
        ward_id, organization_id, status, financial_status, record_status, registered_at, admitted_at
      ) VALUES (
        'workspace-demo', 'epoch-1', ?, ?, 'IP-W2-0001', 'direct',
        'ward-general', 'organization-inpatient-medicine', 'admitted', 'open', 'open', ?, ?
      )
    `).run(admissionId, patientId, nowIso, nowIso)
    database.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id, status,
        readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
        assigned_by_actor_id, assigned_at, ended_at
      ) VALUES (
        'workspace-demo', 'epoch-1', ?, ?, 'inpatient', ?,
        'unit-pool', 'organization-inpatient-medicine', 'ward-general', NULL, 'active',
        NULL, 'inpatient-admission', ?, NULL,
        ?, ?, NULL
      )
    `).run(`cta-w2-ip-${admissionId}`, patientId, admissionId, `Encounter/${admissionId}`, w2ActorId, nowUtc)
    database.driver.prepare(`
      INSERT INTO inpatient_bed_occupancy (
        workspace_id, epoch, occupancy_id, bed_id, admission_id, started_at
      ) VALUES ('workspace-demo', 'epoch-1', ?, 'bed-general-1', ?, ?)
    `).run(`occ-w2-${randomUUID()}`, admissionId, nowIso)

    // Attach a non-simulation external evidence reader via the narrow port (2 records: one verified in outpatient, one in inpatient)
    clinicalEvidence.attachExternalVisibleHistoryReader(input => (
      input.subject.patientId === patientId
        ? [
            {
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
            },
            {
              entryId: 'ext-w2-entry-2',
              sourceReference: 'ext-w2-ldl-1',
              resourceType: 'Observation',
              clinicalDate: '2026-08-18T09:00:00+08:00',
              title: '外院血脂检验报告',
              clinical: {
                title: '外院血脂检验报告',
                code: { coding: [{ code: '13457-7', display: '低密度脂蛋白胆固醇', system: 'http://loinc.org' }], text: '低密度脂蛋白胆固醇' },
                effectiveDateTime: '2026-08-18T09:00:00+08:00',
                issued: '2026-08-18T09:30:00+08:00',
                status: 'final',
                valueQuantity: { code: 'mmol/L', system: 'http://unitsofmeasure.org', unit: 'mmol/L', value: 3.4 },
              },
            },
          ]
        : []
    ))

    const postJson = (cookie: string, path: string, body: unknown, withIdempotency = true) => (
      app.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie,
          ...(withIdempotency ? { 'idempotency-key': `idem-${randomUUID()}` } : {}),
          origin: ORIGIN,
          ...practitionerRoleHeader(cookie),
        },
        body: JSON.stringify(body),
      })
    )

    // ── A. Catalog routes (2) ────────────────────────────────────────────────
    const catalogRes = await app.request('/api/his/v1/catalogs/disease-packs', {
      headers: { cookie: doctorCookie },
    })
    expect(catalogRes.status, await catalogRes.clone().text()).toBe(200)
    const catalog = diseasePackCatalogListSchema.parse(await catalogRes.json())
    expect(catalog.items.some(p => p.id === 'coronary-cad')).toBe(true)

    const vocabRes = await app.request('/api/his/v1/catalogs/concept-vocabulary?packId=coronary-cad', {
      headers: { cookie: doctorCookie },
    })
    expect(vocabRes.status, await vocabRes.clone().text()).toBe(200)
    expect(conceptVocabularyCatalogResponseSchema.parse(await vocabRes.json()).vocabulary.nodes.length).toBeGreaterThan(0)

    // ── B. Local Ingestion + Identity Quarantine (3 routes + /api/sim/v1 404) ─
    const legacySimIngestRes = await postJson(adminCookie, '/api/sim/v1/local-ingestion/batches', {})
    expect(legacySimIngestRes.status).toBe(404)

    const ingestRes = await postJson(adminCookie, '/api/his/v1/local-ingestion/batches', {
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
    })
    expect(ingestRes.status, await ingestRes.clone().text()).toBe(200)
    expect(ingestLocalSourceBatchResponseSchema.parse(await ingestRes.json()).data.visibleInClinicalLedger).toBe(true)

    // Ingest an unlinked candidate without localPatientId -> enters identity quarantine -> admin confirms merge
    const quarantinedIngestRes = await postJson(adminCookie, '/api/his/v1/local-ingestion/batches', {
      batchId: `batch-w2-quar-${randomUUID()}`,
      expectedItemCount: 1,
      hospitalId: 'hospital-synthetic-clinmesh',
      sourceSystemId: 'clinmesh-sim-lis-v2',
      specimen_barcode: `SPEC-W2-Q-${randomUUID()}`,
      patient_ref: {
        externalPatientId: `EXT-W2-UNLINKED-${randomUUID()}`,
        fullName: '王明远',
        birthDate: '1968-04-12',
        nationalId,
        phone: '13999998888',
      },
      records: [{
        externalReportId: `RPT-W2-Q-${randomUUID()}`,
        orderId: `ORD-W2-Q-${randomUUID()}`,
        analyte_local_code: 'LDL',
        analyte_label: '低密度脂蛋白胆固醇',
        result_num: 2.9,
        uom_text: 'mmol/L',
        collected_ts: '2026-08-24T08:40:00+08:00',
        released_ts: '2026-08-24T09:20:00+08:00',
        report_status: 'final',
        version: 1,
      }],
    })
    expect(quarantinedIngestRes.status, await quarantinedIngestRes.clone().text()).toBe(200)
    const quarantinedData = ingestLocalSourceBatchResponseSchema.parse(await quarantinedIngestRes.json()).data
    expect(quarantinedData.identityCandidate.resolutionStatus).toBe('pending-review')

    const quarantineRes = await app.request('/api/his/v1/identity-quarantine', {
      headers: { cookie: adminCookie },
    })
    expect(quarantineRes.status, await quarantineRes.clone().text()).toBe(200)
    const quarantineList = listIdentityQuarantineResponseSchema.parse(await quarantineRes.json())
    expect(quarantineList.items.some(item => item.candidateId === quarantinedData.identityCandidate.candidateId)).toBe(true)

    const confirmMergeRes = await postJson(
      adminCookie,
      `/api/his/v1/identity-quarantine/${quarantinedData.identityCandidate.candidateId}/confirm-merge`,
      {
        decision: 'confirm-merge',
        targetPatientId: patientId,
        auditNote: '无仿真模式下核对身份证号与出生日期一致，确认并档',
      },
    )
    expect(confirmMergeRes.status, await confirmMergeRes.clone().text()).toBe(200)
    const merged = confirmIdentityQuarantineMergeResponseSchema.parse(await confirmMergeRes.json())
    expect(merged.data.candidate.resolutionStatus).toBe('confirmed-merged')
    expect(merged.data.releasedObservationCount).toBe(1)

    // ── C. Outpatient DSAP routes (8 clinical-evidence + 2 cds prompt cards) ─
    externalEvidenceQueryCount = 0
    const ledgerRes = await app.request(`/api/his/v1/outpatient/cases/${caseId}/clinical-fact-ledger`, {
      headers: { cookie: doctorCookie },
    })
    expect(ledgerRes.status, await ledgerRes.clone().text()).toBe(200)
    expect(externalEvidenceQueryCount).toBe(1)
    const ledger = clinicalFactLedgerSchema.parse(await ledgerRes.json())
    expect(ledger.facts.some(f => f.itemCode.code === '2160-0' && f.provenance.sourceSystemId === 'clinmesh-sim-lis-v2')).toBe(true)
    expect(ledger.facts.some(f => f.itemCode.code === 'I21.4')).toBe(true)
    const externalCreaFact = ledger.facts.find(f => f.institutionScope === 'external' && f.itemCode.code === '2160-0')
    expect(externalCreaFact).toBeDefined()
    expect(externalCreaFact!.eligibleForScoringAndRedLine).toBe(false)

    const verifyRes = await postJson(doctorCookie, `/api/his/v1/outpatient/cases/${caseId}/clinical-fact-verifications`, {
      factId: externalCreaFact!.factId,
      decision: 'verified',
      expectedSourceVersion: externalCreaFact!.provenance.recordVersion,
      note: '核对外院纸质报告与检验单编号一致',
    })
    expect(verifyRes.status, await verifyRes.clone().text()).toBe(200)
    expect(clinicalFactVerificationResponseSchema.parse(await verifyRes.json()).data.verification.decision).toBe('verified')

    const packsRes = await app.request(`/api/his/v1/outpatient/cases/${caseId}/disease-packs`, {
      headers: { cookie: doctorCookie },
    })
    expect(packsRes.status, await packsRes.clone().text()).toBe(200)
    const opCad = diseasePackRuntimeBundleSchema.parse(await packsRes.json()).packs.find(p => p.packId === 'coronary-cad')!
    expect(opCad).toBeDefined()

    const toggleRes = await postJson(doctorCookie, `/api/his/v1/outpatient/cases/${caseId}/disease-packs/coronary-cad/toggle`, {
      expectedVersion: opCad.manualOverrideVersion,
      overrideMode: 'enabled',
      note: '无仿真环境手动确认启用冠心病专病包',
    })
    expect(toggleRes.status, await toggleRes.clone().text()).toBe(200)

    const opReadinessRes = await app.request(
      `/api/his/v1/outpatient/cases/${caseId}/disease-packs/coronary-cad/tasks/pci-preop-guideline-advice/readiness`,
      { headers: { cookie: doctorCookie } },
    )
    expect(opReadinessRes.status, await opReadinessRes.clone().text()).toBe(200)
    expect(diseasePackTaskReadinessResultSchema.parse(await opReadinessRes.json()).taskId).toBe('pci-preop-guideline-advice')

    const opTaskFactsRes = await app.request(
      `/api/his/v1/outpatient/cases/${caseId}/disease-packs/coronary-cad/tasks/pci-preop-guideline-advice/facts`,
      { headers: { cookie: doctorCookie } },
    )
    expect(opTaskFactsRes.status, await opTaskFactsRes.clone().text()).toBe(200)
    expect(diseasePackTaskFactsResponseSchema.parse(await opTaskFactsRes.json()).taskId).toBe('pci-preop-guideline-advice')

    const opAuthorizeRes = await postJson(
      doctorCookie,
      `/api/his/v1/outpatient/cases/${caseId}/disease-packs/coronary-cad/tools/authorize`,
      { operationId: 'inpatient.clinical-fact-ledger.read' },
      false,
    )
    expect(opAuthorizeRes.status, await opAuthorizeRes.clone().text()).toBe(200)
    expect(diseasePackToolAuthorizeResponseSchema.parse(await opAuthorizeRes.json()).authorized).toBe(true)

    const opKnowledgeRes = await app.request(
      `/api/his/v1/outpatient/cases/${caseId}/disease-packs/coronary-cad/knowledge`,
      { headers: { cookie: doctorCookie } },
    )
    expect(opKnowledgeRes.status, await opKnowledgeRes.clone().text()).toBe(200)
    expect(diseasePackKnowledgeEvaluationSchema.parse(await opKnowledgeRes.json()).packId).toBe('coronary-cad')

    const opPromptsRes = await app.request(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, {
      headers: { cookie: doctorCookie },
    })
    expect(opPromptsRes.status, await opPromptsRes.clone().text()).toBe(200)
    const opPrompts = clinicalPromptBundleSchema.parse(await opPromptsRes.json())
    expect(opPrompts.cards.length).toBeGreaterThan(0)

    const opDismissTarget = opPrompts.cards.find(c => c.blockingTier !== 'red-line')
    expect(opDismissTarget).toBeDefined()
    const opDismissRes = await postJson(
      doctorCookie,
      `/api/his/v1/doctor/cases/${caseId}/clinical-prompts/${encodeURIComponent(opDismissTarget!.cardId)}/dismiss`,
      {
        input: {
          note: '临床已评估并在无仿真模式下核实',
          reasonCode: 'clinical-judgement',
          timing: 'encounter-open',
        },
      },
    )
    expect(opDismissRes.status, await opDismissRes.clone().text()).toBe(200)
    expect(clinicalPromptDismissResponseSchema.parse(await opDismissRes.json()).data.status).toBe('dismissed')

    // ── D. ALL 10 Inpatient DSAP routes (8 clinical-evidence + 2 cds prompt cards via INPATIENT_SUBJECT_RESOLVER_PORT) ─
    externalEvidenceQueryCount = 0
    const ipLedgerRes = await app.request(`/api/his/v1/inpatient/admissions/${admissionId}/clinical-fact-ledger`, {
      headers: { cookie: inpatientDoctorCookie },
    })
    expect(ipLedgerRes.status, await ipLedgerRes.clone().text()).toBe(200)
    expect(externalEvidenceQueryCount).toBe(1)
    const ipLedger = clinicalFactLedgerSchema.parse(await ipLedgerRes.json())
    expect(ipLedger.subjectKind).toBe('inpatient')
    expect(ipLedger.subjectId).toBe(admissionId)
    expect(ipLedger.facts.some(f => f.itemCode.code === '2160-0' && f.provenance.sourceSystemId === 'clinmesh-sim-lis-v2')).toBe(true)
    const externalLdlFact = ipLedger.facts.find(f => f.institutionScope === 'external' && f.itemCode.code === '13457-7')
    expect(externalLdlFact).toBeDefined()

    const ipVerifyRes = await postJson(
      inpatientDoctorCookie,
      `/api/his/v1/inpatient/admissions/${admissionId}/clinical-fact-verifications`,
      {
        factId: externalLdlFact!.factId,
        decision: 'verified',
        expectedSourceVersion: externalLdlFact!.provenance.recordVersion,
        note: '住院管床医生核对外院血脂化验单一致',
      },
    )
    expect(ipVerifyRes.status, await ipVerifyRes.clone().text()).toBe(200)
    expect(clinicalFactVerificationResponseSchema.parse(await ipVerifyRes.json()).data.verification.decision).toBe('verified')

    const ipPacksRes = await app.request(`/api/his/v1/inpatient/admissions/${admissionId}/disease-packs`, {
      headers: { cookie: inpatientDoctorCookie },
    })
    expect(ipPacksRes.status, await ipPacksRes.clone().text()).toBe(200)
    const ipCad = diseasePackRuntimeBundleSchema.parse(await ipPacksRes.json()).packs.find(p => p.packId === 'coronary-cad')!
    expect(ipCad).toBeDefined()

    const ipToggleRes = await postJson(
      inpatientDoctorCookie,
      `/api/his/v1/inpatient/admissions/${admissionId}/disease-packs/coronary-cad/toggle`,
      { expectedVersion: ipCad.manualOverrideVersion, overrideMode: 'enabled', note: '住院无仿真模式手动确认启用冠心病专病包' },
    )
    expect(ipToggleRes.status, await ipToggleRes.clone().text()).toBe(200)

    const ipReadinessRes = await app.request(
      `/api/his/v1/inpatient/admissions/${admissionId}/disease-packs/coronary-cad/tasks/pci-preop-guideline-advice/readiness`,
      { headers: { cookie: inpatientDoctorCookie } },
    )
    expect(ipReadinessRes.status, await ipReadinessRes.clone().text()).toBe(200)
    expect(diseasePackTaskReadinessResultSchema.parse(await ipReadinessRes.json()).taskId).toBe('pci-preop-guideline-advice')

    const ipTaskFactsRes = await app.request(
      `/api/his/v1/inpatient/admissions/${admissionId}/disease-packs/coronary-cad/tasks/pci-preop-guideline-advice/facts`,
      { headers: { cookie: inpatientDoctorCookie } },
    )
    expect(ipTaskFactsRes.status, await ipTaskFactsRes.clone().text()).toBe(200)
    expect(diseasePackTaskFactsResponseSchema.parse(await ipTaskFactsRes.json()).taskId).toBe('pci-preop-guideline-advice')

    const ipAuthorizeRes = await postJson(
      inpatientDoctorCookie,
      `/api/his/v1/inpatient/admissions/${admissionId}/disease-packs/coronary-cad/tools/authorize`,
      { operationId: 'inpatient.clinical-fact-ledger.read' },
      false,
    )
    expect(ipAuthorizeRes.status, await ipAuthorizeRes.clone().text()).toBe(200)
    expect(diseasePackToolAuthorizeResponseSchema.parse(await ipAuthorizeRes.json()).authorized).toBe(true)

    const ipKnowledgeRes = await app.request(
      `/api/his/v1/inpatient/admissions/${admissionId}/disease-packs/coronary-cad/knowledge`,
      { headers: { cookie: inpatientDoctorCookie } },
    )
    expect(ipKnowledgeRes.status, await ipKnowledgeRes.clone().text()).toBe(200)
    expect(diseasePackKnowledgeEvaluationSchema.parse(await ipKnowledgeRes.json()).packId).toBe('coronary-cad')

    const ipPromptsRes = await app.request(
      `/api/his/v1/inpatient/admissions/${admissionId}/clinical-prompts?timing=encounter-open`,
      { headers: { cookie: inpatientDoctorCookie } },
    )
    expect(ipPromptsRes.status, await ipPromptsRes.clone().text()).toBe(200)
    const ipPrompts = clinicalPromptBundleSchema.parse(await ipPromptsRes.json())
    expect(ipPrompts.cards.length).toBeGreaterThan(0)

    const ipDismissTarget = ipPrompts.cards.find(c => c.blockingTier !== 'red-line')
    expect(ipDismissTarget).toBeDefined()
    const ipDismissRes = await postJson(
      inpatientDoctorCookie,
      `/api/his/v1/inpatient/admissions/${admissionId}/clinical-prompts/${encodeURIComponent(ipDismissTarget!.cardId)}/dismiss`,
      {
        input: {
          note: '住院医生已评估并忽略',
          reasonCode: 'clinical-judgement',
          timing: 'encounter-open',
        },
      },
    )
    expect(ipDismissRes.status, await ipDismissRes.clone().text()).toBe(200)
    expect(clinicalPromptDismissResponseSchema.parse(await ipDismissRes.json()).data.status).toBe('dismissed')

    // ── E. Admin Exam Runner + Scoped Enablement (proving real DISEASE_PACK_EXAM_SCORER_PORT usage) ─
    // 1) Detaching DISEASE_PACK_EXAM_SCORER_PORT must fail closed with 503 EXAM_SCORER_UNAVAILABLE (never silent bypass)
    clinicalEvidence.attachExamScorer(undefined)
    const departmentCode = hospitalCatalog.getEpochBoundPack('workspace-demo', 'epoch-1')!.organization.departments[0]!.code
    const enablementRows = () => database.driver.prepare(`
      SELECT status, revision, enabled_by_actor_id FROM disease_pack_enablement
      WHERE workspace_id = 'workspace-demo' AND pack_id = 'coronary-cad'
        AND scope_kind = 'department' AND scope_key = ?
    `).all(departmentCode)
    expect(enablementRows()).toEqual([])
    const detachedExamRes = await postJson(adminCookie, '/api/his/v1/admin/disease-packs/exam/run', { packId: 'coronary-cad' }, false)
    expect(detachedExamRes.status).toBe(503)
    expect(apiErrorSchema.parse(await detachedExamRes.json()).error.code).toBe('EXAM_SCORER_UNAVAILABLE')
    expect(enablementRows()).toEqual([])

    // 2) Re-attach tracked wrapper over cds's registered DISEASE_PACK_EXAM_SCORER_PORT and prove real invocation
    let createEphemeralScorerCalls = 0
    let ephemeralOutpatientSnapshotCalls = 0
    const trackedExamScorerPort: DiseasePackExamScorerPort = {
      outpatientSnapshot: (actor, targetCaseId, cutoff, enforce) => (
        cdsExamScorerPort.outpatientSnapshot(actor, targetCaseId, cutoff, enforce)
      ),
      createEphemeralScorer(deps) {
        createEphemeralScorerCalls += 1
        const instance = cdsExamScorerPort.createEphemeralScorer(deps)
        return {
          ...instance,
          outpatientSnapshot(actor, targetCaseId, cutoff, enforce) {
            ephemeralOutpatientSnapshotCalls += 1
            return instance.outpatientSnapshot(actor, targetCaseId, cutoff, enforce)
          },
        }
      },
    }
    clinicalEvidence.attachExamScorer(trackedExamScorerPort)

    const examRes = await postJson(adminCookie, '/api/his/v1/admin/disease-packs/exam/run', { packId: 'coronary-cad' }, false)
    expect(examRes.status, await examRes.clone().text()).toBe(200)
    const exam = dsapExamRunResponseSchema.parse(await examRes.json())
    expect(exam.passed).toBe(true)
    expect(exam.report.packAdditionAudit.measurementBasis).toBe('unmeasured')
    expect(exam.report.packAdditionAudit.platformChangesZero).toBe(false)
    expect(exam.report.checks).toMatchObject({ sourceAudit: 'not-run', officialOperatorLocks: 'not-run', frozenBaseline: 'not-run' })
    expect(exam.report.migrationDiffCount).toBeNull()
    expect(createEphemeralScorerCalls).toBeGreaterThanOrEqual(1)
    expect(ephemeralOutpatientSnapshotCalls).toBeGreaterThanOrEqual(1)

    const enableRes = await postJson(adminCookie, '/api/his/v1/admin/disease-packs/coronary-cad/enable', {
      scope: { kind: 'department', departmentCode }, packVersion: clinicalEvidence.diseasePacks.registry.getEffective('coronary-cad').pack.manifest.version,
      expectedRevision: 0, note: '无仿真环境下验证已安装版本按科室启用并记录管理员署名',
    })
    expect(enableRes.status, await enableRes.clone().text()).toBe(200)
    const adminActor = (await identity.resolveSessionContext(new Headers({ cookie: adminCookie, ...practitionerRoleHeader(adminCookie) }))).actor
    expect(adminDiseasePackEnablementResponseSchema.parse(await enableRes.json()).enablement).toMatchObject({
      scope: { kind: 'department', departmentCode }, status: 'enabled', revision: 1, enabledByActorId: adminActor.actorId,
    })
    expect(enablementRows()).toEqual([{ status: 'enabled', revision: 1, enabled_by_actor_id: adminActor.actorId }])
    expect(adminActor.actorId).not.toBe('actor-system-background')

    // ── F. ALL 5 Offline Knowledge Pipeline & Search routes ──────────────────
    const v1Doc = syntheticTestGuidelineDocSchema.parse(
      JSON.parse(readFileSync(join(SYNTHETIC_GUIDELINES_DIR, 'synthetic-syndrome-guideline-v1.json'), 'utf8')),
    )
    const v2Doc = syntheticTestGuidelineDocSchema.parse(
      JSON.parse(readFileSync(join(SYNTHETIC_GUIDELINES_DIR, 'synthetic-syndrome-guideline-v2.json'), 'utf8')),
    )

    const draftPipeRes = await postJson(adminCookie, '/api/his/v1/offline/knowledge-claims/draft-pipeline', {
      effectiveFrom: '2026-06-01T00:00:00Z',
      packId: 'synthetic-test-syndrome',
      snapshotVersion: '2026.06.v1',
      sourceDocument: v1Doc,
      topicId: 'syn-pci-guidance-card',
      version: '1.0.0',
    }, false)
    expect(draftPipeRes.status, await draftPipeRes.clone().text()).toBe(200)
    const v1Snapshot = offlineKnowledgePipelineResultSchema.parse(await draftPipeRes.json()).publishedSnapshot!
    expect(v1Snapshot.claims.length).toBeGreaterThan(0)

    const v2ConflictCandidate: DraftedKnowledgeClaimCandidate = {
      anchor: {
        locator: 'PDF 物理第 35 页',
        page: 35,
        quoteFragment: 'In patients undergoing PCI, new-generation DES should be used in preference to BMS',
        sha256: v2Doc.sha256,
        sourceId: v2Doc.sourceId,
        title: v2Doc.title,
        version: v2Doc.version,
      },
      applicabilityCondition: {
        category: 'diagnosis',
        itemCodes: ['I25.103', 'SYN-DX-01'],
        kind: 'fact',
        presence: 'present',
        requireEligible: true,
      },
      associatedConceptCodes: ['coronary-artery-disease', 'syn-syndrome-dx'],
      candidateId: 'w2-v2-des-cand',
      claimId: 'syn-pci-guidance-card-claim-1-v2',
      packId: 'synthetic-test-syndrome',
      statementZh: 'v2 修订主张：PCI 治疗优先选用新一代药物洗脱支架（DES）。',
      topicId: 'syn-pci-guidance-card',
      version: '2.0.0',
    }
    const diffRes = await postJson(adminCookie, '/api/his/v1/offline/guidelines/diff-report', {
      packId: 'synthetic-test-syndrome',
      snapshot: v1Snapshot,
      v1Document: v1Doc,
      v2Candidates: [v2ConflictCandidate],
      v2Document: v2Doc,
    }, false)
    expect(diffRes.status, await diffRes.clone().text()).toBe(200)
    const diffReport = guidelineSourceDiffReportSchema.parse(await diffRes.json())
    expect(diffReport.expertAdjudicationQueue).toHaveLength(1)

    const adjudicateRes = await postJson(adminCookie, '/api/his/v1/offline/guidelines/adjudicate-conflict', {
      adjudication: {
        conflictId: diffReport.expertAdjudicationQueue[0]!.conflictId,
        decision: 'adopt-new',
        rationaleZh: '核对 v2 原文后批准采纳新主张',
        reviewer: REVIEWER,
      },
      effectiveFrom: '2026-08-24T00:00:00Z',
      report: diffReport,
      snapshot: v1Snapshot,
    }, false)
    expect(adjudicateRes.status, await adjudicateRes.clone().text()).toBe(200)
    expect(adjudicateConflictResultSchema.parse(await adjudicateRes.json()).resolvedConflict.status).toBe('adopted-new')

    const ipPath = `/api/his/v1/inpatient/admissions/${admissionId}/disease-packs`
    const ipPacks = await app.request(ipPath, { headers: { cookie: inpatientDoctorCookie } })
    const syndrome = diseasePackRuntimeBundleSchema.parse(await ipPacks.json()).packs.find(p => p.packId === 'synthetic-test-syndrome')!
    expect(syndrome).toMatchObject({ bindingStatus: 'suggested', activationStatus: 'inactive' })
    const confirmed = await postJson(inpatientDoctorCookie, `${ipPath}/synthetic-test-syndrome/toggle`, {
      expectedVersion: syndrome.manualOverrideVersion, overrideMode: 'enabled', note: '住院医生确认合成专病评估',
    })
    expect(confirmed.status, await confirmed.clone().text()).toBe(200)
    expect(diseasePackToggleResponseSchema.parse(await confirmed.json()).data.bindingStatus).toBe('adopted')

    const impactRes = await postJson(adminCookie, '/api/his/v1/offline/concept-mappings/impact-report', {
      admissionId,
      afterVocabulary: {
        mappings: [],
        nodes: [],
        version: '2.0.0',
      },
      asOfDate: '2026-08-24',
      packId: 'synthetic-test-syndrome',
    }, false)
    expect(impactRes.status, await impactRes.clone().text()).toBe(200)
    expect(conceptMappingImpactReportSchema.parse(await impactRes.json()).packId).toBe('synthetic-test-syndrome')

    const searchRes = await postJson(adminCookie, '/api/his/v1/offline/guidelines/search', {
      population: 'adult',
      query: '心梗',
    }, false)
    expect(searchRes.status, await searchRes.clone().text()).toBe(200)
    expect(offlineGuidelineSearchResponseSchema.parse(await searchRes.json()).guidelines.length).toBeGreaterThan(0)
  }, 90_000)

  it('keeps canonicalStateHash deterministic across fresh, real historical migration upgrade, and backup/restore paths covering all 11 reassigned tables', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-hash-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    // Construct a real historical migration directory excluding the latest migrations (>= 0135)
    const legacyMigrationDir = join(dir, 'legacy-drizzle')
    mkdirSync(legacyMigrationDir, { recursive: true })
    const allMigrationFiles = readdirSync(DRIZZLE_DIR).filter(f => f.endsWith('.sql')).sort()
    const legacyMigrationFiles = allMigrationFiles.filter(f => f < '0135_')
    expect(legacyMigrationFiles.length).toBeGreaterThan(0)
    expect(legacyMigrationFiles.length).toBeLessThan(allMigrationFiles.length)
    for (const file of legacyMigrationFiles) {
      copyFileSync(join(DRIZZLE_DIR, file), join(legacyMigrationDir, file))
    }

    const REASSIGNED_11_TABLES = [
      // 8 clinical-evidence tables
      'clinical_fact_verification',
      'disease_pack_activation_override',
      'disease_pack_stage_audit',
      'disease_pack_exit_state',
      'disease_pack_registry_activation',
      'local_ingestion_batch',
      'local_ingestion_quarantine',
      'local_ingestion_record',
      // 3 cds prompt-card tables
      'clinical_prompt_card_snapshot',
      'clinical_prompt_card_dismissal',
      'clinical_prompt_safety_block_audit',
    ] as const

    const seedAllElevenTables = (db: ReturnType<typeof openClinMeshDatabase>) => {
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
      provisionWorkspaceSystemActors(db, { workspaceId: 'ws-hash' })

      // 1. clinical_fact_verification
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
      // 2. disease_pack_activation_override
      db.driver.prepare(`
        INSERT INTO disease_pack_activation_override (
          workspace_id, epoch, subject_kind, subject_id, pack_id, override_mode,
          note, updated_by_actor_id, updated_at, version
        ) VALUES (
          'ws-hash', 'epoch-1', 'outpatient', 'case-1', 'coronary-cad', 'enabled',
          '医生手动确认启用', 'actor-doc', '2026-08-24T10:01:00+08:00', 1
        )
      `).run()
      // 3. disease_pack_stage_audit
      db.driver.prepare(`
        INSERT INTO disease_pack_stage_audit (
          workspace_id, epoch, audit_id, subject_kind, subject_id, pack_id,
          from_stage_id, to_stage_id, recorded_by_actor_id, recorded_at
        ) VALUES (
          'ws-hash', 'epoch-1', 'stage-audit-1', 'outpatient', 'case-1', 'coronary-cad',
          NULL, 'acute-assessment', 'actor-doc', '2026-08-24T10:01:30+08:00'
        )
      `).run()
      // 4. disease_pack_exit_state
      db.driver.prepare(`
        INSERT INTO disease_pack_exit_state (
          workspace_id, epoch, subject_kind, subject_id, pack_id, status,
          exit_criterion_id, exit_reason_zh, matched_fact_ids_json, audit_id,
          exit_summary_delivered, exited_at, re_enabled_at, re_enabled_by_actor_id
        ) VALUES (
          'ws-hash', 'epoch-1', 'outpatient', 'case-1', 't2dm-renal-care', 'exited',
          'ruled-out-t2dm', '已排除诊断', '["fact-1"]', 'exit-audit-1',
          1, '2026-08-24T10:02:00+08:00', NULL, NULL
        )
      `).run()
      // 5. disease_pack_registry_activation
      db.driver.prepare(`
        INSERT INTO disease_pack_registry_activation (
          workspace_id, epoch, pack_id, pack_version, source_fingerprint,
          pack_dir, activated_by_actor_id, activated_at, note
        ) VALUES (
          'ws-hash', 'epoch-1', 'coronary-cad', '2026-11-26.r1', '${'a'.repeat(64)}',
          NULL, 'actor-admin', '2026-08-24T10:02:30+08:00', '上线校验通过'
        )
      `).run()
      // 6. local_ingestion_batch
      db.driver.prepare(`
        INSERT INTO local_ingestion_batch (
          workspace_id, epoch, batch_id, source_system_id, hospital_id,
          expected_count, received_count, status, created_at, completed_at
        ) VALUES (
          'ws-hash', 'epoch-1', 'batch-1', 'clinmesh-sim-lis-v2', 'hospital-synthetic-clinmesh',
          1, 1, 'complete', '2026-08-24T09:00:00+08:00', '2026-08-24T09:01:00+08:00'
        )
      `).run()
      // 7. local_ingestion_quarantine
      db.driver.prepare(`
        INSERT INTO local_ingestion_quarantine (
          workspace_id, epoch, candidate_id, batch_id, source_system_id, external_patient_id,
          target_patient_id, confidence_score, threshold, decision, resolution_status,
          mismatch_reasons_json, patient_payload_json, resolved_by_actor_id,
          resolved_by_practitioner_id, resolved_at, note, created_at
        ) VALUES (
          'ws-hash', 'epoch-1', 'cand-1', 'batch-1', 'clinmesh-sim-lis-v2', 'ext-pat-1',
          'patient-1', 1.0, 0.9, 'matched', 'auto-matched',
          '[]', '{"fullName":"王明远"}', NULL, NULL, NULL, NULL, '2026-08-24T09:00:30+08:00'
        )
      `).run()
      // 8. local_ingestion_record
      db.driver.prepare(`
        INSERT INTO local_ingestion_record (
          workspace_id, epoch, ingestion_record_id, batch_id, candidate_id,
          source_system_id, patient_id, fhir_observation_json, provenance_json, ingested_at
        ) VALUES (
          'ws-hash', 'epoch-1', 'rec-1', 'batch-1', 'cand-1',
          'clinmesh-sim-lis-v2', 'patient-1',
          '{"resourceType":"Observation","id":"obs-ing-1","status":"final"}',
          '{"id":"prov-1","orderedAt":null}',
          '2026-08-24T09:00:45+08:00'
        )
      `).run()
      // 9. clinical_prompt_card_snapshot
      db.driver.prepare(`
        INSERT INTO clinical_prompt_card_snapshot (
          workspace_id, epoch, subject_kind, subject_id, encounter_id, card_id, timing,
          pack_id, pack_version, knowledge_snapshot_version, delivery_mode,
          based_on_fact_versions_json, card_json, created_at, created_as_of
        ) VALUES (
          'ws-hash', 'epoch-1', 'outpatient', 'case-1', 'enc-1', 'card-1', 'encounter-open',
          'coronary-cad', '2026-11-26.r1', '2026.06.v1', 'display',
          '[]', '{"cardId":"card-1"}', '2026-08-24T10:03:00+08:00', '2026-08-24T10:03:00+08:00'
        )
      `).run()
      // 10. clinical_prompt_card_dismissal
      db.driver.prepare(`
        INSERT INTO clinical_prompt_card_dismissal (
          workspace_id, epoch, subject_kind, subject_id, card_id, pack_id,
          reason_code, note, actor_id, dismissed_at, audit_id
        ) VALUES (
          'ws-hash', 'epoch-1', 'outpatient', 'case-1', 'card-1', 'coronary-cad',
          'clinical-judgement', '已评估', 'actor-doc', '2026-08-24T10:03:30+08:00', 'audit-dismiss-1'
        )
      `).run()
      // 11. clinical_prompt_safety_block_audit
      db.driver.prepare(`
        INSERT INTO clinical_prompt_safety_block_audit (
          workspace_id, epoch, audit_id, subject_kind, subject_id, blocked_at,
          timing, pack_id, block_reason, card_summary, detail_json, actor_id
        ) VALUES (
          'ws-hash', 'epoch-1', 'audit-block-1', 'outpatient', 'case-1', '2026-08-24T10:04:00+08:00',
          'order-sign', 'coronary-cad', 'red-line-violation', '红线拦截摘要', '{"ruleId":"rl-1"}', 'actor-doc'
        )
      `).run()
    }

    // Path 1: Fresh database migrated directly to latest schema
    const freshPath = join(dir, 'fresh.sqlite')
    const freshDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: freshPath })
    cleanups.push(() => freshDb.close())
    applyMigrations(freshDb)
    seedAllElevenTables(freshDb)
    const latestSchemaVersion = freshDb.diagnostics().schemaVersion
    const freshHash = canonicalStateHash(freshDb)
    expect(freshHash).toMatch(/^[a-f0-9]{64}$/)
    expect(canonicalStateHash(freshDb)).toBe(freshHash)

    // Path 2: Real historical database upgraded forward from pre-0135 schema -> latest
    const upgradePath = join(dir, 'upgrade.sqlite')
    const upgradeDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: upgradePath })
    cleanups.push(() => upgradeDb.close())
    const legacyResult = applyMigrations(upgradeDb, legacyMigrationDir)
    expect(legacyResult.schemaVersion).toBe(legacyMigrationFiles.length)
    expect(legacyResult.schemaVersion).toBeLessThan(latestSchemaVersion)
    // Confirm pre-0135 database lacks workspace.world_mode prior to upgrade
    const preUpgradeWorkspaceCols = (upgradeDb.driver.pragma('table_info(workspace)') as Array<{ name: string }>)
      .map(col => col.name)
    expect(preUpgradeWorkspaceCols).not.toContain('world_mode')

    seedAllElevenTables(upgradeDb)
    const forwardResult = applyMigrations(upgradeDb)
    expect(forwardResult.applied.length).toBe(allMigrationFiles.length - legacyMigrationFiles.length)
    expect(forwardResult.schemaVersion).toBe(latestSchemaVersion)
    const upgradedHash = canonicalStateHash(upgradeDb)
    expect(upgradedHash).toBe(freshHash)

    // Path 3: Backup and restore from upgraded database
    const backupPath = join(dir, 'backup.sqlite')
    const restoredPath = join(dir, 'restored.sqlite')
    const backupInfo = await backupDatabase(upgradeDb, backupPath)
    expect(backupInfo.canonicalStateHash).toBe(freshHash)

    const restoreInfo = await restoreDatabase({
      authorityDatabasePath: upgradePath,
      backupPath,
      busyTimeoutMs: 5_000,
      destinationPath: restoredPath,
      expectedSchemaVersion: latestSchemaVersion,
    })
    expect(restoreInfo.canonicalStateHash).toBe(freshHash)

    const restoredDb = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: restoredPath })
    cleanups.push(() => restoredDb.close())
    expect(canonicalStateHash(restoredDb)).toBe(freshHash)
    for (const table of REASSIGNED_11_TABLES) {
      const count = (restoredDb.driver.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number }).cnt
      expect(count, `expected non-empty persisted row in ${table}`).toBe(1)
    }
  })
})
