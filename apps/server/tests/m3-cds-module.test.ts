import { randomUUID } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clinicalQualityCheckSchema } from '@clinmesh/contracts/clinical-quality'
import {
  clinicalScoreBundleSchema,
  outpatientRiskAssessmentResponseSchema,
} from '@clinmesh/contracts/clinical-scores'
import { guidelineTopicBundleSchema } from '@clinmesh/contracts/guideline-topics'
import {
  createPatientResponseSchema,
  doctorQueueSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import {
  inpatientFullClinicalResponseSchema,
  inpatientFullClinicalSchema,
} from '@clinmesh/contracts/inpatient-clinical'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CommandExecutor,
  FhirRepository,
  ModuleGraphError,
  ModuleHost,
  WorkspaceRepository,
  applyMigrations,
  openClinMeshDatabase,
} from '../src/kernel/index.ts'
import {
  CDS_GUIDELINE_TOPIC_PORT,
  CDS_PORT,
  CdsDomainError,
  CdsRepository,
  CdsService,
  ClinicalQualityError,
  ClinicalQualityService,
  ClinicalScoreService,
  createCdsModule,
  type CdsClinicalDataPort,
  type CdsMedicationCatalogPort,
  type CdsOutpatientDataPort,
} from '../src/modules/cds/index.ts'
import {
  DISEASE_PACK_EXAM_SCORER_PORT,
  DiseasePackRegistry,
  createClinicalEvidenceModule,
  createDiseasePackDeclarationReadPort,
  createUnconnectedExternalEvidenceSourceProvider,
  type ClinicalEvidencePort,
} from '../src/modules/clinical-evidence/index.ts'
import {
  HospitalPackService,
  SqliteReferenceProvider,
  createHospitalCatalogModule,
} from '../src/modules/hospital-catalog/index.ts'
import {
  IdentityService,
  createIdentityModule,
} from '../src/modules/identity/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import {
  adoptVisitPack,
  createPciPaymentDrgFixture,
  parsePciResponse,
  preparePciPaymentDrgFixture,
  type PciPaymentDrgFixture,
} from './fixtures/pci-payment-drg.ts'

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

