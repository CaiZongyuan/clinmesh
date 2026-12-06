import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  casePackSchema,
  clinMeshPackManifestSchema,
} from '@clinmesh/contracts/data-foundation'
import {
  billingCaseSchema,
  caseLaboratoryCatalogSearchSchema,
  doctorCaseDetailSchema,
  examinationRequestSchema,
  issueLaboratoryRequestResponseSchema,
  laboratoryRequestDraftResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  registrationCatalogSchema,
  scenarioStateSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import {
  inpatientCommandResponseSchema,
  inpatientDetailSchema,
  inpatientListSchema,
} from '@clinmesh/contracts/inpatient'
import {
  inpatientInvestigationCatalogSchema,
  inpatientInvestigationsSchema,
} from '@clinmesh/contracts/inpatient-investigations'
import { startSyntheticInpatientCaseResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import {
  PATIENT_RECORD_SCHEMA_VERSION,
  patientRecordManifestSchema,
} from '@clinmesh/contracts/patient-record'
import {
  startSyntheticCaseResultSchema,
  syntheticCaseRegistrationListSchema,
} from '@clinmesh/contracts/scenario'
import {
  compileVirtualPatientResponseSchema,
  draftAssistResponseSchema,
  exportCasePackResponseSchema,
  exportVirtualPatientRecordResponseSchema,
  materializeVirtualPatientResponseSchema,
  virtualPatientCasePublicViewSchema,
  virtualPatientCaseSchema,
  virtualPatientListResponseSchema,
  virtualPatientLocalizationSchema,
} from '@clinmesh/contracts/virtual-patient'
import { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import { goldenCaseArtifactSchema } from '@clinmesh/data-foundation/fhir-pipeline'
import {
  evaluateDataPolicy,
  findPublicRemoteRedistributionViolations,
} from '@clinmesh/data-foundation/policy-evaluator'
import { LocalFsBlobStore } from '@clinmesh/data-foundation/storage'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyMigrations,
  openClinMeshDatabase,
  type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  CommandExecutor,
  FhirRepository,
  WorkspaceRepository,
  type ActorContext,
} from '../src/kernel/index.ts'
import {
  ImagingPreparationRepository,
  PathologyPreparationRepository,
  PatientPersonaRepository,
  SyntheticCaseRepository,
  SyntheticPatientProfileRepository,
  VirtualPatientError,
  VirtualPatientService,
  assertNotUsableAsObservedResearchCohort,
  checkVirtualPatientExamSupport,
  createVirtualPatientRouter,
  hasValidResidentIdChecksum,
  isValidSyntheticResidentId,
  localizeClinicalLabel,
  localizeVirtualPatientIdentity,
} from '../src/modules/case-simulation/index.ts'
import { IdentityError, type IdentityPort } from '../src/modules/identity/ports.ts'
import { runReferenceDatabaseCli } from '../src/reference-database-cli.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'

const TRUSTED_ORIGIN = 'http://localhost'
const WORKSPACE_ID = 'workspace-demo'
const EPOCH_1 = 'epoch-1'
const SCENARIO_RUN_1 = 'scenario-run-1'

interface StudioHarness {
  readonly dir: string
  readonly db: ClinMeshDatabase
  readonly catalog: DataCatalogStore
  readonly blobStore: LocalFsBlobStore
  readonly service: VirtualPatientService
  readonly profiles: SyntheticPatientProfileRepository
  readonly cases: SyntheticCaseRepository
  readonly personas: PatientPersonaRepository
  readonly imagingPreparations: ImagingPreparationRepository
  readonly pathologyPreparations: PathologyPreparationRepository
  readonly app: Hono
  close(): Promise<void>
}

const activeHarnesses: StudioHarness[] = []
const activeCleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(activeHarnesses.splice(0).map(harness => harness.close()))
  for (const cleanup of activeCleanups.splice(0)) {
    await cleanup()
  }
})

function seedWorkspaceEpoch(db: ClinMeshDatabase): void {
  const workspaces = new WorkspaceRepository(db)
  workspaces.install({
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Demo Workspace',
    epoch: EPOCH_1,
    scenarioId: 'golden-default',
    scenarioRunId: SCENARIO_RUN_1,
  })
}

function createStubIdentityPort(): IdentityPort {
  const resolveActor = async (headers: Headers): Promise<ActorContext> => {
    const actorId = headers.get('x-test-actor')
    if (!actorId) {
      throw new IdentityError('AUTHENTICATION_REQUIRED', 'Authentication required')
    }
    const workspaceId = headers.get('x-test-workspace') ?? WORKSPACE_ID
    const roleCode = headers.get('x-test-role') ?? 'administrator'
    return {
      actorId,
      workspaceId,
      epoch: EPOCH_1,
      roleCode,
      practitionerId: 'prac-test',
      practitionerRoleId: 'pr-test',
      scenarioRunId: SCENARIO_RUN_1,
      organizationId: 'org-test',
      locationId: 'loc-test',
    }
  }

  return {
    assertTrustedMutation(headers: Headers) {
      if (headers.get('origin') !== TRUSTED_ORIGIN) {
        throw new IdentityError('CSRF_REJECTED', 'Untrusted mutation origin')
      }
    },
    resolveRequestActor: (headers: Headers) => resolveActor(headers),
  } as unknown as IdentityPort
}

async function createStudioHarness(): Promise<StudioHarness> {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-vp-studio-'))
  const db = openClinMeshDatabase({
    databasePath: join(dir, 'clinmesh.sqlite'),
    busyTimeoutMs: 5_000,
  })
  applyMigrations(db)
  seedWorkspaceEpoch(db)

  const catalog = new DataCatalogStore({
    databasePath: join(dir, 'clinmesh-catalog.sqlite'),
  })
  const blobStore = new LocalFsBlobStore(join(dir, 'blobs'))
  const fhir = new FhirRepository(db)
  const commands = new CommandExecutor(db, fhir)
  const profiles = new SyntheticPatientProfileRepository(db)
  const cases = new SyntheticCaseRepository(db)
  const personas = new PatientPersonaRepository(db, cases)
  const imagingPreparations = new ImagingPreparationRepository(db)
  const pathologyPreparations = new PathologyPreparationRepository(db)

  const service = new VirtualPatientService({
    database: db,
    commands,
    blobStore,
    catalogStore: catalog,
    profiles,
    cases,
    personas,
    imagingPreparations,
    pathologyPreparations,
  })

  const identity = createStubIdentityPort()
  const app = new Hono()
  app.route('/', createVirtualPatientRouter({ identity, virtualPatients: service }))

  const harness: StudioHarness = {
    dir,
    db,
    catalog,
    blobStore,
    service,
    profiles,
    cases,
    personas,
    imagingPreparations,
    pathologyPreparations,
    app,
    async close() {
      catalog.close()
      db.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
  activeHarnesses.push(harness)
  return harness
}

function authHeaders(roleCode = 'administrator', includeOrigin = true): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-test-actor': `actor-${roleCode}`,
    'x-test-role': roleCode,
    ...(includeOrigin ? { origin: TRUSTED_ORIGIN } : {}),
  }
}

