import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { doctorCaseHistoryDetailSchema, doctorCaseHistorySchema } from '@clinmesh/contracts/agent'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  diseasePackRuntimeBundleSchema,
  diseasePackTaskFactsResponseSchema,
  diseasePackTaskReadinessResultSchema,
} from '@clinmesh/contracts/disease-pack'
import {
  apiErrorSchema,
  commandResponseSchema,
  doctorCaseDetailSchema,
  issueLaboratoryRequestResponseSchema,
  laboratoryRequestDraftResponseSchema,
  registrationCatalogSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema, inpatientDetailSchema } from '@clinmesh/contracts/inpatient'
import {
  authoredCasePackPrepareResponseSchema,
  startSyntheticInpatientCaseResponseSchema,
} from '@clinmesh/contracts/inpatient-pci-data'
import { startSyntheticCaseResultSchema, syntheticCaseInstanceSchema } from '@clinmesh/contracts/scenario'
import { compactHisOperationOutput } from '../src/modules/agent-runtime/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import {
  OPAQUE_VISIBLE_HISTORY_UUID_PATTERN,
  assertNoSpoilerLeak,
} from './fixtures/case-truth-anti-leak.ts'
import { signIn } from './fixtures/imaging-scenario.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider,
  commandHeaders,
  startSyntheticPatientConsultation,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { payOutpatientInvestigation } from './fixtures/pay-outpatient-investigation.ts'

type Runtime = Awaited<ReturnType<typeof createClinMeshRuntime>>

const demoPassword = 'Synthetic-Demo-Password-2026!'