describe('M3.1 L2 Clinical Decision Support (modules/cds) vertical module', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const fixtures: PciPaymentDrgFixture[] = []
  const temporaryDirectories: string[] = []
  const closeCallbacks: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (closeCallbacks.length > 0) {
      await closeCallbacks.pop()!()
    }
    while (fixtures.length > 0) {
      await fixtures.pop()!.close()
    }
    while (runtimes.length > 0) {
      await runtimes.pop()!.close()
    }
    while (temporaryDirectories.length > 0) {
      await rm(temporaryDirectories.pop()!, { recursive: true, force: true })
    }
  })

  it('maintains strict zero-reverse-import isolation and pure domain inside apps/server/src/modules/cds/', () => {
    const cdsDir = resolve(SERVER_SRC_DIR, 'modules/cds')
    const files = globSync('**/*.ts', { cwd: cdsDir }).map(rel => rel.replaceAll('\\', '/')).toSorted()
    expect(files).toEqual(expect.arrayContaining([
      'application/cds-service.ts',
      'application/clinical-prompt-card-service.ts',
      'application/clinical-quality-service.ts',
      'application/clinical-score-service.ts',
      'application/exam-scorer-factory.ts',
      'application/guideline-topic-service.ts',
      'application/inpatient-guideline-advice.ts',
      'domain/clinical-score-helpers.ts',
      'domain/guideline-corpus-policy.ts',
      'domain/guideline-topic-rules.ts',
      'http/routes.ts',
      'index.ts',
      'infra/cds-repository.ts',
      'infra/clinical-prompt-card-repository.ts',
      'module.ts',
      'ports.ts',
    ]))

    const forbiddenSpecifiers = [
      /inpatient-service\.ts/,
      /outpatient-workflow-context\.ts/,
      /inpatient-orders\.ts/,
      /inpatient-medication-config\.ts/,
      /scenario-data\/standard-medications\.ts/,
      /\.\.\/\.\.\/(?:outpatient|inpatient|pharmacy|diagnostics|case-simulation)(?:\/|$)/,
      /\.\.\/(?:outpatient|inpatient|pharmacy|diagnostics|case-simulation)(?:\/|$)/,
      /\/application\/(?!cds-service|clinical-prompt-card-service|clinical-quality-service|clinical-score-service|exam-scorer-factory|guideline-topic-service|inpatient-guideline-advice)/,
    ]

    for (const rel of files) {
      const source = readFileSync(resolve(cdsDir, rel), 'utf8')
      for (const pattern of forbiddenSpecifiers) {
        expect(source, `Forbidden reverse/legacy import in modules/cds/${rel}`).not.toMatch(pattern)
      }
      if (rel.startsWith('domain/')) {
        expect(source, `Domain file ${rel} must not import Hono, SQLite, fs, or process`).not.toMatch(
          /from\s+['"](?:hono|react|better-sqlite3|drizzle-orm|node:fs|node:process)/,
        )
        expect(source, `Domain file ${rel} must not access process.env`).not.toMatch(/\bprocess\.env\b/)
      }
    }
  })

  it('boots cleanly inside ModuleHost with L1 dependencies, enforces missing dependency checks, and works standalone for quality overrides', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m3-cds-standalone-'))
    temporaryDirectories.push(directory)
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'standalone.sqlite'),
    })
    closeCallbacks.push(() => database.close())
    applyMigrations(database)
    new WorkspaceRepository(database).install({
      epoch: 'epoch-1',
      scenarioId: 'candidate-fever-outpatient-v3',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
      workspaceName: 'CDS 独立单测空间',
    })

    const fhir = new FhirRepository(database, {
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    })
    const commands = new CommandExecutor(database, fhir)
    const identity = new IdentityService(database, {
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      commands,
      trustedOrigins: ['http://localhost'],
    })
    const hospitalPackService = new HospitalPackService({
      referenceProvider: new SqliteReferenceProvider(),
    })

    const repository = new CdsRepository(database)
    const emptyClinicalData: CdsClinicalDataPort = {
      listLaboratoryReportRevisions: () => [],
      readExaminationReportIssuedAt: () => undefined,
      listCaseEcgExaminationReports: () => [],
      listCaseExaminationReports: () => [],
      listCaseActiveLaboratoryReports: () => [],
      readOutpatientTriageChiefComplaint: () => undefined,
      readOutpatientPrescriptionDraftItems: () => [],
      readLocalPrescriptionMetaByMedicationRequestId: () => new Map(),
      listWithdrawnPrescriptionMedicationRequestIds: () => new Set(),
      listCompletedInpatientMedicationExecutions: () => [],
      listActiveExecutedInpatientMedicationOrders: () => [],
      listPatientInpatientMedicationOrdersWithExecutions: () => [],
      listActiveLongTermInpatientMedicationsAtDischarge: () => [],
    }
    const stubOutpatientData: CdsOutpatientDataPort = {
      assertRole: () => undefined,
      assertCaseResponsibility: () => undefined,
      assertExpectedVersions: () => undefined,
      requireDoctorCase: () => undefined,
      caseByEncounter: () => ({ caseId: 'case-1', encounterId: 'enc-1', patientId: 'pat-1', status: 'in-progress' }),
      readCaseSnapshotFacts: () => undefined,
      patientAllergyCodes: () => new Set(),
      confirmedDiagnosisCodes: () => [],
      virtualTime: () => '2026-12-01T09:00:00+08:00',
    }
    const stubMedicationCatalog: CdsMedicationCatalogPort = {
      readMedication: () => undefined,
      standardMedicationSafety: () => undefined,
    }

    const scores = new ClinicalScoreService({
      clinicalData: emptyClinicalData,
      commands,
      fhir,
      medicationCatalog: stubMedicationCatalog,
      outpatientData: stubOutpatientData,
      repository,
    })
    const quality = new ClinicalQualityService({
      clinicalData: emptyClinicalData,
      commands,
      fhir,
      medicationCatalog: stubMedicationCatalog,
      outpatientData: stubOutpatientData,
      repository,
      scores,
    })
    const registry = new DiseasePackRegistry()
    const clinicalEvidenceStub = {
      externalEvidenceSource: createUnconnectedExternalEvidenceSourceProvider(),
      diseasePacks: { registry },
      packDeclarations: createDiseasePackDeclarationReadPort({ registry }),
      attachOutpatientSubjectResolver: () => undefined,
      attachInpatientSubjectResolver: () => undefined,
      attachExternalVisibleHistoryReader: () => undefined,
      attachExamScorer: () => undefined,
    } as unknown as ClinicalEvidencePort

    const cds = new CdsService({
      clinicalData: emptyClinicalData,
      clinicalQuality: quality,
      clinicalScores: scores,
      diseasePacks: clinicalEvidenceStub.diseasePacks,
      fhir,
    })

    // Missing L1 dependency hospital-catalog or L2 clinical-evidence must be rejected by ModuleHost
    await expect(ModuleHost.boot({
      modules: [createIdentityModule({ identity }), createCdsModule({ cds })],
      enabledModules: ['identity', 'cds'],
    })).rejects.toThrow(ModuleGraphError)

    await expect(ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({ hospitalPackService }),
        createCdsModule({ cds }),
      ],
      enabledModules: ['identity', 'hospital-catalog', 'cds'],
    })).rejects.toThrow(ModuleGraphError)

    // Booting with identity + hospital-catalog + clinical-evidence + cds succeeds cleanly without outpatient/inpatient
    const host = await ModuleHost.boot({
      modules: [
        createIdentityModule({ identity }),
        createHospitalCatalogModule({ hospitalPackService }),
        createClinicalEvidenceModule({ clinicalEvidence: clinicalEvidenceStub }),
        createCdsModule({ cds }),
      ],
      enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence', 'cds'],
    })
    closeCallbacks.push(() => host.shutdown())

    expect(host.bootedModules).toEqual(['identity', 'hospital-catalog', 'clinical-evidence', 'cds'])
    expect(host.ports.resolve(CDS_PORT)).toBe(cds)
    expect(host.ports.resolve(CDS_GUIDELINE_TOPIC_PORT).listTopicDefinitions()).toHaveLength(6)
    expect(host.ports.has(DISEASE_PACK_EXAM_SCORER_PORT)).toBe(true)
    const health = await host.healthCheck()
    expect(health.ok).toBe(true)
    expect(health.checks.cds).toMatchObject({
      ok: true,
      details: { guidelineTopicCount: 6 },
    })

    const actor = {
      actorId: 'actor-doctor-1',
      epoch: 'epoch-1',
      organizationId: 'org-1',
      practitionerRoleId: 'pr-doctor-1',
      roleCode: 'outpatient-doctor',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    } as const

    // Inpatient endpoint without inpatientData throws 503 CdsDomainError cleanly
    expect(() => cds.readInpatientClinicalScores(actor, 'adm-1')).toThrow(CdsDomainError)
    try {
      cds.readInpatientClinicalScores(actor, 'adm-1')
    } catch (error) {
      expect(error).toBeInstanceOf(CdsDomainError)
      expect((error as CdsDomainError).status).toBe(503)
      expect((error as CdsDomainError).code).toBe('CDS_INPATIENT_UNAVAILABLE')
    }

    // ClinicalQualityService.enforce blocks red-lines, blocks un-overridden alerts, and persists overrides via CdsRepository
    expect(() => cds.enforceClinicalQuality(actor, {
      check: {
        alerts: [],
        evaluatedAt: '2026-12-01T09:00:00+08:00',
        gate: 'outpatient-prescription',
        redLines: [{
          catalogItemId: 'med-1',
          code: 'MEDICATION_ALLERGY_CONFLICT',
          evidence: [],
          message: '药物过敏冲突',
          tier: 'red-line',
        }],
        status: 'blocked',
      },
      operation: 'prescription.issue',
      patientId: 'pat-1',
      subjectReference: 'Encounter/enc-1',
    })).toThrow(ClinicalQualityError)

    const alertCheck = {
      alerts: [{
        catalogItemId: 'med-abx',
        code: 'ANTIBIOTIC_WITHOUT_BACTERIAL_INDICATION' as const,
        evidence: [],
        message: '无细菌感染指征使用抗菌药物',
        tier: 'alert' as const,
      }],
      evaluatedAt: '2026-12-01T09:00:00+08:00',
      gate: 'outpatient-prescription' as const,
      redLines: [],
      status: 'alert' as const,
    }
    expect(() => cds.enforceClinicalQuality(actor, {
      check: alertCheck,
      operation: 'prescription.issue',
      patientId: 'pat-1',
      subjectReference: 'Encounter/enc-1',
    })).toThrow(ClinicalQualityError)

    const enforced = cds.enforceClinicalQuality(actor, {
      check: alertCheck,
      operation: 'prescription.issue',
      override: {
        acknowledgedAlerts: ['ANTIBIOTIC_WITHOUT_BACTERIAL_INDICATION'],
        note: '院外培养已证实革兰阳性菌感染',
        reasonCode: 'external-result-verified',
      },
      patientId: 'pat-1',
      subjectReference: 'Encounter/enc-1',
    })
    expect(enforced.receipt).toBeDefined()
    expect(enforced.effects).toEqual([{
      kind: 'created',
      reference: `ClinicalQualityOverride/${enforced.receipt!.overrideId}`,
      versionId: '1',
    }])
    const persistedOverrides = repository.listQualityOverrides(actor, 'Encounter/enc-1', 'outpatient-prescription')
    expect(persistedOverrides).toHaveLength(1)
    expect(persistedOverrides[0]).toMatchObject({
      overrideId: enforced.receipt!.overrideId,
      reasonCode: 'external-result-verified',
      note: '院外培养已证实革兰阳性菌感染',
    })
  })

  it('serves all outpatient and inpatient CDS HTTP routes via ModuleHost with full CSRF, CAS, persistence, and assembly parity', async () => {
    const prepared = await preparePciPaymentDrgFixture()
    const fixture = await createPciPaymentDrgFixture(prepared)
    fixtures.push(fixture)

    // 1. ModuleHost booted cds & DataGovernance assembly profile marks cds as implemented
    expect(fixture.runtime.moduleHost.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'billing',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'drg-cn',
      'outpatient',
      'pharmacy',
      'inpatient',
      'previsit',
      'case-simulation',
      'clinical-proposal',
      'longitudinal-care',
      'agent-runtime',
      'fhir-interop',
      'imaging-viewer',
      'voice',
    ])
    expect(fixture.runtime.moduleHost.ports.resolve(CDS_PORT)).toBe(fixture.runtime.cds)

    const adminCookie = await fixture.login('admin')
    const wardNurseCookie = await fixture.login('ward-nurse')
    const inpatientDoctorCookie = await fixture.login('inpatient-doctor')
    const doctorCookie = await fixture.login('doctor')

    const assemblyResp = await fixture.runtime.app.request('/api/assembly/v1/profile', {
      headers: { cookie: adminCookie },
    })
    expect(assemblyResp.status).toBe(200)
    const assembly = await assemblyResp.json() as {
      bootedModuleHostModules: string[]
      availableModules: Array<{ id: string; implementedInModuleHost: boolean }>
    }
    expect(assembly.bootedModuleHostModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'billing',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'drg-cn',
      'outpatient',
      'pharmacy',
      'inpatient',
      'previsit',
      'case-simulation',
      'clinical-proposal',
      'longitudinal-care',
      'agent-runtime',
      'fhir-interop',
      'imaging-viewer',
      'voice',
    ])
    expect(assembly.availableModules.find(m => m.id === 'cds')?.implementedInModuleHost).toBe(true)

    // 2. Inpatient CDS routes: vital-signs (routed via CdsInpatientDataPort.insertVitalSigns), risk-assessment, clinical-scores, guideline-topics, clinical-quality
    const stay = await fixture.preparePciAdmission([], { adoptPackId: 'coronary-cad' })
    const clinicalBefore = await fixture.read('ward-nurse', `${stay.path}/clinical`, inpatientFullClinicalSchema)

    // Missing Origin on inpatient vital-signs POST -> 403 CSRF_REJECTED
    const untrustedVitals = await fixture.runtime.app.request(`${stay.path}/vital-signs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: wardNurseCookie,
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({ input: {} }),
    })
    expect(untrustedVitals.status).toBe(403)
    expect(await untrustedVitals.json()).toMatchObject({ error: { code: 'CSRF_REJECTED' } })

    // Record inpatient vital signs -> persisted via CdsInpatientDataPort.insertVitalSigns
    const vitalsResp = await parsePciResponse(
      inpatientFullClinicalResponseSchema,
      await fixture.request('ward-nurse', `${stay.path}/vital-signs`, {
        bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
        encounterVersion: clinicalBefore.encounterVersion,
        expectedRevision: 0,
        heightCm: 170,
        oxygenSaturationPct: 98,
        pulseBpm: 76,
        respirationBpm: 18,
        temperatureC: 36.7,
        weightKg: 70,
      }, randomUUID()),
    )
    expect(vitalsResp.data.latestVitalSigns).toMatchObject({
      pulseBpm: 76,
      revision: 1,
      weightKg: 70,
    })

    // Stale expectedRevision on inpatient vital-signs -> 409 INPATIENT_VITAL_SIGNS_CONFLICT
    const staleVitals = await fixture.request('ward-nurse', `${stay.path}/vital-signs`, {
      bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
      encounterVersion: vitalsResp.data.encounterVersion,
      expectedRevision: 0,
      oxygenSaturationPct: 98,
      pulseBpm: 76,
      respirationBpm: 18,
      temperatureC: 36.7,
    }, randomUUID())
    expect(staleVitals.status).toBe(409)
    expect(await staleVitals.json()).toMatchObject({ error: { code: 'INPATIENT_VITAL_SIGNS_CONFLICT' } })

    // Record inpatient risk assessment -> persisted via CdsRepository
    const riskResp = await parsePciResponse(
      inpatientFullClinicalResponseSchema,
      await fixture.runtime.app.request(`${stay.path}/risk-assessment`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: inpatientDoctorCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          input: {
            encounterVersion: vitalsResp.data.encounterVersion,
            expectedRevision: 0,
            fields: {
              anginaEpisodes24h: 2,
              aspirinUsedLast7Days: true,
              cardiacArrestOnAdmission: false,
              killipClass: 'I',
              smokingStatus: 'never',
              stSegmentDeviation: true,
            },
          },
        }),
      }),
    )
    expect(riskResp.data.riskAssessment?.revision).toBe(1)

    const cdsRepo = new CdsRepository(fixture.runtime.database)
    const storedInpatientRisk = cdsRepo.findLatestRiskAssessment(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      stay.admissionId,
    )
    expect(storedInpatientRisk?.revision).toBe(1)
    expect(storedInpatientRisk?.values.killipClass).toBe('I')

    const inpatientScores = await fixture.read('inpatient-doctor', `${stay.path}/clinical-scores`, clinicalScoreBundleSchema)
    expect(inpatientScores.vitalSigns?.pulseBpm).toBe(76)
    expect(inpatientScores.riskAssessment.revision).toBe(1)

    const inpatientTopics = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/guideline-topics?topicId=pci-stent`,
      guidelineTopicBundleSchema,
    )
    expect(inpatientTopics.items).toHaveLength(1)
    expect(inpatientTopics.items[0]!.topic.id).toBe('pci-stent')

    const inpatientQuality = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/clinical-quality?gate=inpatient-pci-plan`,
      clinicalQualityCheckSchema,
    )
    expect(inpatientQuality.gate).toBe('inpatient-pci-plan')

    const missingMedQuality = await fixture.request(
      'inpatient-doctor',
      `${stay.path}/clinical-quality?gate=inpatient-order&catalogItemId=non-existent-med`,
    )
    expect(missingMedQuality.status).toBe(404)
    expect(await missingMedQuality.json()).toMatchObject({
      error: { code: 'CLINICAL_QUALITY_INPUT_INVALID' },
    })

    // 3. Outpatient CDS routes: clinical-scores, guideline-topics, risk-assessment, clinical-quality
    const regCatalog = await fixture.read('registrar', '/api/his/v1/catalogs/registration', registrationCatalogSchema)

    const createdPatient = await parsePciResponse(
      createPatientResponseSchema,
      await fixture.request('registrar', '/api/his/v1/patients', {
        birthDate: '1966-05-12',
        gender: 'male',
        identifier: `SYN-${randomUUID()}`,
        name: '测试门急诊患者',
      }, randomUUID(), {}),
    )
    const patient = createdPatient.data.patient

    const registration = await parsePciResponse(
      registrationResponseSchema,
      await fixture.request('registrar', '/api/his/v1/registrations/actions/register', {
        departmentId: regCatalog.departments[0]!.id,
        locationId: regCatalog.locations[0]!.id,
        patientId: patient.id,
        visitDate: regCatalog.virtualDate,
        visitTypeId: regCatalog.visitTypes[0]!.id,
      }, randomUUID(), { [`Patient/${patient.id}`]: patient.versionId }),
    )
    const encounterId = registration.data.encounterId

    const triaged = await parsePciResponse(
      triageResponseSchema,
      await fixture.request('triage', `/api/his/v1/encounters/${encounterId}/actions/record-triage`, {
        acuityCode: 'level-2',
        bloodPressure: { diastolicMmHg: 84, systolicMmHg: 142 },
        chiefComplaint: '胸骨后压榨性胸痛 2 小时',
        oxygenSaturationPct: 97,
        pulseBpm: 92,
        respirationBpm: 20,
        temperatureC: 36.8,
      }, randomUUID(), {
        [`Encounter/${encounterId}`]: '1',
        [`Task/${registration.data.queueTaskId}`]: '1',
      }),
    )

    const startedVisit = await parsePciResponse(
      startVisitResponseSchema,
      await fixture.request('doctor', `/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {}, randomUUID(), {
        [`Encounter/${encounterId}`]: triaged.data.encounterVersion,
        [`Task/${triaged.data.doctorTaskId}`]: '1',
      }),
    )

    const doctorQueue = await fixture.read('doctor', '/api/his/v1/doctor/queue', doctorQueueSchema)
    const doctorEntry = doctorQueue.items.find(item => item.encounterId === encounterId)!

    // Outpatient risk assessment PUT (CSRF-checked + CAS-checked)
    const outpatientRiskResp = await fixture.runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/risk-assessment`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${encounterId}`]: startedVisit.data.encounterVersion },
          input: {
            expectedRevision: 0,
            fields: {
              anginaEpisodes24h: 3,
              killipClass: 'II',
              smokingStatus: 'current',
            },
          },
        }),
      },
    )
    expect(outpatientRiskResp.status).toBe(200)
    const outpatientRisk = outpatientRiskAssessmentResponseSchema.parse(await outpatientRiskResp.json())
    expect(outpatientRisk.data.riskAssessment.revision).toBe(1)
    expect(outpatientRisk.data.riskAssessment.values.killipClass).toBe('II')

    const outpatientScoresResp = await fixture.runtime.app.request(
      `/api/his/v1/doctor/cases/${doctorEntry.caseId}/clinical-scores`,
      { headers: { cookie: doctorCookie } },
    )
    expect(outpatientScoresResp.status).toBe(200)
    const outpatientScores = clinicalScoreBundleSchema.parse(await outpatientScoresResp.json())
    expect(outpatientScores.riskAssessment.revision).toBe(1)
    expect(outpatientScores.vitalSigns?.pulseBpm).toBe(92)

    await adoptVisitPack(fixture, `/api/his/v1/outpatient/cases/${doctorEntry.caseId}`, 'coronary-cad')
    const outpatientTopicsResp = await fixture.runtime.app.request(
      `/api/his/v1/doctor/cases/${doctorEntry.caseId}/guideline-topics?topicId=acute-chest-pain-acs`,
      { headers: { cookie: doctorCookie } },
    )
    expect(outpatientTopicsResp.status).toBe(200)
    const outpatientTopics = guidelineTopicBundleSchema.parse(await outpatientTopicsResp.json())
    expect(outpatientTopics.items).toHaveLength(1)
    expect(outpatientTopics.items[0]!.topic.id).toBe('acute-chest-pain-acs')

    const outpatientQualityResp = await fixture.runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/clinical-quality?gate=outpatient-completion`,
      { headers: { cookie: doctorCookie } },
    )
    expect(outpatientQualityResp.status).toBe(200)
    const outpatientQuality = clinicalQualityCheckSchema.parse(await outpatientQualityResp.json())
    expect(outpatientQuality.gate).toBe('outpatient-completion')
    expect(['pass', 'alert', 'block']).toContain(outpatientQuality.status)
  })
})