async function createVirtualPatientReferenceDb(directory: string): Promise<string> {
  const databasePath = join(directory, 'vp-reference.sqlite')
  const wstSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026'
  const panelSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/laboratory-panel-cn'
  const datasetReleaseId = 'laboratory-cn@2026-09-01.r1'
  const rangeRule = (low: number, high: number, sex: 'all' | 'female' | 'male' = 'all') => ({
    high, low, notes: '合成成人参考区间', referenceKind: 'range' as const, sex,
    simulationHigh: high, simulationLow: low, sourceLocation: '表 1',
    sourceStandard: 'WS/T 886-2026', sourceType: 'national-standard' as const, sourceVersion: '2026',
  })
  const upperRule = (high: number, simulationLow: number, sex: 'all' | 'female' | 'male' = 'all') => ({
    high, notes: '合成成人参考上限', referenceKind: 'upper-bound' as const, sex,
    simulationHigh: high, simulationLow, sourceLocation: '表 1',
    sourceStandard: 'WS/T 886-2026', sourceType: 'project-curated' as const, sourceVersion: '2026-09-01',
  })
  const testItem = (
    code: string,
    display: string,
    specimen: string,
    unitCode: string,
    precision: number,
    rules: Array<ReturnType<typeof rangeRule> | ReturnType<typeof upperRule>>,
  ) => ({
    concept: {
      code, display, domain: 'laboratory' as const, id: `wst-886:2026:${code}`,
      sourceLocator: `synthetic:laboratory-cn:test:${code}`, status: 'active' as const,
      system: wstSystem, version: '2026',
    },
    definition: {
      adultReferenceRules: rules, alternateCodings: [], analyte: display, category: '临床检验',
      conceptId: `wst-886:2026:${code}`, datasetReleaseId, healthyStrategy: 'uniform' as const,
      kind: 'laboratory-cn-test' as const, precision, resultKind: 'quantity' as const, scale: '定量',
      sourceLocator: `synthetic:laboratory-cn:test:${code}`, sourceVersion: '2026', specimen,
      unit: { code: unitCode, display: unitCode, system: 'http://unitsofmeasure.org' as const },
    },
  })
  const panelItem = (code: string, display: string, specimen: string, members: string[]) => ({
    concept: {
      code, display, domain: 'laboratory' as const, id: `laboratory-panel-cn:2026-09-01:${code}`,
      sourceLocator: `synthetic:laboratory-cn:panel:${code}`, status: 'active' as const,
      system: panelSystem, version: '2026-09-01',
    },
    definition: {
      conceptId: `laboratory-panel-cn:2026-09-01:${code}`, datasetReleaseId,
      kind: 'laboratory-cn-panel' as const, notes: display, sourceLocation: '检验组合',
      sourceLocator: `synthetic:laboratory-cn:panel:${code}`, sourceType: 'project-authored' as const,
      sourceVersion: '2026-09-01', specimen,
    },
    members: members.map((memberCode, index) => ({
      memberConceptId: `wst-886:2026:${memberCode}`, memberOrder: index + 1,
      panelConceptId: `laboratory-panel-cn:2026-09-01:${code}`, relationship: 'contains' as const,
      sourceLocator: `synthetic:laboratory-cn:panel:${code}:${index + 1}`,
    })),
  })
  const tests = [
    testItem('1100301A', '糖化血红蛋白测定', '全血', '%', 1, [rangeRule(4.0, 6.0)]),
    testItem('0501703A', 'D-二聚体测定', '血浆', 'mg/L', 2, [upperRule(0.5, 0.05)]),
  ]
  const panels = [
    panelItem('CN-LAB-HBA1C', '糖化血红蛋白组合', '全血', ['1100301A']),
    panelItem('CN-LAB-COAGULATION', '凝血筛查组合', '血浆', ['0501703A']),
  ]
  const artifactJson = `${JSON.stringify({
    concepts: [...tests.map(item => item.concept), ...panels.map(item => item.concept)],
    laboratoryDefinitions: [...tests.map(item => item.definition), ...panels.map(item => item.definition)],
    laboratoryPanelMembers: panels.flatMap(item => item.members),
    laboratorySpecimens: [],
    laboratoryUnits: [],
    schemaVersion: '1',
  })}\n`
  const manifestPath = join(directory, 'vp-release.json')
  await writeFile(join(directory, 'vp-reference.json'), artifactJson)
  await writeFile(manifestPath, `${JSON.stringify({
    createdAt: '2026-09-02T00:00:00.000Z',
    releaseId: 'vp-reference-v1',
    schemaVersion: '1',
    sources: [{
      acquisitionMethod: 'generated',
      artifactPath: 'vp-reference.json',
      checksum: createHash('sha256').update(artifactJson).digest('hex'),
      licenseId: 'LicenseRef-Synthetic-Test',
      retrievedAt: '2026-09-02T00:00:00.000Z',
      sourceId: 'cn-health-laboratory-cn',
      sourceUrl: 'https://example.test/laboratory-cn',
      upstreamVersion: '2026-09-01',
    }],
  })}\n`)
  await runReferenceDatabaseCli(['migrate', '--database', databasePath])
  await runReferenceDatabaseCli(['import', '--database', databasePath, '--manifest', manifestPath])
  return databasePath
}

const THREE_OPEN_DATASET_INPUTS = [
  {
    name: 'MIMIC-IV Cardiovascular (NSTEMI)',
    payload: {
      origin: 'open-dataset' as const,
      sourceDatasetId: 'mimic-iv-demo-v2.2',
      sourceCaseId: 'mimic-subject-10002428',
      specialtyTags: ['心血管内科'],
      seed: 'mimic-cardio-001',
      rawJson: {
        ageYears: 64,
        sex: 'male',
        chiefComplaint: 'Exertional chest tightness for 2 days',
        historyOfPresentIllness: '64-year-old male with hypertension presenting with progressive exertional chest pain.',
        pastHistory: [{ date: '2019-04-10 08:30:00', summary: 'Essential hypertension', code: 'I10' }],
        diagnoses: [
          { code: 'I21.4', display: 'Non-ST-elevation myocardial infarction', isPrimary: true, visibleInHistory: false },
          { code: 'I10', display: 'Essential hypertension', isPrimary: false, visibleInHistory: true, status: 'history', onsetDate: '2019-04-10 08:30:00' },
        ],
        labs: [
          { code: '89579-7', display: 'High-sensitivity troponin I', value: 412, unit: 'ng/L', interpretation: 'H', refLow: 0, refHigh: 34, refText: '<34 ng/L', charttime: '2026-03-10 09:15:00' },
          { code: '2160-0', display: 'Serum creatinine', value: 86, unit: 'umol/L', interpretation: 'N', refLow: 57, refHigh: 97, refText: '57-97 umol/L', visibleInHistory: true, charttime: '2025-11-12 08:00:00' },
        ],
        medications: [{ code: 'drug-amlodipine', display: 'Amlodipine', dosage: '5mg qd' }],
      },
    },
  },
  {
    name: 'MIMIC-IV Endocrine/CKD (T2DM + CKD3)',
    payload: {
      origin: 'open-dataset' as const,
      sourceDatasetId: 'mimic-iv-demo-v2.2',
      sourceCaseId: 'mimic-subject-10014354',
      specialtyTags: ['内分泌科', '肾内科'],
      seed: 'mimic-endo-ckd-002',
      rawJson: {
        ageYears: 68,
        sex: 'female',
        chiefComplaint: 'Polydipsia and ankle edema for 3 weeks',
        historyOfPresentIllness: '68-year-old female with 10-year Type 2 diabetes mellitus and worsening eGFR.',
        pastHistory: [{ date: '2016-03-12', summary: 'Type 2 diabetes mellitus', code: 'E11.9' }],
        diagnoses: [
          { code: 'N18.3', display: 'Chronic kidney disease stage 3', isPrimary: true, visibleInHistory: false },
          { code: 'E11.9', display: 'Type 2 diabetes mellitus', isPrimary: false, visibleInHistory: true, status: 'history' },
        ],
        labs: [
          { code: '4548-4', display: 'HbA1c', value: 8.6, unit: '%', interpretation: 'H', refLow: 4.0, refHigh: 6.0, refText: '4.0-6.0 %' },
          { code: '2160-0', display: 'Serum creatinine', value: 148, unit: 'umol/L', interpretation: 'H', refLow: 41, refHigh: 81, refText: '41-81 umol/L' },
          { code: '98979-8', display: 'eGFR', value: 42, unit: 'mL/min/{1.73_m2}', interpretation: 'L', refLow: 90, refText: '>=90 mL/min/1.73m²' },
        ],
        medications: [{ code: 'drug-metformin', display: 'Metformin', dosage: '500mg bid' }],
      },
    },
  },
  {
    name: 'PMC-Patients Nephrology (IgA Nephropathy)',
    payload: {
      origin: 'open-dataset' as const,
      sourceDatasetId: 'pmc-patients-subset',
      sourceCaseId: 'pmc-patient-8824103',
      specialtyTags: ['肾内科'],
      seed: 'pmc-nephro-003',
      rawText: 'A 39-year-old female with a 2-year history of hypertension presented with persistent foamy urine and lower extremity edema for 1 month. Serum creatinine 132 umol/L, eGFR 48, 24-hour urine protein 3.8 g/24h, serum albumin 28 g/L. Renal biopsy confirmed IgA nephropathy. Current medication: losartan.',
    },
  },
] as const