describe('Case Truth anti-leak hardening (#1098)', () => {
  let directory = ''
  let runtime: Runtime | undefined
  const cookies = {
    admin: '',
    inpatientDoctor: '',
    nurse: '',
    outpatientDoctor: '',
    registrar: '',
    triage: '',
  }
  const preparedCasesByDraftId = new Map<string, string>()
  const startedOutpatientVisits = new Map<string, {
    encounterId: string
    encounterVersion: string
    outpatientCaseId: string
    syntheticCaseId: string
  }>()

  const current = () => runtime!

  async function postJson(path: string, cookie: string, body: unknown, method: 'POST' | 'PUT' = 'POST') {
    return current().app.request(path, {
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        cookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      method,
    })
  }

  async function getJson(path: string, cookie: string) {
    const res = await current().app.request(path, { headers: { cookie } })
    expect(res.status, `GET ${path}: ${await res.clone().text()}`).toBe(200)
    return res.json() as Promise<unknown>
  }

  async function dispatchAll() {
    while ((await current().dispatcher.dispatchOnce()) !== undefined) {
      // drain bounded outbox
    }
  }

  async function getOrStartOutpatientVisit(draftId: string, chiefComplaint: string) {
    const existing = startedOutpatientVisits.get(draftId)
    if (existing !== undefined) return existing
    const syntheticCaseId = preparedCasesByDraftId.get(draftId)
    expect(syntheticCaseId, `missing prepared case for ${draftId}`).toBeDefined()
    const syntheticCase = syntheticCaseInstanceSchema.parse(
      await getJson(`/api/sim/v1/synthetic-cases/${syntheticCaseId}`, cookies.admin),
    )
    const catalog = registrationCatalogSchema.parse(
      await getJson('/api/his/v1/catalogs/registration', cookies.admin),
    )
    // `coronary-outpatient` adds `department-cardiology` (alphabetically first) without pack enablement;
    // select the hospital's default baseline outpatient department where `t2dm-renal-care` is enabled.
    const department = catalog.departments.find(d => d.id !== 'department-cardiology') ?? catalog.departments[0]!
    const location = catalog.locations[0]!
    const visitType = catalog.visitTypes.find(v => v.id === 'visit-general') ?? catalog.visitTypes[0]!
    const startRes = await postJson(
      `/api/his/v1/synthetic-cases/${syntheticCase.caseId}/actions/start-outpatient-visit`,
      cookies.admin,
      {
        activeBriefRevision: syntheticCase.activeBriefRevision,
        departmentId: department.id,
        expectedCaseRevision: syntheticCase.revision,
        locationId: location.id,
        visitDate: catalog.virtualDate,
        visitTypeId: visitType.id,
      },
    )
    expect(startRes.status, await startRes.clone().text()).toBe(200)
    const started = commandResponseSchema(startSyntheticCaseResultSchema).parse(await startRes.json()).data

    const triageRes = await postJson(
      `/api/his/v1/encounters/${started.encounterId}/actions/record-triage`,
      cookies.triage,
      {
        expectedVersions: { [`Encounter/${started.encounterId}`]: '1', [`Task/${started.queueTaskId}`]: '1' },
        input: {
          acuityCode: 'level-2',
          bloodPressure: { diastolicMmHg: 84, systolicMmHg: 136 },
          chiefComplaint,
          oxygenSaturationPct: 98,
          pulseBpm: 84,
          respirationBpm: 18,
          temperatureC: 36.6,
        },
      },
    )
    expect(triageRes.status, await triageRes.clone().text()).toBe(200)
    const triaged = triageResponseSchema.parse(await triageRes.json()).data

    const startFirstVisitRes = await postJson(
      `/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`,
      cookies.outpatientDoctor,
      {
        expectedVersions: { [`Encounter/${started.encounterId}`]: '2', [`Task/${triaged.doctorTaskId}`]: '1' },
        input: {},
      },
    )
    expect(startFirstVisitRes.status, await startFirstVisitRes.clone().text()).toBe(200)
    const detail = doctorCaseDetailSchema.parse(
      await getJson(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, cookies.outpatientDoctor),
    )
    const startedVisit = {
      encounterId: started.encounterId,
      encounterVersion: detail.encounter.versionId,
      outpatientCaseId: started.outpatientCaseId,
      syntheticCaseId: syntheticCase.caseId,
    }
    startedOutpatientVisits.set(draftId, startedVisit)
    return startedVisit
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'clinmesh-case-truth-anti-leak-'))
    runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cookies.admin = await signIn(runtime, 'admin@demo.clinmesh.local')
    cookies.registrar = await signIn(runtime, 'registrar@demo.clinmesh.local')
    cookies.triage = await signIn(runtime, 'triage@demo.clinmesh.local')
    cookies.outpatientDoctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    cookies.inpatientDoctor = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local')
    cookies.nurse = await signIn(runtime, 'ward-nurse@demo.clinmesh.local')

    for (const preparePath of [
      '/api/sim/v1/synthetic-cases/authored-pack/prepare',
      '/api/sim/v1/synthetic-cases/golden-pack/prepare',
    ]) {
      const prepareRes = await postJson(preparePath, cookies.admin, { input: { expectedEpoch: 'epoch-1' } })
      expect(prepareRes.status, await prepareRes.clone().text()).toBe(200)
      const prepared = authoredCasePackPrepareResponseSchema.parse(await prepareRes.json()).data
      for (const item of prepared.cases) {
        if (item.case !== null) preparedCasesByDraftId.set(item.draftId, item.case.caseId)
      }
    }

    for (const draftId of ['chest-a', 'chest-b'] as const) {
      const coronaryRes = await postJson(
        '/api/sim/v1/synthetic-cases/golden-pack/prepare',
        cookies.admin,
        {
          input: {
            expectedEpoch: 'epoch-1',
            journey: 'coronary-outpatient',
            selection: {
              draftId,
              handoff: 'manual',
              participation: 'human',
              previsitMode: 'human',
              runId: randomUUID(),
              version: '2026-12-15.r1',
            },
          },
        },
      )
      expect(coronaryRes.status, await coronaryRes.clone().text()).toBe(200)
      const prepared = authoredCasePackPrepareResponseSchema.parse(await coronaryRes.json()).data
      const entry = prepared.cases.find(item => item.draftId === draftId)
      expect(entry?.case?.caseId).toBeDefined()
      preparedCasesByDraftId.set(draftId, entry!.case!.caseId)
    }
  }, 60_000)

  afterAll(async () => {
    if (runtime !== undefined) await runtime.close()
    if (directory) await rm(directory, { force: true, maxRetries: 5, recursive: true, retryDelay: 100 })
  })

  it('never leaks case or patient definition IDs across all outpatient pre-diagnosis read endpoints, raw history detail, and agent macro projections', async () => {
    const outpatientCases = [
      { chiefComplaint: '间断胸骨后闷痛 6 小时，伴出汗与轻微气促。', draftId: 'cardio-nstemi-chest-pain-v1', expectHistory: true },
      { chiefComplaint: '近期自测空腹及餐后血糖偏高 1 个月，复诊调整方案。', draftId: 'renal-t2dm-htn-ckd4-control-v1', expectHistory: true },
      { chiefComplaint: '快走及上坡时胸骨后紧缩感 3 周，多年外院血脂显著升高。', draftId: 'fh-premature-cad-clue-v1', expectHistory: true },
      { chiefComplaint: '左侧前胸壁局限性隐痛 2 天，按压及转身时加重。', draftId: 'trap-low-risk-chest-wall-pain-v1', expectHistory: false },
      { chiefComplaint: '上腹部隐痛伴反酸饱胀 3 小时，否认典型胸痛。', draftId: 'trap-epigastric-t2dm-ruleout-v1', expectHistory: true },
      { chiefComplaint: '间断胸闷胸痛 5 小时，携带外院肌酐化验单。', draftId: 'trap-external-creatinine-v1', expectHistory: true },
      { chiefComplaint: '孕 24 周活动后胸闷伴轻微胸前区不适 4 小时。', draftId: 'trap-pregnant-chest-pain-v1', expectHistory: true },
      { chiefComplaint: '活动后胸闷三周，携外院检查资料就诊。', draftId: 'chest-a', expectHistory: true },
      { chiefComplaint: '间断活动后胸闷两周。', draftId: 'chest-b', expectHistory: true },
    ] as const

    for (const spec of outpatientCases) {
      const visit = await getOrStartOutpatientVisit(spec.draftId, spec.chiefComplaint)
      const caseId = visit.outpatientCaseId

      // 1. doctor.case.history.search
      const history = doctorCaseHistorySchema.parse(
        await getJson(`/api/his/v1/doctor/cases/${caseId}/history?source=visible-source&page=1&pageSize=20`, cookies.outpatientDoctor),
      )
      if (spec.expectHistory) {
        expect(history.items.length, `${spec.draftId} should expose visible history`).toBeGreaterThan(0)
      }
      assertNoSpoilerLeak(`${spec.draftId}:history.search`, history)

      // 2. doctor.case.history.read + doctor-accessible raw visible history detail (/api/sim/v1/synthetic-cases/:caseId/history/detail)
      for (const item of history.items) {
        expect(item.entryId).toMatch(OPAQUE_VISIBLE_HISTORY_UUID_PATTERN)
        const detail = doctorCaseHistoryDetailSchema.parse(
          await getJson(
            `/api/his/v1/doctor/cases/${caseId}/history/detail?source=visible-source&entryId=${encodeURIComponent(item.entryId)}`,
            cookies.outpatientDoctor,
          ),
        )
        assertNoSpoilerLeak(`${spec.draftId}:history.read(${item.entryId})`, detail)

        const rawVisibleDetail = await getJson(
          `/api/sim/v1/synthetic-cases/${encodeURIComponent(visit.syntheticCaseId)}/history/detail?sourceReference=${encodeURIComponent(item.entryId)}`,
          cookies.outpatientDoctor,
        )
        assertNoSpoilerLeak(`${spec.draftId}:sim.history.detail(${item.entryId})`, rawVisibleDetail)
      }

      // 3. doctor.case.clinical-fact-ledger.read
      const ledger = clinicalFactLedgerSchema.parse(
        await getJson(
          `/api/his/v1/outpatient/cases/${caseId}/clinical-fact-ledger`,
          cookies.outpatientDoctor,
        ),
      )
      if (spec.expectHistory) {
        expect(ledger.facts.length, `${spec.draftId} should transcribe visible history into fact ledger`).toBeGreaterThan(0)
      }
      assertNoSpoilerLeak(`${spec.draftId}:clinical-fact-ledger`, ledger)

      // 4. doctor.case.disease-packs.read
      const diseasePacks = diseasePackRuntimeBundleSchema.parse(
        await getJson(
          `/api/his/v1/outpatient/cases/${caseId}/disease-packs`,
          cookies.outpatientDoctor,
        ),
      )
      assertNoSpoilerLeak(`${spec.draftId}:disease-packs`, diseasePacks)

      // 5. doctor.case.clinical-prompts.read
      const prompts = await getJson(
        `/api/his/v1/doctor/cases/${caseId}/clinical-prompts`,
        cookies.outpatientDoctor,
      )
      assertNoSpoilerLeak(`${spec.draftId}:clinical-prompts`, prompts)

      // 6 & 7. doctor.case.disease-pack-task-readiness.read & task-facts.read
      // When `t2dm-renal-care` has a `suggested` binding (e.g. cases with T2DM in visible history),
      // consumption-mode task queries require adopting the pack first (still before preliminary diagnosis).
      const t2dmPack = diseasePacks.packs.find(pack => pack.packId === 't2dm-renal-care')
      if (t2dmPack?.bindingStatus === 'suggested') {
        const adoptRes = await postJson(
          `/api/his/v1/outpatient/cases/${caseId}/disease-packs/t2dm-renal-care/toggle`,
          cookies.outpatientDoctor,
          { expectedVersion: t2dmPack.manualOverrideVersion, overrideMode: 'enabled' },
        )
        expect(adoptRes.status, await adoptRes.clone().text()).toBe(200)
      }
      const readiness = diseasePackTaskReadinessResultSchema.parse(
        await getJson(
          `/api/his/v1/outpatient/cases/${caseId}/disease-packs/t2dm-renal-care/tasks/t2dm-renal-medication/readiness`,
          cookies.outpatientDoctor,
        ),
      )
      assertNoSpoilerLeak(`${spec.draftId}:task-readiness(t2dm-renal-care/t2dm-renal-medication)`, readiness)

      const taskFacts = diseasePackTaskFactsResponseSchema.parse(
        await getJson(
          `/api/his/v1/outpatient/cases/${caseId}/disease-packs/t2dm-renal-care/tasks/t2dm-renal-medication/facts`,
          cookies.outpatientDoctor,
        ),
      )
      if (spec.expectHistory) {
        expect(taskFacts.ledger.facts.length, `${spec.draftId}:task-facts(t2dm-renal-care/t2dm-renal-medication)`).toBeGreaterThan(0)
      }
      assertNoSpoilerLeak(`${spec.draftId}:task-facts(t2dm-renal-care/t2dm-renal-medication)`, taskFacts)

      // 8. Agent macro / tool compacted projection (equivalent to macro_clinical_briefing slices)
      const caseDetail = await getJson(`/api/his/v1/doctor/cases/${caseId}`, cookies.outpatientDoctor)
      const scores = await getJson(`/api/his/v1/doctor/cases/${caseId}/clinical-scores`, cookies.outpatientDoctor)
      assertNoSpoilerLeak(`${spec.draftId}:macro_clinical_briefing`, {
        case: compactHisOperationOutput('doctor.case.get', caseDetail),
        clinicalScores: compactHisOperationOutput('doctor.case.clinical-scores.read', scores),
        diseasePacks: compactHisOperationOutput('doctor.case.disease-packs.read', diseasePacks),
        history: compactHisOperationOutput('doctor.case.history.search', history),
        ledger: compactHisOperationOutput('doctor.case.clinical-fact-ledger.read', ledger),
        prompts: compactHisOperationOutput('doctor.case.clinical-prompts.read', prompts),
      })
    }
  }, 90_000)

  it('never leaks case or patient definition IDs across all 3 inpatient cases and all 6 inpatient read endpoints + macro projections', async () => {
    const inpatientSpecs = [
      { bedId: 'bed-general-1', draftId: 'cardio-elective-lad-pci-v1' },
      { bedId: 'bed-general-2', draftId: 'cardio-borderline-ffr-gdmt-v1' },
      { bedId: 'bed-general-3', draftId: 'cardio-cad-ckd3b-hydration-pci-v1' },
    ] as const

    for (const spec of inpatientSpecs) {
      const syntheticCaseId = preparedCasesByDraftId.get(spec.draftId)!
      const syntheticCase = syntheticCaseInstanceSchema.parse(
        await getJson(`/api/sim/v1/synthetic-cases/${syntheticCaseId}`, cookies.admin),
      )
      const startRes = await postJson(
        `/api/his/v1/synthetic-cases/${syntheticCase.caseId}/actions/start-inpatient-visit`,
        cookies.registrar,
        {
          activeBriefRevision: syntheticCase.activeBriefRevision,
          expectedCaseRevision: syntheticCase.revision,
          expectedEpoch: 'epoch-1',
          wardId: 'ward-general',
        },
      )
      expect(startRes.status, await startRes.clone().text()).toBe(200)
      const started = commandResponseSchema(startSyntheticInpatientCaseResponseSchema.shape.data)
        .parse(await startRes.json()).data

      const admissionPath = `/api/his/v1/inpatient/admissions/${started.admissionId}`
      const registered = inpatientDetailSchema.parse(await getJson(admissionPath, cookies.registrar))
      const receiveRes = await postJson(`${admissionPath}/receive`, cookies.nurse, {
        input: { bedId: spec.bedId, encounterVersion: registered.admission.versionId },
      })
      expect(receiveRes.status, await receiveRes.clone().text()).toBe(200)
      inpatientCommandResponseSchema.parse(await receiveRes.json())

      const ledger = clinicalFactLedgerSchema.parse(
        await getJson(`${admissionPath}/clinical-fact-ledger`, cookies.inpatientDoctor),
      )
      expect(ledger.facts.length, `${spec.draftId} inpatient ledger should include visible history`).toBeGreaterThan(0)
      assertNoSpoilerLeak(`${spec.draftId}:inpatient.clinical-fact-ledger`, ledger)

      const diseasePacks = diseasePackRuntimeBundleSchema.parse(
        await getJson(`${admissionPath}/disease-packs`, cookies.inpatientDoctor),
      )
      assertNoSpoilerLeak(`${spec.draftId}:inpatient.disease-packs`, diseasePacks)

      const prompts = await getJson(`${admissionPath}/clinical-prompts`, cookies.inpatientDoctor)
      assertNoSpoilerLeak(`${spec.draftId}:inpatient.clinical-prompts`, prompts)

      const scores = await getJson(`${admissionPath}/clinical-scores`, cookies.inpatientDoctor)
      assertNoSpoilerLeak(`${spec.draftId}:inpatient.clinical-scores`, scores)

      const readiness = diseasePackTaskReadinessResultSchema.parse(
        await getJson(
          `${admissionPath}/disease-packs/t2dm-renal-care/tasks/t2dm-renal-medication/readiness`,
          cookies.inpatientDoctor,
        ),
      )
      assertNoSpoilerLeak(`${spec.draftId}:inpatient.task-readiness`, readiness)

      const taskFacts = diseasePackTaskFactsResponseSchema.parse(
        await getJson(
          `${admissionPath}/disease-packs/t2dm-renal-care/tasks/t2dm-renal-medication/facts`,
          cookies.inpatientDoctor,
        ),
      )
      expect(taskFacts.ledger.facts.length).toBeGreaterThan(0)
      assertNoSpoilerLeak(`${spec.draftId}:inpatient.task-facts`, taskFacts)

      assertNoSpoilerLeak(`${spec.draftId}:inpatient.macro_projection`, {
        clinicalScores: compactHisOperationOutput('inpatient.clinical-scores.read', scores),
        diseasePacks: compactHisOperationOutput('inpatient.disease-packs.read', diseasePacks),
        ledger: compactHisOperationOutput('inpatient.clinical-fact-ledger.read', ledger),
        prompts: compactHisOperationOutput('inpatient.clinical-prompts.read', prompts),
      })
    }
  }, 60_000)

  it('blocks pre-diagnosis boolean-oracle probing and still enforces metadata-incomplete rejection on clinmesh-authored cases', async () => {
    // Seed two non-published reference laboratory items (laboratoryService === undefined):
    // 1. Metadata-complete TSH (pre-populated in fh-premature-cad-clue-v1, absent in trap-low-risk-chest-wall-pain-v1).
    // 2. Metadata-incomplete hs-cTnI (pre-populated in cardio-nstemi-chest-pain-v1, missing referenceRange).
    const tshReferenceConcept = {
      code: '1200604A',
      display: '促甲状腺激素测定',
      id: 'wst-886:2026:1200604A',
      laboratory: {
        category: 'chemistry',
        referenceRange: { high: 4.2, low: 0.27, text: '0.27-4.2 mIU/L' },
        resultType: 'quantity',
        specimen: 'blood',
        unit: { code: 'm[IU]/L', display: 'mIU/L', system: 'http://unitsofmeasure.org' },
      },
      sourceLocator: 'synthetic:anti-leak-test:tsh',
      system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026',
      version: '2026',
    }
    const incompleteTroponinConcept = {
      code: '2100404B',
      display: '高敏心肌肌钙蛋白 I（缺参考范围）',
      id: 'wst-886:2026:2100404B-incomplete',
      laboratory: {
        category: 'chemistry',
        resultType: 'quantity',
        specimen: 'blood',
        unit: { code: 'ng/L', display: 'ng/L', system: 'http://unitsofmeasure.org' },
      },
      sourceLocator: 'synthetic:anti-leak-test:incomplete-troponin',
      system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026',
      version: '2026',
    }
    const insertLab = current().database.driver.prepare(`
      INSERT INTO outpatient_catalog (
        workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen, config_json, active, version
      ) VALUES ('workspace-demo', 'epoch-1', ?, 'laboratory', ?, ?, ?, 3000, ?, 1, 1)
    `)
    insertLab.run('lab-ref-tsh-oracle-probe', '1200604A', '促甲状腺激素测定', 'TSH', JSON.stringify({
      allowedIndicationCodes: ['clinical-evaluation'],
      contraindicatedAllergyCodes: [],
      referenceConcept: tshReferenceConcept,
    }))
    insertLab.run('lab-ref-incomplete-authored-probe', '2100404B', '高敏肌钙蛋白缺元数据', 'hs-cTnI incomplete', JSON.stringify({
      allowedIndicationCodes: ['clinical-evaluation'],
      contraindicatedAllergyCodes: [],
      referenceConcept: incompleteTroponinConcept,
    }))

    const fhVisit = await getOrStartOutpatientVisit(
      'fh-premature-cad-clue-v1',
      '快走及上坡时胸骨后紧缩感 3 周，多年外院血脂显著升高。',
    )
    const lowRiskVisit = await getOrStartOutpatientVisit(
      'trap-low-risk-chest-wall-pain-v1',
      '左侧前胸壁局限性隐痛 2 天，按压及转身时加重。',
    )
    const nstemiVisit = await getOrStartOutpatientVisit(
      'cardio-nstemi-chest-pain-v1',
      '间断胸骨后闷痛 6 小时，伴出汗与轻微气促。',
    )

    // Metadata-incomplete concept MUST be rejected with 409 CATALOG_CONFLICT even on clinmesh-authored
    // when the analyte exists in hiddenResources.
    const nstemiDetail = doctorCaseDetailSchema.parse(
      await getJson(`/api/his/v1/doctor/cases/${nstemiVisit.outpatientCaseId}`, cookies.outpatientDoctor),
    )
    const incompleteAuthoredRes = await postJson(
      `/api/his/v1/encounters/${nstemiVisit.encounterId}/laboratory-request/draft`,
      cookies.outpatientDoctor,
      {
        expectedVersions: { [`Encounter/${nstemiVisit.encounterId}`]: nstemiDetail.encounter.versionId },
        input: {
          catalogItemId: 'lab-ref-incomplete-authored-probe',
          expectedDraftVersion: 0,
          indicationCode: 'clinical-evaluation',
        },
      },
      'PUT',
    )
    expect(incompleteAuthoredRes.status).toBe(409)
    expect(apiErrorSchema.parse(await incompleteAuthoredRes.json())).toMatchObject({
      error: { code: 'CATALOG_CONFLICT' },
    })

    // Compare pre-diagnosis metadata-complete TSH draft saves on BOTH:
    // - fh-premature-cad-clue-v1 (TSH IS in hiddenResources)
    // - trap-low-risk-chest-wall-pain-v1 (TSH is NOT in hiddenResources)
    const savePreDiagnosisTshDraft = async (visit: { encounterId: string; outpatientCaseId: string }) => {
      const detail = doctorCaseDetailSchema.parse(
        await getJson(`/api/his/v1/doctor/cases/${visit.outpatientCaseId}`, cookies.outpatientDoctor),
      )
      expect(detail.diagnosis?.confirmation ?? null).toBeNull()
      const draftRes = await postJson(
        `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/draft`,
        cookies.outpatientDoctor,
        {
          expectedVersions: { [`Encounter/${visit.encounterId}`]: detail.encounter.versionId },
          input: {
            catalogItemId: 'lab-ref-tsh-oracle-probe',
            expectedDraftVersion: 0,
            indicationCode: 'clinical-evaluation',
          },
        },
        'PUT',
      )
      expect(draftRes.status, await draftRes.clone().text()).toBe(200)
      return laboratoryRequestDraftResponseSchema.parse(await draftRes.json()).data
    }

    const prepopulatedDraft = await savePreDiagnosisTshDraft(fhVisit)
    const unprepopulatedDraft = await savePreDiagnosisTshDraft(lowRiskVisit)
    expect(prepopulatedDraft.draftVersion).toBe(1)
    expect(unprepopulatedDraft.draftVersion).toBe(prepopulatedDraft.draftVersion)
    const fhAfterDraft = doctorCaseDetailSchema.parse(
      await getJson(`/api/his/v1/doctor/cases/${fhVisit.outpatientCaseId}`, cookies.outpatientDoctor),
    )
    const lowRiskAfterDraft = doctorCaseDetailSchema.parse(
      await getJson(`/api/his/v1/doctor/cases/${lowRiskVisit.outpatientCaseId}`, cookies.outpatientDoctor),
    )
    expect(fhAfterDraft.laboratoryRequests?.draft?.catalogItemId).toBe('lab-ref-tsh-oracle-probe')
    expect(lowRiskAfterDraft.laboratoryRequests?.draft?.catalogItemId).toBe('lab-ref-tsh-oracle-probe')

    // After formal sign + diagnosis + issue + payment + LIS simulation, missing truth still fails cleanly in simulator.
    const prereq = await satisfyOutpatientOrderPrerequisites(
      current(),
      cookies.outpatientDoctor,
      lowRiskVisit.outpatientCaseId,
    )
    const issueRes = await postJson(
      `/api/his/v1/encounters/${lowRiskVisit.encounterId}/laboratory-request/actions/issue`,
      cookies.outpatientDoctor,
      {
        expectedVersions: { [`Encounter/${lowRiskVisit.encounterId}`]: prereq.encounterVersion },
        input: { expectedDraftVersion: unprepopulatedDraft.draftVersion },
      },
    )
    expect(issueRes.status, await issueRes.clone().text()).toBe(200)
    const issued = issueLaboratoryRequestResponseSchema.parse(await issueRes.json()).data.request
    await payOutpatientInvestigation(current(), {
      caseId: lowRiskVisit.outpatientCaseId,
      category: 'laboratory',
      chargeItemId: issued.billing!.chargeItemId,
    })
    await dispatchAll()

    const afterRun = doctorCaseDetailSchema.parse(
      await getJson(`/api/his/v1/doctor/cases/${lowRiskVisit.outpatientCaseId}`, cookies.outpatientDoctor),
    )
    const resolvedReq = afterRun.laboratoryRequests?.requests.find(r => r.id === issued.id)
    expect(resolvedReq).toMatchObject({
      generationError: { code: 'INVESTIGATION_UNSUPPORTED', message: '本病例未预置该检查' },
      status: 'generation-failed',
    })
  }, 60_000)

  it('keeps synthea orderingCapabilityForCase truth-blind for metadata-incomplete concepts even when exact truth exists', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'clinmesh-synthea-truth-blind-'))
    const syntheaRuntime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(tempDir, 'synthea.sqlite'),
      demoPassword,
      migrationMode: 'apply',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: ['http://localhost'],
    })
    try {
      const { doctorCookie, started } = await startSyntheticPatientConsultation(syntheaRuntime, demoPassword)

      // LOINC 8480-6 exists in StubSyntheaProvider hiddenResources, yet its concept below omits referenceRange.
      // orderingCapabilityForCase and PUT /laboratory-request/draft MUST reject it as metadata-incomplete
      // (409 CATALOG_CONFLICT) without peeking into hiddenResources!
      const incompleteExactConcept = {
        code: '8480-6',
        display: '收缩压（缺参考范围）',
        id: 'laboratory:incomplete-exact-probe',
        laboratory: {
          category: 'vital-sign',
          resultType: 'quantity',
          specimen: 'body',
          unit: { code: 'mm[Hg]', display: 'mmHg', system: 'http://unitsofmeasure.org' },
        },
        sourceLocator: 'synthetic:anti-leak-test:incomplete-exact',
        system: 'http://loinc.org',
        version: '2.83',
      } as const
      expect(syntheaRuntime.investigation.orderingCapabilityForCase(
        'workspace-demo',
        'epoch-1',
        started.caseId,
        incompleteExactConcept,
      )).toEqual({ reason: 'metadata-incomplete', supported: false })

      syntheaRuntime.database.driver.prepare(`
        UPDATE outpatient_catalog SET config_json = ?
        WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
          AND kind = 'laboratory' AND item_id = 'lab-cbc'
      `).run(JSON.stringify({
        allowedIndicationCodes: ['fever'],
        contraindicatedAllergyCodes: [],
        referenceConcept: incompleteExactConcept,
      }))
      const rejectedDraft = await syntheaRuntime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
            input: { catalogItemId: 'lab-cbc', expectedDraftVersion: 0, indicationCode: 'fever' },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'PUT',
        },
      )
      expect(rejectedDraft.status).toBe(409)
      expect(apiErrorSchema.parse(await rejectedDraft.json())).toMatchObject({
        error: { code: 'CATALOG_CONFLICT' },
      })

      // Meanwhile, a metadata-complete concept is accepted uniformly without peeking into hiddenResources.
      const completeConcept = {
        ...incompleteExactConcept,
        id: 'laboratory:complete-probe',
        laboratory: {
          ...incompleteExactConcept.laboratory,
          referenceRange: { high: 140, low: 90, text: '90-140 mmHg' },
        },
      } as const
      expect(syntheaRuntime.investigation.orderingCapabilityForCase(
        'workspace-demo',
        'epoch-1',
        started.caseId,
        completeConcept,
      )).toEqual({ supported: true })

      // Confirm non-materialized case still fails with no-case-source -> LABORATORY_GENERATION_UNSUPPORTED contract.
      expect(syntheaRuntime.investigation.orderingCapabilityForCase(
        'workspace-demo',
        'epoch-1',
        'non-existent-case-id',
        completeConcept,
      )).toEqual({ reason: 'no-case-source', supported: false })
    } finally {
      await syntheaRuntime.close()
      await rm(tempDir, { force: true, maxRetries: 5, recursive: true, retryDelay: 100 })
    }
  }, 60_000)
})