describe('CN Identity Localizer (pure domain)', () => {
  it('generates deterministic CN synthetic identities with valid 990000 GB 11643-1999 checksums, non-dialable 100xxxxxxxx phone, and sex parity', () => {
    const maleA = localizeVirtualPatientIdentity({
      seed: 'seed-alpha-01',
      sex: 'male',
      ageYears: 58,
      birthDate: '1968-05-14',
      diagnoses: ['Type 2 diabetes mellitus', 'Non-ST-elevation myocardial infarction'],
      labs: ['HbA1c', 'Serum creatinine', 'High-sensitivity troponin I'],
    })
    const maleB = localizeVirtualPatientIdentity({
      seed: 'seed-alpha-01',
      sex: 'male',
      ageYears: 58,
      birthDate: '1968-05-14',
      diagnoses: ['Type 2 diabetes mellitus', 'Non-ST-elevation myocardial infarction'],
      labs: ['HbA1c', 'Serum creatinine', 'High-sensitivity troponin I'],
    })
    expect(maleA).toEqual(maleB)
    expect(maleA.localization.residentId.startsWith('99000019680514')).toBe(true)
    expect(hasValidResidentIdChecksum(maleA.localization.residentId)).toBe(true)
    expect(isValidSyntheticResidentId(maleA.localization.residentId, '1968-05-14', 'male')).toBe(true)
    expect(Number(maleA.localization.residentId[16]) % 2).toBe(1)
    expect(maleA.localization.phone).toMatch(/^100\d{8}$/)
    expect(maleA.localization.mrn).toMatch(/^CM-VP-[0-9A-F]{8}$/)
    expect(maleA.localization.localizedDisplayOverrides?.['Type 2 diabetes mellitus']).toBe('2型糖尿病')
    expect(maleA.localization.localizedDisplayOverrides?.HbA1c).toBe('糖化血红蛋白')
    expect(maleA.localization.localizedDisplayOverrides?.['Serum creatinine']).toBe('血肌酐')
    expect(localizeClinicalLabel('IgA nephropathy')).toBe('IgA肾病')

    const female = localizeVirtualPatientIdentity({
      seed: 'seed-beta-02',
      sex: 'female',
      ageYears: 42,
      birthDate: '1984-09-21',
    })
    expect(isValidSyntheticResidentId(female.localization.residentId, '1984-09-21', 'female')).toBe(true)
    expect(Number(female.localization.residentId[16]) % 2).toBe(0)
    expect(female.localization.displayName).not.toBe(maleA.localization.displayName)
  })
})

describe('Virtual Patient Engine & Studio HTTP API', () => {
  it('handles compliant exportCasePack, media propagation, exportPatientRecordSnapshot, deidentified-real Guard 3, immutability 409, and coverage filtering', async () => {
    const harness = await createStudioHarness()

    const previewRes = await harness.app.request('/api/sim/v1/virtual-patients/localize-preview', {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify({
        seed: 'preview-seed-1',
        sex: 'male',
        ageYears: 61,
        diagnoses: ['Chronic kidney disease stage 3'],
        labs: ['eGFR'],
      }),
    })
    expect(previewRes.status).toBe(200)
    const previewLoc = virtualPatientLocalizationSchema.parse(await previewRes.json())
    expect(hasValidResidentIdChecksum(previewLoc.residentId)).toBe(true)
    expect(previewLoc.phone).toMatch(/^100\d{8}$/)

    // 1. Draft-assist MIMIC-IV case (with non-ISO MIMIC dates) — title NEVER embeds hidden diagnosis!
    const draftRes = await harness.app.request('/api/sim/v1/virtual-patients/draft-assist', {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify(THREE_OPEN_DATASET_INPUTS[0].payload),
    })
    expect(draftRes.status).toBe(200)
    const draft = draftAssistResponseSchema.parse(await draftRes.json())
    expect(draft.title).toBe(`${draft.localization.displayName} · 心血管内科`)
    expect(draft.title).not.toContain('心肌梗死')
    expect(draft.backbone.pastHistory[0]?.date).toBe('2019-04-10T08:30:00Z')
    expect(draft.nature).toBe('mixed')

    // 2. Create with explicit ID + imaging & pathology bindings
    const createBody = {
      id: 'vp-cardio-media-1',
      title: draft.title,
      description: draft.description,
      backbone: draft.backbone,
      localization: draft.localization,
      interactiveTruth: {
        ...draft.interactiveTruth,
        imagingBindings: [{
          modality: 'CT',
          examCode: 'chest-ct-plain',
          assetId: 'img-chest-ct-demo-001',
          summary: '双肺纹理稍增粗，主动脉弓见点状钙化。',
        }],
        pathologyBindings: [{
          examCode: 'breast-slide-consultation',
          assetId: 'path-slide-demo-001',
          summary: '示范病理切片元数据绑定（零像素）。',
        }],
      },
    }
    const createRes = await harness.app.request('/api/sim/v1/virtual-patients', {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify(createBody),
    })
    expect(createRes.status).toBe(201)
    const created = virtualPatientCaseSchema.parse(await createRes.json())
    expect(created.coverage.score).toBe(100)

    // Duplicate ID returns 409 VIRTUAL_PATIENT_ALREADY_EXISTS
    const dupRes = await harness.app.request('/api/sim/v1/virtual-patients', {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify(createBody),
    })
    expect(dupRes.status).toBe(409)
    expect((await dupRes.json() as { error: { code: string } }).error.code).toBe('VIRTUAL_PATIENT_ALREADY_EXISTS')

    // 3. Materialize & verify media bindings propagated to imaging_case_binding & pathology_case_binding
    const matRes = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}/materialize`, {
      method: 'POST',
      headers: {
        ...authHeaders('administrator'),
        'idempotency-key': `materialize-${created.id}-key-1`,
      },
      body: JSON.stringify({}),
    })
    expect(matRes.status).toBe(200)
    const materialized = materializeVirtualPatientResponseSchema.parse(await matRes.json())
    expect(materialized.status).toBe('brief-ready')
    expect(materialized.virtualPatientVersion).toBe(2)

    const storedCase = harness.cases.get(WORKSPACE_ID, materialized.caseId)!
    const imgBindings = harness.imagingPreparations.bindings(WORKSPACE_ID, storedCase.caseId, storedCase.sourceHash)
    expect(imgBindings).toHaveLength(1)
    expect(imgBindings[0]?.examCode).toBe('chest-ct-plain')
    expect(imgBindings[0]?.assetId).toBe('img-chest-ct-demo-001')

    const pathBindings = harness.pathologyPreparations.bindings(WORKSPACE_ID, storedCase.caseId, storedCase.sourceHash)
    expect(pathBindings).toHaveLength(1)
    expect(pathBindings[0]?.examCode).toBe('breast-slide-consultation')
    expect(pathBindings[0]?.assetId).toBe('path-slide-demo-001')

    // Re-materializing unchanged brief-ready case does NOT spuriously bump virtualPatientVersion
    const rematRes = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}/materialize`, {
      method: 'POST',
      headers: {
        ...authHeaders('administrator'),
        'idempotency-key': `materialize-${created.id}-key-2`,
      },
      body: JSON.stringify({}),
    })
    expect(rematRes.status).toBe(200)
    const rematerialized = materializeVirtualPatientResponseSchema.parse(await rematRes.json())
    expect(rematerialized.caseId).toBe(materialized.caseId)
    expect(rematerialized.virtualPatientVersion).toBe(2)

    // 4. Export Case Pack -> golden-case.json validates goldenCaseArtifactSchema, mediaBindings/mediaRefs populated, blob:// URI, Guard 3 blocks public push, 409 immutability
    const expRes = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}/export-case-pack`, {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify({}),
    })
    expect(expRes.status).toBe(200)
    const exported = exportCasePackResponseSchema.parse(await expRes.json())
    expect(exported.storageUri).toBe(`blob://${exported.blobKey}`)

    const packManifestRaw = JSON.parse(new TextDecoder().decode(await harness.blobStore.get(exported.blobKey))) as unknown
    const packManifest = clinMeshPackManifestSchema.parse(packManifestRaw)
    expect(packManifest.assetManifest.storage.uri).toBe(`blob://${exported.blobKey}`)
    expect(packManifest.mediaRefs).toHaveLength(2)
    expect(packManifest.mediaRefs.map(ref => ref.mediaId)).toEqual(['img-chest-ct-demo-001', 'path-slide-demo-001'])

    const blobPrefix = exported.blobKey.replace(/\/manifest\.json$/, '')
    const goldenCaseRaw = JSON.parse(
      new TextDecoder().decode(await harness.blobStore.get(`${blobPrefix}/golden-case.json`)),
    ) as unknown
    const goldenCase = goldenCaseArtifactSchema.parse(goldenCaseRaw)
    expect(goldenCase.schemaVersion).toBe('clinmesh.golden-case.v1')
    expect(goldenCase.mediaBindings).toHaveLength(2)

    const casePackRaw = JSON.parse(
      new TextDecoder().decode(await harness.blobStore.get(`${blobPrefix}/case-pack.json`)),
    ) as unknown
    const casePack = casePackSchema.parse(casePackRaw)
    expect(casePack.mediaBindings).toHaveLength(2)

    const catalogAsset = harness.catalog.getAsset(exported.assetId, exported.version)!
    expect(catalogAsset.manifest.storage.uri).toBe(`blob://${exported.blobKey}`)
    expect(findPublicRemoteRedistributionViolations(catalogAsset.manifest).length).toBeGreaterThan(0)

    // Second export with same (packId, version) MUST return 409 VIRTUAL_PATIENT_PACK_EXISTS
    const dupExportRes = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}/export-case-pack`, {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify({ packId: exported.packId, version: exported.version }),
    })
    expect(dupExportRes.status).toBe(409)
    expect((await dupExportRes.json() as { error: { code: string } }).error.code).toBe('VIRTUAL_PATIENT_PACK_EXISTS')

    // 5. Export Patient Record Snapshot -> valid clinmesh.patient-record.v1 with ZERO Case Truth + 409 immutability
    const recordRes = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}/export-patient-record`, {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify({}),
    })
    expect(recordRes.status).toBe(200)
    const exportedRecord = exportVirtualPatientRecordResponseSchema.parse(await recordRes.json())
    expect(exportedRecord.schemaVersion).toBe(PATIENT_RECORD_SCHEMA_VERSION)
    expect(exportedRecord.packKind).toBe('patient-record-snapshot')
    expect(exportedRecord.nature).toBe('mixed')
    expect(exportedRecord.strippedCaseTruth).toBe(true)
    expect(exportedRecord.storageUri).toBe(`blob://${exportedRecord.blobKey}`)

    const recordPrefix = exportedRecord.blobKey.replace(/\/manifest\.json$/, '')
    const recordManifestJson = new TextDecoder().decode(await harness.blobStore.get(`${recordPrefix}/patient-record.json`))
    const recordManifest = patientRecordManifestSchema.parse(JSON.parse(recordManifestJson))
    expect(recordManifest.schemaVersion).toBe('clinmesh.patient-record.v1')
    expect(recordManifest.redactionReport?.strippedCaseTruth).toBe(true)
    const visibleFhirJson = new TextDecoder().decode(await harness.blobStore.get(`${recordPrefix}/fhir-visible.json`))
    expect(visibleFhirJson).not.toContain('I21.4')
    expect(visibleFhirJson).not.toContain('89579-7')

    const catalogRecord = harness.catalog.getAsset(exportedRecord.assetId, exportedRecord.version)!
    expect(catalogRecord.manifest.packKind).toBe('patient-record-snapshot')
    expect(catalogRecord.manifest.storage.uri).toBe(`blob://${exportedRecord.blobKey}`)

    const dupRecordRes = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}/export-patient-record`, {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify({ recordId: exportedRecord.recordId, version: exportedRecord.version }),
    })
    expect(dupRecordRes.status).toBe(409)
    expect((await dupRecordRes.json() as { error: { code: string } }).error.code).toBe('VIRTUAL_PATIENT_PACK_EXISTS')

    // 6. deidentified-real origin: requires attestation, NEVER laundered, Guard 3 blocks public push!
    const missingAttestRes = await harness.app.request('/api/sim/v1/virtual-patients/draft-assist', {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify({
        ...THREE_OPEN_DATASET_INPUTS[0].payload,
        origin: 'deidentified-real',
      }),
    })
    expect(missingAttestRes.status).toBe(400)
    expect((await missingAttestRes.json() as { error: { code: string } }).error.code).toBe('DEIDENTIFICATION_ATTESTATION_REQUIRED')

    const deidDraftRes = await harness.app.request('/api/sim/v1/virtual-patients/draft-assist', {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify({
        ...THREE_OPEN_DATASET_INPUTS[1].payload,
        origin: 'deidentified-real',
        deidentificationAttestationRef: 'irb-ethics-attestation-2026-01',
      }),
    })
    expect(deidDraftRes.status).toBe(200)
    const deidDraft = draftAssistResponseSchema.parse(await deidDraftRes.json())
    const deidCreateRes = await harness.app.request('/api/sim/v1/virtual-patients', {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify({
        title: deidDraft.title,
        backbone: deidDraft.backbone,
        localization: deidDraft.localization,
        interactiveTruth: deidDraft.interactiveTruth,
      }),
    })
    expect(deidCreateRes.status).toBe(201)
    const deidCase = virtualPatientCaseSchema.parse(await deidCreateRes.json())

    const deidExportRes = await harness.app.request(`/api/sim/v1/virtual-patients/${deidCase.id}/export-case-pack`, {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify({}),
    })
    expect(deidExportRes.status).toBe(200)
    const deidExport = exportCasePackResponseSchema.parse(await deidExportRes.json())
    expect(deidExport.classification).toBe('controlled-deidentified')

    const deidCatalogAsset = harness.catalog.getAsset(deidExport.assetId, deidExport.version)!
    expect(deidCatalogAsset.manifest.origin).toBe('deidentified-real')
    expect(deidCatalogAsset.manifest.classification).toBe('controlled-deidentified')
    expect(deidCatalogAsset.manifest.deidentification?.attestedBy).toBe('irb-ethics-attestation-2026-01')
    expect(deidCatalogAsset.manifest.deidentification?.noDirectIdentifiers).toBe(true)
    expect(deidCatalogAsset.manifest.license.id).toBe('RESTRICTED-DEIDENTIFIED')
    expect(deidCatalogAsset.manifest.license.redistribution).toBe(false)
    expect(deidCatalogAsset.manifest.usagePolicy?.redistribution).toBe('deny')

    const deidViolations = findPublicRemoteRedistributionViolations(deidCatalogAsset.manifest)
    expect(deidViolations.some(reason => reason.includes('deidentified-real'))).toBe(true)
    expect(deidViolations.some(reason => reason.includes('controlled-deidentified'))).toBe(true)

    const deidBlobPrefix = deidExport.blobKey.replace(/\/manifest\.json$/, '')
    const deidGolden = goldenCaseArtifactSchema.parse(
      JSON.parse(new TextDecoder().decode(await harness.blobStore.get(`${deidBlobPrefix}/golden-case.json`))),
    )
    expect(deidGolden.origin).toBe('deidentified-real')
    expect(deidGolden.classification).toBe('controlled-deidentified')
    expect(deidGolden.deidentification?.attestedBy).toBe('irb-ethics-attestation-2026-01')

    // 7. Coverage filter verification (minCoverage / maxCoverage)
    const fullCovRes = await harness.app.request('/api/sim/v1/virtual-patients?minCoverage=98', {
      headers: authHeaders('administrator', false),
    })
    expect(fullCovRes.status).toBe(200)
    const fullCov = virtualPatientListResponseSchema.parse(await fullCovRes.json())
    expect(fullCov.items.map(item => item.id)).toEqual([created.id])

    const partialCovRes = await harness.app.request('/api/sim/v1/virtual-patients?minCoverage=80&maxCoverage=97', {
      headers: authHeaders('administrator', false),
    })
    expect(partialCovRes.status).toBe(200)
    const partialCov = virtualPatientListResponseSchema.parse(await partialCovRes.json())
    expect(partialCov.items.map(item => item.id)).toEqual([deidCase.id])
  })

  it('enforces all negative safety invariants: strict non-admin redaction, persona leak block, RBAC 403, CSRF, and observed-research rejection', async () => {
    const harness = await createStudioHarness()

    const draftRes = await harness.app.request('/api/sim/v1/virtual-patients/draft-assist', {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify(THREE_OPEN_DATASET_INPUTS[0].payload),
    })
    const draft = draftAssistResponseSchema.parse(await draftRes.json())

    const createRes = await harness.app.request('/api/sim/v1/virtual-patients', {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify({
        title: draft.title,
        backbone: draft.backbone,
        localization: draft.localization,
        interactiveTruth: draft.interactiveTruth,
      }),
    })
    const created = virtualPatientCaseSchema.parse(await createRes.json())

    // Introduce a persona leak so we can also prove non-admin does NOT receive matchedTerms!
    const leakingUpdateRes = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}`, {
      method: 'PUT',
      headers: authHeaders('administrator'),
      body: JSON.stringify({
        expectedVersion: created.version,
        interactiveTruth: {
          ...created.interactiveTruth,
          persona: {
            ...created.interactiveTruth.persona,
            openingStatement: '大夫您好，我觉得我得了急性非ST段抬高型心肌梗死，请直接给我治。',
          },
        },
      }),
    })
    expect(leakingUpdateRes.status).toBe(200)
    const leakingCase = virtualPatientCaseSchema.parse(await leakingUpdateRes.json())
    expect(leakingCase.personaLeakCheck.leaks).toBe(true)
    expect(leakingCase.personaLeakCheck.matchedTerms.length).toBeGreaterThan(0)

    // 1. Non-admin clinical role NEVER receives caseTruth, hidden diagnoses, non-historical labs, OR personaLeakCheck.matchedTerms!
    const doctorGetRes = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}`, {
      headers: authHeaders('outpatient-doctor', false),
    })
    expect(doctorGetRes.status).toBe(200)
    const doctorBody: unknown = await doctorGetRes.json()
    const doctorView = virtualPatientCasePublicViewSchema.parse(doctorBody)
    expect('caseTruth' in doctorView.interactiveTruth).toBe(false)
    expect(doctorView.backbone.diagnoses.every(diag => diag.visibleInHistory === true)).toBe(true)
    expect(doctorView.backbone.diagnoses.some(diag => diag.code === 'I21.4')).toBe(false)
    expect(doctorView.backbone.labs.every(lab => lab.visibleInHistory === true)).toBe(true)
    expect(doctorView.backbone.labs.some(lab => lab.code === '89579-7')).toBe(false)
    expect(doctorView.backbone.labs.some(lab => lab.code === '2160-0')).toBe(true)
    expect(doctorView.personaLeakCheck.leaks).toBe(true)
    expect(doctorView.personaLeakCheck.matchedTerms).toEqual([])
    expect(doctorView.localization.localizedDisplayOverrides).toEqual({})
    expect(doctorView.interactiveTruth.imagingBindings).toEqual([])
    expect(doctorView.interactiveTruth.pathologyBindings).toEqual([])
    expect(doctorView.interactiveTruth.followUpMilestones).toEqual([])
    expect(doctorView.backbone.historyOfPresentIllness).toBe(doctorView.backbone.chiefComplaint)
    const serializedNonPersona = JSON.stringify({
      title: doctorView.title,
      backbone: doctorView.backbone,
      localization: doctorView.localization,
      personaLeakCheck: doctorView.personaLeakCheck,
      imagingBindings: doctorView.interactiveTruth.imagingBindings,
      pathologyBindings: doctorView.interactiveTruth.pathologyBindings,
      followUpMilestones: doctorView.interactiveTruth.followUpMilestones,
    })
    expect(serializedNonPersona).not.toContain('Non-ST-elevation myocardial infarction')
    expect(serializedNonPersona).not.toContain('急性非ST段抬高型心肌梗死')
    expect(serializedNonPersona).not.toContain('高敏肌钙蛋白')
    expect(serializedNonPersona).not.toContain('I21.4')
    expect(serializedNonPersona).not.toContain('89579-7')

    // Non-admin cannot mutate, compile, or export patient record
    const doctorCompileRes = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}/compile`, {
      method: 'POST',
      headers: authHeaders('outpatient-doctor'),
      body: JSON.stringify({}),
    })
    expect(doctorCompileRes.status).toBe(403)

    const doctorExportRecRes = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}/export-patient-record`, {
      method: 'POST',
      headers: authHeaders('outpatient-doctor'),
      body: JSON.stringify({}),
    })
    expect(doctorExportRecRes.status).toBe(403)

    // 2. Cashier & Registrar get 403 on list & detail
    for (const blockedRole of ['cashier', 'registrar']) {
      const blockedList = await harness.app.request('/api/sim/v1/virtual-patients', {
        headers: authHeaders(blockedRole, false),
      })
      expect(blockedList.status).toBe(403)

      const blockedDetail = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}`, {
        headers: authHeaders(blockedRole, false),
      })
      expect(blockedDetail.status).toBe(403)
    }

    // 3. CSRF origin guard on mutations
    const noOriginRes = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}/compile`, {
      method: 'POST',
      headers: authHeaders('administrator', false),
      body: JSON.stringify({}),
    })
    expect(noOriginRes.status).toBe(403)

    // 4. Domain guard & policy check for observed-research cohort rejection
    expect(checkVirtualPatientExamSupport(created, 'unconfigured-genetic-panel-999').errorCode).toBe('INVESTIGATION_UNSUPPORTED')
    expect(() => assertNotUsableAsObservedResearchCohort(created)).toThrow(VirtualPatientError)

    const policyCheck = evaluateDataPolicy({
      enforcementMode: 'advisory',
      operation: 'observed-research',
      asset: {
        assetId: created.id,
        classification: created.classification,
        origin: created.backbone.origin,
        nature: created.nature,
      },
    })
    expect(policyCheck.allowed).toBe(false)
    expect(policyCheck.permanentGuardTriggered).toBe(true)
    expect(policyCheck.reasonCode).toBe('POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED')

    // 5. Persona diagnosis leak blocks compile & materialize (409 PERSONA_DIAGNOSIS_LEAK)
    const blockedCompile = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}/compile`, {
      method: 'POST',
      headers: authHeaders('administrator'),
      body: JSON.stringify({}),
    })
    expect(blockedCompile.status).toBe(409)
    expect((await blockedCompile.json() as { error: { code: string } }).error.code).toBe('PERSONA_DIAGNOSIS_LEAK')

    // 6. Optimistic version conflict returns 409 VIRTUAL_PATIENT_VERSION_CONFLICT
    const staleUpdate = await harness.app.request(`/api/sim/v1/virtual-patients/${created.id}`, {
      method: 'PUT',
      headers: authHeaders('administrator'),
      body: JSON.stringify({
        expectedVersion: 1,
        title: 'Stale title',
      }),
    })
    expect(staleUpdate.status).toBe(409)
    expect((await staleUpdate.json() as { error: { code: string } }).error.code).toBe('VIRTUAL_PATIENT_VERSION_CONFLICT')
  })

  it('runs 3 localized external open-dataset Virtual Patients E2E through outpatient/inpatient visits, configured labs/ECG/TTE, fail-closed vs adult-reference-baseline, and Epoch reset re-materialize', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-vp-e2e-'))
    const password = `Synthetic-${randomUUID()}-Aa1!`
    const unexpectedModelCalls: string[] = []
    const referenceDatabasePath = await createVirtualPatientReferenceDb(dir)

    const runtime = await createClinMeshRuntime({
      activeReferenceReleaseId: 'vp-reference-v1',
      referenceDatabasePath,
      authBaseUrl: TRUSTED_ORIGIN,
      authSecret: randomUUID() + randomUUID(),
      chatCompletionsProvider: {
        async completeJson(input) {
          unexpectedModelCalls.push(input.schemaName)
          throw new Error(`Virtual Patient E2E must NEVER fabricate via LLM: ${input.schemaName}`)
        },
      },
      cursorSecret: randomUUID() + randomUUID(),
      databasePath: join(dir, 'hospital.sqlite'),
      demoPassword: password,
      investigationModel: 'unexpected-investigation-model',
      migrationMode: 'apply',
      patientPersonaModel: 'synthetic',
      trustedOrigins: [TRUSTED_ORIGIN],
    })
    activeCleanups.push(async () => {
      await runtime.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })

    const cookies = new Map<string, string>()
    async function login(role: string): Promise<string> {
      const cached = cookies.get(role)
      if (cached !== undefined) return cached
      const res = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: TRUSTED_ORIGIN },
        body: JSON.stringify({ email: `${role}@demo.clinmesh.local`, password }),
      })
      expect(res.status, await res.clone().text()).toBe(200)
      const cookie = res.headers.get('set-cookie')!.split(';', 1)[0]!
      cookies.set(role, cookie)
      return cookie
    }
    async function get(role: string, path: string) {
      return runtime.app.request(path, { headers: { cookie: await login(role) } })
    }
    async function mutate(role: string, path: string, body: unknown, method = 'POST', key = randomUUID()) {
      return runtime.app.request(path, {
        method,
        headers: {
          'content-type': 'application/json',
          cookie: await login(role),
          'idempotency-key': key,
          origin: TRUSTED_ORIGIN,
        },
        body: JSON.stringify(body),
      })
    }
    async function dispatchAll() {
      while (await runtime.dispatcher.dispatchOnce() !== undefined) { /* drain outbox */ }
    }
    async function payOutpatientCharge(input: { caseId: string; category: 'examination' | 'laboratory'; chargeItemId: string }) {
      const billRes = await get('cashier', `/api/his/v1/billing/cases/${input.caseId}`)
      expect(billRes.status).toBe(200)
      const charge = billingCaseSchema.parse(await billRes.json()).charges.find(item => item.chargeItemId === input.chargeItemId)!
      const expectedVersions = { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) }
      const preview = paymentPreviewResponseSchema.parse(
        await (await mutate('cashier', '/api/his/v1/payments/actions/preview', {
          expectedVersions,
          input: { ...input, simulatorRule: 'success' },
        })).json(),
      ).data
      const confirm = paymentResponseSchema.parse(
        await (await mutate('cashier', `/api/his/v1/payments/${preview.previewId}/actions/confirm`, {
          expectedVersions,
          input: { commitToken: preview.commitToken },
        })).json(),
      ).data
      expect(confirm.outcome).toBe('success')
    }
    async function startOutpatientVisit(caseId: string, caseRevision: number, activeBriefRevision: number, chiefComplaint: string) {
      const regCatalog = registrationCatalogSchema.parse(await (await get('registrar', '/api/his/v1/catalogs/registration')).json())
      const startRes = await mutate('registrar', `/api/his/v1/synthetic-cases/${caseId}/actions/start-outpatient-visit`, {
        activeBriefRevision,
        departmentId: regCatalog.departments[0]!.id,
        expectedCaseRevision: caseRevision,
        locationId: regCatalog.locations[0]!.id,
        visitDate: regCatalog.virtualDate,
        visitTypeId: regCatalog.visitTypes[0]!.id,
      })
      expect(startRes.status, await startRes.clone().text()).toBe(200)
      const started = startSyntheticCaseResultSchema.parse((await startRes.json()).data)
      const triageRes = await mutate('triage', `/api/his/v1/encounters/${started.encounterId}/actions/record-triage`, {
        expectedVersions: { [`Encounter/${started.encounterId}`]: '1', [`Task/${started.queueTaskId}`]: '1' },
        input: {
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 82, systolicMmHg: 138 },
          chiefComplaint,
          oxygenSaturationPct: 98,
          pulseBpm: 84,
          respirationBpm: 18,
          temperatureC: 36.6,
        },
      })
      expect(triageRes.status, await triageRes.clone().text()).toBe(200)
      const triaged = triageResponseSchema.parse(await triageRes.json()).data
      const visitRes = await mutate('doctor', `/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`, {
        expectedVersions: { [`Encounter/${started.encounterId}`]: '2', [`Task/${triaged.doctorTaskId}`]: '1' },
        input: {},
      })
      expect(visitRes.status, await visitRes.clone().text()).toBe(200)
      startVisitResponseSchema.parse(await visitRes.json())
      await satisfyOutpatientOrderPrerequisites(
        runtime,
        await login('doctor'),
        started.outpatientCaseId,
        { origin: TRUSTED_ORIGIN },
      )
      return { caseId: started.outpatientCaseId, encounterId: started.encounterId, patientId: started.patientId }
    }
    async function orderOutpatientExam(caseId: string, encounterId: string, serviceId: 'examination-ecg-12-lead' | 'examination-tte') {
      const detail = doctorCaseDetailSchema.parse(await (await get('doctor', `/api/his/v1/doctor/cases/${caseId}`)).json())
      const draftRes = await mutate('doctor', `/api/his/v1/encounters/${encounterId}/examination-request/draft`, {
        expectedVersions: { [`Encounter/${encounterId}`]: detail.encounter.versionId },
        input: {
          expectedDraftVersion: detail.examinationRequests?.draftVersion ?? 0,
          indication: '虚拟患者临床评估',
          serviceId,
        },
      }, 'PUT')
      expect(draftRes.status, await draftRes.clone().text()).toBe(200)
      const draftVersion = (await draftRes.json() as { data: { draftVersion: number } }).data.draftVersion
      const issueRes = await mutate('doctor', `/api/his/v1/encounters/${encounterId}/examination-request/actions/issue`, {
        expectedVersions: { [`Encounter/${encounterId}`]: detail.encounter.versionId },
        input: { expectedDraftVersion: draftVersion },
      })
      expect(issueRes.status, await issueRes.clone().text()).toBe(200)
      const issued = examinationRequestSchema.parse((await issueRes.json() as { data: { request: unknown } }).data.request)
      await payOutpatientCharge({
        caseId,
        category: 'examination',
        chargeItemId: issued.billing!.chargeItemId,
      })
      await dispatchAll()
      const updated = doctorCaseDetailSchema.parse(await (await get('doctor', `/api/his/v1/doctor/cases/${caseId}`)).json())
      return updated.examinationRequests!.requests.find(req => req.id === issued.id)!
    }
    async function orderOutpatientLab(caseId: string, encounterId: string, panelCode: string) {
      const search = caseLaboratoryCatalogSearchSchema.parse(
        await (await get('doctor', `/api/his/v1/doctor/cases/${caseId}/reference-catalogs/laboratory?query=${encodeURIComponent(panelCode)}&page=1&pageSize=20`)).json(),
      )
      const item = search.items.find(candidate => candidate.referenceConcept?.code === panelCode)!
      expect(item, `Missing lab panel ${panelCode}`).toBeDefined()
      const detail = doctorCaseDetailSchema.parse(await (await get('doctor', `/api/his/v1/doctor/cases/${caseId}`)).json())
      const draftRes = await mutate('doctor', `/api/his/v1/encounters/${encounterId}/laboratory-request/draft`, {
        expectedVersions: { [`Encounter/${encounterId}`]: detail.encounter.versionId },
        input: {
          catalogItemId: item.id,
          expectedDraftVersion: detail.laboratoryRequests?.draftVersion ?? 0,
          indicationCode: item.allowedIndicationCodes[0] ?? 'clinical-assessment',
        },
      }, 'PUT')
      expect(draftRes.status, await draftRes.clone().text()).toBe(200)
      const draft = laboratoryRequestDraftResponseSchema.parse(await draftRes.json()).data
      const issueRes = await mutate('doctor', `/api/his/v1/encounters/${encounterId}/laboratory-request/actions/issue`, {
        expectedVersions: { [`Encounter/${encounterId}`]: detail.encounter.versionId },
        input: { expectedDraftVersion: draft.draftVersion },
      })
      expect(issueRes.status, await issueRes.clone().text()).toBe(200)
      const issued = issueLaboratoryRequestResponseSchema.parse(await issueRes.json()).data.request
      await payOutpatientCharge({
        caseId,
        category: 'laboratory',
        chargeItemId: issued.billing!.chargeItemId,
      })
      await dispatchAll()
      const updated = doctorCaseDetailSchema.parse(await (await get('doctor', `/api/his/v1/doctor/cases/${caseId}`)).json())
      return updated.laboratoryRequests!.requests.find(req => req.id === issued.id)!
    }

    // 1. Draft-assist -> Create -> Compile -> Materialize all 3 localized external open-dataset Virtual Patients
    const materializedCases: Array<{
      readonly vp: ReturnType<typeof virtualPatientCaseSchema.parse>
      readonly mat: ReturnType<typeof materializeVirtualPatientResponseSchema.parse>
    }> = []

    for (let idx = 0; idx < THREE_OPEN_DATASET_INPUTS.length; idx += 1) {
      const spec = THREE_OPEN_DATASET_INPUTS[idx]!
      const draftRes = await mutate('admin', '/api/sim/v1/virtual-patients/draft-assist', spec.payload)
      expect(draftRes.status, await draftRes.clone().text()).toBe(200)
      const draft = draftAssistResponseSchema.parse(await draftRes.json())

      // For Case 3 (PMC-Patients Nephrology), enable adult-reference-baseline AND configure tte-echo!
      const interactiveTruth = idx === 2
        ? {
            ...draft.interactiveTruth,
            unconfiguredExamPolicy: 'adult-reference-baseline' as const,
            caseTruth: {
              stages: draft.interactiveTruth.caseTruth.stages.map((stage, sIdx) => (
                sIdx === 0
                  ? {
                      ...stage,
                      examFindings: [
                        ...stage.examFindings,
                        {
                          examCode: 'tte-echo',
                          modality: 'US',
                          summary: '经胸超声心动图',
                          conclusion: 'LVEF 58%，左室舒张功能轻度减低，未见明显室壁运动异常',
                          abnormal: true,
                        },
                      ],
                    }
                  : stage
              )),
            },
          }
        : draft.interactiveTruth

      const createRes = await mutate('admin', '/api/sim/v1/virtual-patients', {
        title: draft.title,
        description: draft.description,
        backbone: draft.backbone,
        localization: draft.localization,
        interactiveTruth,
      })
      expect(createRes.status, await createRes.clone().text()).toBe(201)
      const vp = virtualPatientCaseSchema.parse(await createRes.json())

      const compileRes = await mutate('admin', `/api/sim/v1/virtual-patients/${vp.id}/compile`, {})
      expect(compileRes.status, await compileRes.clone().text()).toBe(200)
      compileVirtualPatientResponseSchema.parse(await compileRes.json())

      const matRes = await mutate('admin', `/api/sim/v1/virtual-patients/${vp.id}/materialize`, {})
      expect(matRes.status, await matRes.clone().text()).toBe(200)
      const mat = materializeVirtualPatientResponseSchema.parse(await matRes.json())
      expect(mat.status).toBe('brief-ready')
      materializedCases.push({ vp, mat })
    }

    // 2. Verify all 3 materialized Virtual Patients appear in registrar's listReadyForRegistration
    const readyListRes = await get('registrar', '/api/his/v1/registration/synthetic-cases?page=1&pageSize=20')
    expect(readyListRes.status, await readyListRes.clone().text()).toBe(200)
    const readyList = syntheticCaseRegistrationListSchema.parse(await readyListRes.json())
    for (const item of materializedCases) {
      expect(readyList.items.some(candidate => candidate.caseId === item.mat.caseId)).toBe(true)
    }

    // 3. Case 1 (MIMIC-IV Cardio NSTEMI, fail-closed): Outpatient Visit -> configured ecg-12-lead succeeds; unconfigured tte fails with INVESTIGATION_UNSUPPORTED!
    const cardio = materializedCases[0]!
    const opCardio = await startOutpatientVisit(
      cardio.mat.caseId,
      cardio.mat.caseRevision,
      cardio.mat.activeBriefRevision,
      '活动后胸闷痛2天',
    )
    const ecgReport = await orderOutpatientExam(opCardio.caseId, opCardio.encounterId, 'examination-ecg-12-lead')
    expect(ecgReport.status, JSON.stringify(ecgReport.generationError)).toBe('reported')
    expect(ecgReport.report?.impression).toContain('ST段')
    expect(ecgReport.report?.results.some(item => item.source === 'case-truth-exact')).toBe(true)

    const unconfiguredTte = await orderOutpatientExam(opCardio.caseId, opCardio.encounterId, 'examination-tte')
    expect(unconfiguredTte.status).toBe('generation-failed')
    expect(unconfiguredTte.generationError?.code).toBe('INVESTIGATION_UNSUPPORTED')

    // 4. Case 2 (MIMIC-IV T2DM + CKD3, fail-closed): Outpatient Visit -> configured HbA1c succeeds (8.6%); unconfigured D-dimer fails with INVESTIGATION_UNSUPPORTED!
    const endo = materializedCases[1]!
    const opEndo = await startOutpatientVisit(
      endo.mat.caseId,
      endo.mat.caseRevision,
      endo.mat.activeBriefRevision,
      '口干乏力伴下肢水肿3周',
    )
    const hba1cReport = await orderOutpatientLab(opEndo.caseId, opEndo.encounterId, '1100301A')
    expect(hba1cReport.status, JSON.stringify(hba1cReport.generationError)).toBe('reported')
    expect(hba1cReport.report?.results[0]?.value).toBe(8.6)

    const unconfiguredCoag = await orderOutpatientLab(opEndo.caseId, opEndo.encounterId, '0501703A')
    expect(unconfiguredCoag.status).toBe('generation-failed')
    expect(unconfiguredCoag.generationError?.code).toBe('INVESTIGATION_UNSUPPORTED')

    // 5. Case 3 (PMC-Patients IgA Nephropathy, adult-reference-baseline + configured tte-echo): Inpatient Visit!
    const nephro = materializedCases[2]!
    const startInpRes = await mutate('registrar', `/api/his/v1/synthetic-cases/${nephro.mat.caseId}/actions/start-inpatient-visit`, {
      activeBriefRevision: nephro.mat.activeBriefRevision,
      expectedCaseRevision: nephro.mat.caseRevision,
      expectedEpoch: EPOCH_1,
      wardId: 'ward-general',
    })
    expect(startInpRes.status, await startInpRes.clone().text()).toBe(200)
    const startedInp = startSyntheticInpatientCaseResponseSchema.parse(await startInpRes.json()).data
    const inpList = inpatientListSchema.parse(await (await get('ward-nurse', '/api/his/v1/inpatient/admissions')).json())
    const admItem = inpList.items.find(item => item.id === startedInp.admissionId)!
    const recvRes = await mutate('ward-nurse', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}/receive`, {
      input: { bedId: 'bed-general-1', encounterVersion: admItem.versionId },
    })
    expect(recvRes.status, await recvRes.clone().text()).toBe(200)
    inpatientCommandResponseSchema.parse(await recvRes.json())

    // Order configured tte-echo -> resolves exact truth!
    const admForTte = inpatientDetailSchema.parse(await (await get('inpatient-doctor', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}`)).json()).admission
    const issueTteRes = await mutate('inpatient-doctor', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}/investigations/issue`, {
      input: {
        catalogVersion: 1,
        encounterVersion: admForTte.versionId,
        selection: { indication: '住院超声心动图评估', kind: 'examination', serviceId: 'examination-tte' },
      },
    })
    expect(issueTteRes.status, await issueTteRes.clone().text()).toBe(200)
    const tteReq = inpatientInvestigationsSchema.parse((await issueTteRes.json()).data).examinationRequests.find(
      item => item.status === 'issued' && item.service.id === 'examination-tte',
    )!
    const sendTteRes = await mutate('ward-nurse', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}/investigations/send`, {
      input: {
        expectedRequestVersion: tteReq.version,
        requestId: tteReq.id,
        serviceRequestVersion: tteReq.serviceRequestVersion,
        taskVersion: tteReq.taskVersion,
      },
    })
    expect(sendTteRes.status, await sendTteRes.clone().text()).toBe(200)
    await dispatchAll()
    const afterTte = inpatientInvestigationsSchema.parse(
      await (await get('inpatient-doctor', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}/investigations`)).json(),
    )
    const tteReported = afterTte.examinationRequests.find(item => item.id === tteReq.id)!
    expect(tteReported.status, JSON.stringify(tteReported.generationError)).toBe('reported')
    expect(tteReported.report?.impression).toContain('LVEF 58%')
    expect(tteReported.report?.results.some(item => item.source === 'case-truth-exact')).toBe(true)

    // Order UNCONFIGURED ecg-12-lead under adult-reference-baseline -> resolves deterministic adult baseline!
    const admForEcg = inpatientDetailSchema.parse(await (await get('inpatient-doctor', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}`)).json()).admission
    const issueEcgRes = await mutate('inpatient-doctor', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}/investigations/issue`, {
      input: {
        catalogVersion: 1,
        encounterVersion: admForEcg.versionId,
        selection: { indication: '住院基线心电图', kind: 'examination', serviceId: 'examination-ecg-12-lead' },
      },
    })
    expect(issueEcgRes.status, await issueEcgRes.clone().text()).toBe(200)
    const ecgReq = inpatientInvestigationsSchema.parse((await issueEcgRes.json()).data).examinationRequests.find(
      item => item.status === 'issued' && item.service.id === 'examination-ecg-12-lead',
    )!
    expect((await mutate('ward-nurse', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}/investigations/send`, {
      input: {
        expectedRequestVersion: ecgReq.version,
        requestId: ecgReq.id,
        serviceRequestVersion: ecgReq.serviceRequestVersion,
        taskVersion: ecgReq.taskVersion,
      },
    })).status).toBe(200)
    await dispatchAll()
    const afterEcg = inpatientInvestigationsSchema.parse(
      await (await get('inpatient-doctor', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}/investigations`)).json(),
    )
    const ecgBaseline = afterEcg.examinationRequests.find(item => item.id === ecgReq.id)!
    expect(ecgBaseline.status, JSON.stringify(ecgBaseline.generationError)).toBe('reported')
    expect(ecgBaseline.report?.impression).toContain('确定性合成成人基线')
    expect(ecgBaseline.report?.results.every(item => item.source === 'adult-reference-baseline')).toBe(true)

    // Order UNCONFIGURED D-dimer lab under adult-reference-baseline -> resolves deterministic adult baseline!
    const admForLab = inpatientDetailSchema.parse(await (await get('inpatient-doctor', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}`)).json()).admission
    const inpCatalog = inpatientInvestigationCatalogSchema.parse(
      await (await get('inpatient-doctor', '/api/his/v1/inpatient/investigation-catalog')).json(),
    )
    const coagService = inpCatalog.items.find(item => item.kind === 'laboratory' && item.available && item.display.includes('凝血'))!
    expect(coagService).toBeDefined()
    const issueCoagRes = await mutate('inpatient-doctor', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}/investigations/issue`, {
      input: {
        catalogVersion: coagService.version,
        encounterVersion: admForLab.versionId,
        selection: {
          catalogItemId: coagService.id,
          indicationCode: coagService.indicationCodes[0] ?? 'clinical-assessment',
          kind: 'laboratory',
        },
      },
    })
    expect(issueCoagRes.status, await issueCoagRes.clone().text()).toBe(200)
    const coagReq = inpatientInvestigationsSchema.parse((await issueCoagRes.json()).data).laboratoryRequests.find(
      item => item.status === 'issued' && item.catalogItemId === coagService.id,
    )!
    expect((await mutate('ward-nurse', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}/investigations/send`, {
      input: {
        expectedRequestVersion: coagReq.version,
        requestId: coagReq.id,
        serviceRequestVersion: coagReq.serviceRequestVersion,
        taskVersion: coagReq.taskVersion,
      },
    })).status).toBe(200)
    await dispatchAll()
    const afterCoag = inpatientInvestigationsSchema.parse(
      await (await get('inpatient-doctor', `/api/his/v1/inpatient/admissions/${startedInp.admissionId}/investigations`)).json(),
    )
    const coagBaseline = afterCoag.laboratoryRequests.find(item => item.id === coagReq.id)!
    expect(coagBaseline.status, JSON.stringify(coagBaseline.generationError)).toBe('reported')
    expect(coagBaseline.report?.results.length).toBeGreaterThan(0)
    expect(coagBaseline.report?.results.every(item => item.interpretation === 'normal')).toBe(true)
    const coagSnapshot = runtime.database.driver
      .prepare('SELECT source_detail, model_id FROM investigation_result_snapshot WHERE catalog_item_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(coagService.id)
    expect(coagSnapshot).toEqual({ model_id: null, source_detail: 'adult-reference-baseline' })

    // 6. Reset Epoch -> Re-materialize Case 1 (whose previous case was `started` in epoch-1) -> Start a fresh visit cleanly in epoch-2!
    const currentScenarioRes = await get('admin', '/api/sim/v1/scenario-runs/current')
    expect(currentScenarioRes.status, await currentScenarioRes.clone().text()).toBe(200)
    const scenarioBeforeReset = scenarioStateSchema.parse(await currentScenarioRes.json())
    const resetRes = await mutate(
      'admin',
      `/api/sim/v1/scenario-runs/${scenarioBeforeReset.scenarioRunId}/actions/reset`,
      { clearPatientLibrary: false },
    )
    expect(resetRes.status, await resetRes.clone().text()).toBe(200)

    const rematEpoch2Res = await mutate('admin', `/api/sim/v1/virtual-patients/${cardio.vp.id}/materialize`, {})
    expect(rematEpoch2Res.status, await rematEpoch2Res.clone().text()).toBe(200)
    const rematEpoch2 = materializeVirtualPatientResponseSchema.parse(await rematEpoch2Res.json())
    expect(rematEpoch2.materializedEpoch).not.toBe(scenarioBeforeReset.epoch)
    expect(rematEpoch2.status).toBe('brief-ready')
    expect(rematEpoch2.caseId).not.toBe(cardio.mat.caseId)

    const readyEpoch2 = syntheticCaseRegistrationListSchema.parse(
      await (await get('registrar', '/api/his/v1/registration/synthetic-cases?page=1&pageSize=20')).json(),
    )
    expect(readyEpoch2.items.some(item => item.caseId === rematEpoch2.caseId)).toBe(true)

    const opCardioEpoch2 = await startOutpatientVisit(
      rematEpoch2.caseId,
      rematEpoch2.caseRevision,
      rematEpoch2.activeBriefRevision,
      '新世代胸闷复发',
    )
    expect(opCardioEpoch2.encounterId.length).toBeGreaterThan(0)

    // ZERO LLM fabrication calls across the entire E2E journey!
    expect(unexpectedModelCalls).toEqual([])
  }, 60_000)
})
