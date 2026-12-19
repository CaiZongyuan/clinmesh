import { installAndEnableFixturePack } from './fixtures/disease-pack-install.ts'
import { enableLegacyPack } from './fixtures/legacy-pack-toggle.ts'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  diseasePackCatalogListSchema,
  diseasePackRuntimeBundleSchema,
  diseasePackTaskFactsResponseSchema,
  diseasePackTaskReadinessResultSchema,
  diseasePackToggleResponseSchema,
  diseasePackToolAuthorizeResponseSchema,
} from '@clinmesh/contracts/disease-pack'
import { guidelineTopicIdSchema } from '@clinmesh/contracts/guideline-topics'
import {
  apiErrorSchema,
  clinicalCatalogSchema,
  createPatientResponseSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { orderSetTemplateIdSchema } from '@clinmesh/contracts/order-set-templates'
import { DiseasePackValidationError, validateAndParseDiseasePack } from '@clinmesh/core/disease-pack'
import {
  discoverDefaultDiseasePackDirs,
  DiseasePackRegistry,
  DiseasePackRuntimeError,
  resolveServerPackageAsset,
} from '../src/modules/clinical-evidence/index.ts'
import { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import type { GuidelineDocument } from '../src/modules/cds/index.ts'
import { OpenAIChatCompletionsClient } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { createPciPaymentDrgFixture, parsePciResponse, preparePciPaymentDrgFixture, type PciPaymentDrgFixture } from './fixtures/pci-payment-drg.ts'

const SYNTHETIC_PACK_DIR = resolve(import.meta.dirname, 'fixtures/disease-packs/synthetic-test-syndrome-pack')

const pciParagraphs = [
  'In patients undergoing PCI, DES should be used in preference to BMS. Synthetic test passage; assess the clinical population.',
  'IVUS can be useful, particularly in left main or complex coronary artery stenting. OCT is a reasonable alternative, except in ostial left main disease.',
  'Evaluate both proximal and distal reference segments, with lumen, EEM, and plaque measurements. With manual pullback, length cannot be measured without a longitudinal acquisition.',
]

function pciDocuments(): GuidelineDocument[] {
  return [
    {
      id: 'coronary-10-2021',
      hash: '9843131ad84f9a261ceb8857025e656a067496472edabfb6bd2b6297f2c5ff0e',
      title: '合成血运重建指南测试原文',
      pages: [35, 36],
      texts: pciParagraphs.slice(0, 2),
    },
    {
      id: 'coronary-15-2021',
      hash: 'c2018438f6bfe9abf39cdfa813f6a6312de858bb6047ce18d9a01bff222ae9ad',
      title: '合成CVIT测量共识测试原文',
      pages: [6],
      texts: pciParagraphs.slice(2),
    },
  ].map(item => ({
    passages: item.pages.map((page, idx) => ({ locator: `PDF 物理第 ${page} 页`, text: item.texts[idx]! })),
    source: {
      documentType: 'guideline',
      format: 'pdf',
      id: item.id,
      license: { id: 'CC0', url: 'https://example.test/license', usage: 'open' },
      population: 'adult',
      publisher: '合成验收机构',
      scope: '仅用于合成HTTP合同，非真实临床原件',
      sha256: item.hash,
      specialty: 'cardiology',
      status: 'active',
      title: item.title,
      topics: [],
      url: `https://example.test/${item.id}`,
      version: '2021',
    },
  }))
}

describe('Disease Pack Runtime, 3-Layer Overlay, Readiness & Agent Gateway', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setupRuntimeWithSyntheticPack(options: {
    withOverlay?: unknown
    withGuidelineCorpus?: boolean
    skipSyntheticPack?: boolean
  } = {}) {
    const prepared = await preparePciPaymentDrgFixture()
    cleanups.push(() => rm(prepared.directory, { recursive: true, force: true }))
    const modelCalls: Array<{ feature: string }> = []

    if (options.withGuidelineCorpus) {
      const guidelineDbPath = join(prepared.directory, 'guidelines.sqlite')
      const writer = new GuidelineCorpus({ databasePath: guidelineDbPath })
      cleanups.push(async () => writer.close())
      writer.importDocuments(pciDocuments())
      prepared.options.guidelineDatabasePath = guidelineDbPath
      prepared.options.consultationModel = 'synthetic-guideline-model'
      prepared.options.chatCompletionsProvider = new OpenAIChatCompletionsClient({
        apiKey: 'synthetic-only',
        baseUrl: 'https://synthetic.invalid/v1',
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body))
          const feature: string = body.response_format?.json_schema?.name ?? body.tools?.[0]?.function?.name
          modelCalls.push({ feature })
          const input = JSON.parse(body.messages[1].content) as { guidelines?: Array<{ id: string }> }
          const fallback = feature === 'inpatient_drg_recommendation'
            ? {
                conclusions: [
                  {
                    applicability: 'conditional',
                    citations: [{ evidenceId: input.guidelines![0]!.id, quote: pciParagraphs[0]! }],
                    kind: 'stent-category',
                    text: '已提出PCI计划，可核对DES相对BMS的类别依据；部分风险资料尚待补全。',
                  },
                  {
                    applicability: 'conditional',
                    citations: [{ evidenceId: input.guidelines![1]!.id, quote: pciParagraphs[1]! }],
                    kind: 'imaging-guidance',
                    text: 'IVUS可用于左主干或复杂支架指导；OCT作为替代保留左主干开口限制。',
                  },
                  {
                    applicability: 'conditional',
                    citations: [{ evidenceId: input.guidelines![2]!.id, quote: pciParagraphs[2]! }],
                    kind: 'measurement-requirements',
                    text: '需区分近远端参考管径及管腔、EEM和斑块测量。',
                  },
                ],
              }
            : {
                conclusions: ['stent-category', 'imaging-guidance', 'measurement-requirements'].map(kind => ({
                  conditionsPreserved: true,
                  kind,
                  noInventedMeasurements: true,
                  noProductOrQuantity: true,
                  populationPreserved: true,
                  reason: '合成独立核验通过',
                  strengthPreserved: true,
                  supported: true,
                })),
              }
          return Response.json({
            choices: [{ message: { content: JSON.stringify(fallback) } }],
            id: `syn-guideline-${randomUUID()}`,
            model: 'synthetic-guideline-model',
            usage: { completion_tokens: 20, prompt_tokens: 100, total_tokens: 120 },
          })
        },
      })
    }

    if (!options.skipSyntheticPack) {
      prepared.options.diseasePackDirs = [SYNTHETIC_PACK_DIR]
      prepared.options.registeredClinicianReviewers = [{
        licenseVerified: true,
        nameZh: '合成测试审核人',
        reviewerId: 'reviewer-syn-cardio-01',
        specialty: 'cardiology',
      }]
    }
    if (options.withOverlay !== undefined) {
      prepared.options.hospitalOverlays = [options.withOverlay]
    }

    const fixture = await createPciPaymentDrgFixture(prepared)
    cleanups.push(() => fixture.runtime.close())
    if (!options.skipSyntheticPack) await installAndEnableFixturePack(fixture.runtime, await fixture.login('admin'), SYNTHETIC_PACK_DIR)
    return { fixture, modelCalls, prepared }
  }

  async function adoptSuggestion(fixture: PciPaymentDrgFixture, path: string, packId: string, role: 'doctor' | 'inpatient-doctor' = 'inpatient-doctor') {
    const bundle = await fixture.read(role, `${path}/disease-packs`, diseasePackRuntimeBundleSchema)
    const suggested = bundle.packs.find(pack => pack.packId === packId)!
    expect(suggested).toMatchObject({ bindingStatus: 'suggested', currentStageId: null, allowedTools: [], activationStatus: 'inactive' })
    const adopted = await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request(role, `${path}/disease-packs/${packId}/toggle`, {
      expectedVersion: suggested.manualOverrideVersion, overrideMode: 'enabled', note: '合成责任医生确认',
    }))
    expect(adopted.data.bindingStatus).toBe('adopted')
    return adopted.data.manualOverrideVersion
  }

  async function startOutpatientVisitForDoctor(fixture: PciPaymentDrgFixture, chiefComplaint = '合成常规复诊') {
    const patient = (await parsePciResponse(
      createPatientResponseSchema,
      await fixture.request('registrar', '/api/his/v1/patients', {
        birthDate: '1966-05-20',
        gender: 'male',
        identifier: `SYN-DSAP-${randomUUID()}`,
        name: '合成专病验证患者',
      }, randomUUID(), {}),
    )).data.patient
    const catalog = await fixture.read('registrar', '/api/his/v1/catalogs/registration', registrationCatalogSchema)
    const generalDepartment = catalog.departments.find(item => item.id === 'department-general-medicine')
    const generalLocation = catalog.locations.find(item => item.id === 'location-outpatient')
    expect(generalDepartment).toBeDefined()
    expect(generalLocation).toBeDefined()
    const registered = (await parsePciResponse(
      registrationResponseSchema,
      await fixture.request('registrar', '/api/his/v1/registrations/actions/register', {
        departmentId: generalDepartment!.id,
        locationId: generalLocation!.id,
        patientId: patient.id,
        visitDate: catalog.virtualDate,
        visitTypeId: catalog.visitTypes[0]!.id,
      }, randomUUID(), {
        [`Patient/${patient.id}`]: patient.versionId,
      }),
    )).data
    const triaged = await parsePciResponse(
      triageResponseSchema,
      await fixture.request('triage', `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`, {
        acuityCode: 'level-2',
        bloodPressure: { diastolicMmHg: 78, systolicMmHg: 126 },
        chiefComplaint,
        heightCm: 170,
        oxygenSaturationPct: 98,
        pulseBpm: 76,
        respirationBpm: 18,
        temperatureC: 36.6,
        weightKg: 70,
      }, randomUUID(), {
        [`Encounter/${registered.encounterId}`]: '1',
        [`Task/${registered.queueTaskId}`]: '1',
      }),
    )
    await parsePciResponse(
      startVisitResponseSchema,
      await fixture.request('doctor', `/api/his/v1/encounters/${registered.encounterId}/actions/start-first-visit`, {}, randomUUID(), {
        [`Encounter/${registered.encounterId}`]: triaged.data.encounterVersion,
        [`Task/${triaged.data.doctorTaskId}`]: '1',
      }),
    )
    const queue = await fixture.read('doctor', '/api/his/v1/doctor/queue', doctorQueueSchema)
    const item = queue.items.find(row => row.encounterId === registered.encounterId)!
    const detail = await fixture.read('doctor', `/api/his/v1/doctor/cases/${item.caseId}`, doctorCaseDetailSchema)
    return { caseId: item.caseId, detail, encounterId: registered.encounterId, patientId: registered.patientId }
  }

  function currentEpoch(fixture: PciPaymentDrgFixture): string {
    const row = fixture.runtime.database.driver.prepare(`
      SELECT epoch FROM scenario_run
      WHERE workspace_id = 'workspace-demo' AND status = 'active'
      ORDER BY started_at DESC LIMIT 1
    `).get() as { epoch: string } | undefined
    return row?.epoch ?? 'epoch-1'
  }

  function currentVirtualTime(fixture: PciPaymentDrgFixture): string {
    const epoch = currentEpoch(fixture)
    const row = fixture.runtime.database.driver.prepare(`
      SELECT virtual_time FROM scenario_epoch_state
      WHERE workspace_id = 'workspace-demo' AND epoch = ?
    `).get(epoch) as { virtual_time: string } | undefined
    return row?.virtual_time ?? '2026-08-24T09:00:00+08:00'
  }

  function insertLocalObservation(
    fixture: PciPaymentDrgFixture,
    input: {
      patientId: string
      encounterId: string
      id?: string
      code: string
      display: string
      value: number
      unit: string
      effectiveAt?: string
      issuedAt?: string
      categoryCode?: string
    },
  ) {
    const id = input.id ?? `obs-${randomUUID()}`
    const timestamp = input.effectiveAt ?? currentVirtualTime(fixture)
    fixture.runtime.fhir.create({ epoch: currentEpoch(fixture), workspaceId: 'workspace-demo' }, {
      category: [{ coding: [{ code: input.categoryCode ?? 'laboratory', system: 'http://terminology.hl7.org/CodeSystem/observation-category' }] }],
      code: { coding: [{ code: input.code, display: input.display, system: 'http://loinc.org' }], text: input.display },
      effectiveDateTime: timestamp,
      encounter: { reference: `Encounter/${input.encounterId}` },
      id,
      issued: input.issuedAt ?? timestamp,
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: `Patient/${input.patientId}` },
      valueQuantity: { code: input.unit, system: 'http://unitsofmeasure.org', unit: input.unit, value: input.value },
    })
    return id
  }

  it('医院停用病例已锁定的首包后仍按字母序选择主包', async () => {
    const { fixture } = await setupRuntimeWithSyntheticPack()
    const { caseId, patientId } = await startOutpatientVisitForDoctor(fixture)
    const { runtime } = fixture
    const cookie = await fixture.login('doctor')
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
    for (const packId of ['coronary-cad', 'synthetic-test-syndrome']) {
      await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request('doctor', `/api/his/v1/outpatient/cases/${caseId}/disease-packs/${packId}/toggle`, { expectedVersion: 0, overrideMode: 'enabled' }, randomUUID()))
    }
    const summary = () => runtime.diseasePacks.activeRuntimeSummaryForSubject(actor, { id: caseId, kind: 'outpatient', patientId }, currentVirtualTime(fixture))
    const before = summary()
    expect(before.primaryPack?.packId).toBe('coronary-cad')
    expect(before.sourcePacks.map(row => row.packId)).toContain('synthetic-test-syndrome')
    const admin = await fixture.login('admin')
    const session = await runtime.identity.resolveSessionContext(new Headers({ cookie: admin }))
    const disabled = await runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', {
      method: 'POST', headers: { cookie: admin, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! },
      body: JSON.stringify({ scope: { kind: 'hospital' }, expectedRevision: 1 }),
    })
    expect(disabled.status, await disabled.text()).toBe(200)
    expect(summary()).toMatchObject({ primaryPack: before.primaryPack, sourcePacks: before.sourcePacks })
  })

  it.each([['outpatient', false], ['inpatient', false], ['outpatient', true]] as const)('%s 旧覆盖切换后拒绝另一页面同版本写入并重放首次回执，已有新选择：%s', async (kind, newer) => {
    const { fixture } = await setupRuntimeWithSyntheticPack()
    const subject = kind === 'outpatient' ? await startOutpatientVisitForDoctor(fixture) : await fixture.preparePciAdmission([])
    const id = 'caseId' in subject ? subject.caseId : subject.admissionId
    const path = 'caseId' in subject ? `/api/his/v1/outpatient/cases/${id}` : subject.path
    const role = kind === 'outpatient' ? 'doctor' : 'inpatient-doctor'
    const driver = fixture.runtime.database.driver
    const originalKey = randomUUID()
    driver.prepare("DELETE FROM patient_pack_binding WHERE subject_id=? AND source_kind='trigger-suggestion'").run(id)
    const { actor } = await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie: await fixture.login(role) }))
    driver.exec("DELETE FROM runtime_metadata WHERE key='clinical-evidence.subject-conversion.v1'")
    if (!driver.prepare("SELECT 1 FROM sqlite_schema WHERE name='disease_pack_exit_state'").get()) {
      for (const file of ['0127_disease-pack-runtime.sql', '0130_pack-exit-state.sql']) {
        driver.exec((await readFile(new URL(`../drizzle/${file}`, import.meta.url), 'utf8')).split('CREATE TABLE disease_pack_stage_audit')[0]!)
      }
    }
    const original = enableLegacyPack(fixture.runtime.database, fixture.runtime.commands, actor, { kind, id, key: originalKey, expectedVersion: 0 })
    const togglePath = `${path}/disease-packs/coronary-cad/toggle`
    const enable = { expectedVersion: 0, overrideMode: 'enabled' }
    if (newer) {
      await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request(role, togglePath, enable, randomUUID()))
      const disabled = await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request(role, togglePath, { expectedVersion: 1, overrideMode: 'disabled', note: '新选择' }))
      expect(disabled.data.manualOverrideVersion).toBe(2)
    }
    await fixture.restart()
    expect(await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request(role, togglePath, enable, originalKey))).toEqual(original)
    expect(fixture.runtime.database.driver.prepare("SELECT name FROM sqlite_schema WHERE name IN ('disease_pack_activation_override','disease_pack_exit_state')").all()).toEqual([])
    const readPack = async () => (await fixture.read(role, `${path}/disease-packs`, diseasePackRuntimeBundleSchema)).packs.find(pack => pack.packId === 'coronary-cad')!
    const first = await readPack()
    const second = await readPack()
    if (newer) {
      expect(first).toMatchObject({ manualOverrideVersion: 3, bindingStatus: 'disabled', manualOverrideNote: '新选择', version: original.data.version })
      expect(second).toEqual(first)
      expect(fixture.runtime.database.driver.prepare(`SELECT json_extract(legacy_provenance_json,'$.override.override_mode') AS mode FROM patient_pack_binding WHERE subject_id=?`).get(id)).toEqual({ mode: 'enabled' })
      return
    }
    expect(first).toMatchObject({ manualOverrideVersion: 1, bindingStatus: 'adopted', version: original.data.version })
    expect(second.manualOverrideVersion).toBe(1)
    const key = randomUUID()
    const disable = () => fixture.request(role, togglePath, { expectedVersion: first.manualOverrideVersion, overrideMode: 'disabled' }, key)
    const receipt = await parsePciResponse(diseasePackToggleResponseSchema, await disable())
    const stale = await fixture.request(role, togglePath, { expectedVersion: second.manualOverrideVersion, overrideMode: 'auto' }, randomUUID())
    expect(stale.status).toBe(409)
    expect(apiErrorSchema.parse(await stale.json()).error.code).toBe('PACK_BINDING_REV_CONFLICT')
    expect(receipt.data).toMatchObject({ manualOverrideVersion: 2, bindingStatus: 'disabled' })
    expect(await readPack()).toMatchObject({ manualOverrideVersion: 2, bindingStatus: 'disabled' })
    const next = await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request(role, togglePath, {
      expectedVersion: receipt.data.manualOverrideVersion, overrideMode: 'auto',
    }))
    expect(next.data).toMatchObject({ manualOverrideVersion: 3, bindingStatus: 'suggested' })
    expect(await parsePciResponse(diseasePackToggleResponseSchema, await disable())).toEqual(receipt)
    expect(await readPack()).toMatchObject({ manualOverrideVersion: 3, bindingStatus: 'suggested' })
  })

  it.each(['outpatient', 'inpatient'] as const)('规范化并重放 %s 已提交的旧版 LDL 专病包启停回执', async (kind) => {
    const { fixture } = await setupRuntimeWithSyntheticPack()
    const subject = kind === 'outpatient'
      ? await startOutpatientVisitForDoctor(fixture)
      : await fixture.preparePciAdmission([])
    const encounterId = 'encounterId' in subject ? subject.encounterId : subject.admissionId
    const path = 'caseId' in subject
      ? `/api/his/v1/outpatient/cases/${subject.caseId}`
      : subject.path
    const role = kind === 'outpatient' ? 'doctor' : 'inpatient-doctor'
    const now = Date.parse(currentVirtualTime(fixture))
    const baselineMeasuredAt = new Date(now - 2 * 86_400_000).toISOString()
    const latestMeasuredAt = new Date(now - 86_400_000).toISOString()
    const baselineFactId = insertLocalObservation(fixture, {
      code: '13457-7', display: 'LDL-C', effectiveAt: baselineMeasuredAt,
      encounterId, patientId: subject.patientId, unit: 'mmol/L', value: 3.6,
    })
    const latestFactId = insertLocalObservation(fixture, {
      code: '13457-7', display: 'LDL-C', effectiveAt: latestMeasuredAt,
      encounterId, patientId: subject.patientId, unit: 'mmol/L', value: 1.25,
    })
    const togglePath = `${path}/disease-packs/coronary-cad/toggle`
    const key = randomUUID()
    const before = await fixture.read(role, `${path}/disease-packs`, diseasePackRuntimeBundleSchema)
    const body = { expectedVersion: before.packs.find(pack => pack.packId === 'coronary-cad')!.manualOverrideVersion, overrideMode: 'enabled' }
    const committed = await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request(role, togglePath, body, key))
    expect(committed.data.manualOverrideVersion).toBe(body.expectedVersion + 1)
    expect(committed.data).not.toHaveProperty('followUpLdlSummary')
    const legacySummary = {
      atGoal: true, baselineFactId, baselineLdlMmolL: 3.6, baselineMeasuredAt,
      comparisonTextZh: 'LDL-C 从 3.6 降至 1.25 mmol/L', deltaMmolL: -2.35,
      latestFactId, latestLdlMmolL: 1.25, latestMeasuredAt, targetLdlMmolL: 1.4,
    }
    const { bindingStatus: _status, bindingSource: _source, ...legacyData } = committed.data
    const subjectId = 'caseId' in subject ? subject.caseId : subject.admissionId
    const legacyReceipt = {
      ...committed, data: legacyData,
      effects: [{ kind: 'created', reference: `DiseasePackActivation/${kind}:${subjectId}:coronary-cad`, versionId: '1' }],
    }
    const legacyResponse = { ...legacyReceipt, data: { ...legacyData, followUpLdlSummary: legacySummary } }
    const persisted = JSON.stringify(legacyResponse)
    const updateReceipt = fixture.runtime.database.driver.prepare(`
      UPDATE command_receipt SET response_json = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = ? AND idempotency_key = ? AND status = 'completed'
    `)
    expect(updateReceipt.run(persisted, currentEpoch(fixture), key).changes).toBe(1)
    const changed = await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request(role, togglePath, {
      expectedVersion: committed.data.manualOverrideVersion, overrideMode: 'disabled',
    }))
    expect(changed.data.manualOverrideVersion).toBe(body.expectedVersion + 2)
    await fixture.restart()

    const replay = await fixture.request(role, togglePath, body, key)
    expect(replay.status).toBe(200)
    expect(diseasePackToggleResponseSchema.parse(await replay.json())).toEqual(legacyReceipt)
    const current = await fixture.read(role, `${path}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(current.packs.find(pack => pack.packId === 'coronary-cad')).toMatchObject({
      manualOverride: 'disabled', manualOverrideVersion: body.expectedVersion + 2,
    })
    const stored = fixture.runtime.database.driver.prepare(`
      SELECT response_json FROM command_receipt WHERE workspace_id = 'workspace-demo' AND epoch = ? AND idempotency_key = ?
    `).get(currentEpoch(fixture), key)
    expect(stored).toEqual({ response_json: persisted })

    const replaceReceipt = (data: unknown) => fixture.runtime.database.driver.prepare(`
      UPDATE command_receipt SET response_json = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = ? AND idempotency_key = ?
    `).run(JSON.stringify({ ...legacyReceipt, data }), currentEpoch(fixture), key)
    for (const followUpLdlSummary of [null, { ...legacySummary, comparisonTextZh: '旧'.repeat(1000) }]) {
      replaceReceipt({ ...legacyData, followUpLdlSummary })
      const nullableReplay = await fixture.request(role, togglePath, body, key)
      expect(nullableReplay.status).toBe(200)
      expect(diseasePackToggleResponseSchema.parse(await nullableReplay.json())).toEqual(legacyReceipt)
    }
    for (const data of [
      { ...legacyResponse.data, followUpLdlSummary: { ...legacySummary, atGoal: 'true' } },
      { ...legacyResponse.data, followUpLdlSummary: { ...legacySummary, unexpected: true } },
      { ...legacyResponse.data, unexpected: true },
    ]) {
      replaceReceipt(data)
      const rejected = await fixture.request(role, togglePath, body, key)
      expect(rejected.status).toBe(400)
      expect(apiErrorSchema.parse(await rejected.json()).error.code).toBe('INVALID_INPUT')
    }
  })

  it('accepts open slugs in contracts, validates unregistered topics/templates cleanly (404), and rejects executable pack files', async () => {
    expect(guidelineTopicIdSchema.parse('synthetic-custom-topic-01')).toBe('synthetic-custom-topic-01')
    expect(orderSetTemplateIdSchema.parse('synthetic-custom-orderset-01')).toBe('synthetic-custom-orderset-01')

    const { fixture } = await setupRuntimeWithSyntheticPack()
    const visit = await startOutpatientVisitForDoctor(fixture)

    // Unregistered topicId or templateId must fail cleanly with 404 (not 500!)
    const badTopic = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/guideline-topics?topicId=synthetic-unregistered-topic`,
    )
    expect(badTopic.status).toBe(404)
    expect(apiErrorSchema.parse(await badTopic.json()).error.code).toBe('GUIDELINE_TOPIC_NOT_FOUND')

    const badTemplate = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/order-set-drafts?templateId=synthetic-unregistered-template`,
    )
    expect(badTemplate.status).toBe(404)
    expect(apiErrorSchema.parse(await badTemplate.json()).error.code).toBe('ORDER_SET_TEMPLATE_NOT_FOUND')

    // Catalog lists both built-in coronary draft & dynamically loaded pure-JSON pack with verified SHA-256
    const catalog = await fixture.read('doctor', '/api/his/v1/catalogs/disease-packs', diseasePackCatalogListSchema)
    expect(catalog.items.map(i => i.id)).toEqual(expect.arrayContaining(['coronary-cad', 'synthetic-test-syndrome']))
    expect(catalog.items.find(i => i.id === 'synthetic-test-syndrome')?.status).toBe('active')

    // Reject directory containing an undeclared script file outside operators/
    const dirtyDir = await mkdtemp(join(tmpdir(), 'clinmesh-dirty-pack-'))
    cleanups.push(() => rm(dirtyDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, dirtyDir, { recursive: true })
    await writeFile(join(dirtyDir, 'hook.ts'), 'export function inject() { return 1 }\n')

    const registry = new DiseasePackRegistry({ includeBuiltinDraftPacks: false })
    expect(() => registry.loadDirectory(dirtyDir)).toThrow(DiseasePackValidationError)
    try {
      registry.loadDirectory(dirtyDir)
    } catch (error) {
      expect((error as DiseasePackValidationError).code).toBe('PACK_ARCHIVE_REJECTED')
    }

    // Unconditional checksum verification must reject a tampered data file whose checksum no longer matches checksums.json
    const tamperedDir = await mkdtemp(join(tmpdir(), 'clinmesh-tampered-pack-'))
    cleanups.push(() => rm(tamperedDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, tamperedDir, { recursive: true })
    const tamperedTriggersPath = join(tamperedDir, 'data', 'triggers.json')
    const triggersJson = JSON.parse(await readFile(tamperedTriggersPath, 'utf8')) as Record<string, unknown>
    await writeFile(tamperedTriggersPath, `${JSON.stringify({ ...triggersJson }, null, 4)}\n`)
    try {
      new DiseasePackRegistry({ includeBuiltinDraftPacks: false, packDirs: [tamperedDir] })
      expect.unreachable('should reject tampered pack checksum')
    } catch (error) {
      expect(error).toBeInstanceOf(DiseasePackValidationError)
      expect((error as DiseasePackValidationError).code).toBe('PACK_SIGNATURE_INVALID')
    }
  })

  it('applies 3-layer overlay localization & safety tightening, rejects overlay weakening', async () => {
    const { fixture } = await setupRuntimeWithSyntheticPack({
      withOverlay: {
        hospitalId: 'hospital-alpha',
        localizations: {
          catalogBindings: { 'CAT-CREAT-01': 'LOCAL-CREAT-99' },
          codingMappings: { 'SYN-DX-01': 'I25.103' },
        },
        packId: 'synthetic-test-syndrome',
        safetyAdjustments: {
          examPassThreshold: 1,
          forbiddenActionAdditions: ['hospital-forbidden-export'],
          validityOverrides: [{ itemCode: '2160-0', maxValidityDays: 7 }],
        },
        version: '1.0.0',
      },
    })
    const visit = await startOutpatientVisitForDoctor(fixture)
    const packs = await fixture.read(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs`,
      diseasePackRuntimeBundleSchema,
    )
    const synPack = packs.packs.find(p => p.packId === 'synthetic-test-syndrome')!
    expect(synPack.localizations.catalogBindings).toEqual({ 'CAT-CREAT-01': 'LOCAL-CREAT-99' })
    expect(synPack.forbiddenActions).toContain('hospital-forbidden-export')
    expect(synPack.forbiddenActions).toEqual(expect.arrayContaining([
      'auto-prescribe-medication',
      'sign-clinical-document',
      'autonomous-treatment-decision',
    ]))

    expect(() => fixture.runtime.diseasePacks.registry.applyHospitalOverlay({
      hospitalId: 'hospital-alpha',
      packId: 'synthetic-test-syndrome',
      safetyAdjustments: { examPassThreshold: 0.9 },
    })).toThrow(DiseasePackValidationError)

    // Attempting to apply an overlay that relaxes validityDays or removes red lines must reject cleanly
    expect(() => fixture.runtime.diseasePacks.registry.applyHospitalOverlay({
      hospitalId: 'hospital-alpha',
      packId: 'synthetic-test-syndrome',
      safetyAdjustments: { validityOverrides: [{ itemCode: '2160-0', maxValidityDays: 21 }] },
    })).toThrow(DiseasePackValidationError)
  })

  it('evaluates trigger activation, cross-encounter sequence stage transition, toggle persistence & restart durability', async () => {
    const { fixture } = await setupRuntimeWithSyntheticPack()
    const stay = await fixture.preparePciAdmission([])

    const adoptedRevision = await adoptSuggestion(fixture, stay.path, 'synthetic-test-syndrome')
    const initial = await fixture.read('inpatient-doctor', `${stay.path}/disease-packs`, diseasePackRuntimeBundleSchema)
    const synInitial = initial.packs.find(p => p.packId === 'synthetic-test-syndrome')!
    expect(synInitial.activationStatus).toBe('active')
    expect(synInitial.currentStageId).toBe('baseline-assessment')

    // Inject creatinine on the SAME encounter -> sequence trigger with requireDistinctEncounters must NOT advance stage
    insertLocalObservation(fixture, {
      code: '2160-0',
      display: '血清肌酐',
      encounterId: stay.admissionId,
      patientId: stay.patientId,
      unit: 'umol/L',
      value: 92,
    })
    const sameEnc = await fixture.read('inpatient-doctor', `${stay.path}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(sameEnc.packs.find(p => p.packId === 'synthetic-test-syndrome')?.currentStageId).toBe('baseline-assessment')

    // Inject creatinine on a DISTINCT prior/followup Encounter within maxGapDays -> stage advances to cross-encounter-followup
    const secondEncId = `enc-followup-${randomUUID()}`
    fixture.runtime.fhir.create({ epoch: currentEpoch(fixture), workspaceId: 'workspace-demo' }, {
      id: secondEncId,
      resourceType: 'Encounter',
      status: 'completed',
      subject: { reference: `Patient/${stay.patientId}` },
    })
    insertLocalObservation(fixture, {
      code: '2160-0',
      display: '血清肌酐',
      encounterId: secondEncId,
      patientId: stay.patientId,
      unit: 'umol/L',
      value: 95,
    })
    const distinctEnc = await fixture.read('inpatient-doctor', `${stay.path}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(distinctEnc.packs.find(p => p.packId === 'synthetic-test-syndrome')?.currentStageId).toBe('cross-encounter-followup')

    // Toggle disabled with Command + idempotency + expectedVersion, restart runtime, verify persisted + stage audit written
    const toggleKey = randomUUID()
    const disabledRes = await fixture.request(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/toggle`,
      { expectedVersion: adoptedRevision, note: '临床人工关闭核对', overrideMode: 'disabled' },
      toggleKey,
    )
    expect(disabledRes.status).toBe(200)
    const disabledParsed = diseasePackToggleResponseSchema.parse(await disabledRes.json())
    expect(disabledParsed.data.activationStatus).toBe('inactive')
    expect(disabledParsed.data.manualOverride).toBe('disabled')
    expect(disabledParsed.data.manualOverrideNote).toBe('临床人工关闭核对')
    expect(disabledParsed.data.manualOverrideVersion).toBe(adoptedRevision + 1)

    const bundleWhileDisabled = await fixture.read('inpatient-doctor', `${stay.path}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(bundleWhileDisabled.packs.find(p => p.packId === 'synthetic-test-syndrome')?.manualOverrideNote).toBe('临床人工关闭核对')

    // Nurse & medical-records can read inpatient disease packs (200) but cannot toggle (403)
    const nurseBundle = await fixture.read('ward-nurse', `${stay.path}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(nurseBundle.packs.some(p => p.packId === 'synthetic-test-syndrome')).toBe(true)
    const nurseToggle = await fixture.request(
      'ward-nurse',
      `${stay.path}/disease-packs/synthetic-test-syndrome/toggle`,
      { expectedVersion: 1, overrideMode: 'auto' },
    )
    expect(nurseToggle.status).toBe(403)

    const mrBundle = await fixture.read('medical-records', `${stay.path}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(mrBundle.packs.some(p => p.packId === 'synthetic-test-syndrome')).toBe(true)
    const mrToggle = await fixture.request(
      'medical-records',
      `${stay.path}/disease-packs/synthetic-test-syndrome/toggle`,
      { expectedVersion: 1, overrideMode: 'auto' },
    )
    expect(mrToggle.status).toBe(403)

    // Same-key replay succeeds cleanly without re-executing
    const replayRes = await fixture.request(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/toggle`,
      { expectedVersion: adoptedRevision, note: '临床人工关闭核对', overrideMode: 'disabled' },
      toggleKey,
    )
    expect(replayRes.status).toBe(200)
    expect(diseasePackToggleResponseSchema.parse(await replayRes.json()).data.manualOverrideVersion).toBe(adoptedRevision + 1)

    const enabledRes = await fixture.request(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/toggle`,
      { expectedVersion: adoptedRevision + 1, overrideMode: 'enabled' },
    )
    expect(enabledRes.status).toBe(200)
    const enabledParsed = diseasePackToggleResponseSchema.parse(await enabledRes.json())
    expect(enabledParsed.data.activationStatus).toBe('active')
    expect(enabledParsed.data.manualOverrideNote).toBeUndefined()

    // Stale expectedVersion fails 409
    const staleRes = await fixture.request(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/toggle`,
      { expectedVersion: 1, overrideMode: 'disabled' },
    )
    expect(staleRes.status).toBe(409)
    expect(apiErrorSchema.parse(await staleRes.json()).error.code).toBe('PACK_BINDING_REV_CONFLICT')

    await fixture.restart()
    const afterRestart = await fixture.read('inpatient-doctor', `${stay.path}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(afterRestart.packs.find(p => p.packId === 'synthetic-test-syndrome')?.manualOverride).toBe('enabled')
    expect(afterRestart.packs.find(p => p.packId === 'synthetic-test-syndrome')?.manualOverrideNote).toBeUndefined()
    expect(afterRestart.packs.find(p => p.packId === 'synthetic-test-syndrome')?.manualOverrideVersion).toBe(adoptedRevision + 2)

    // Restore auto clears manual choice, keeps the lock and advances its revision.
    const autoRes = await fixture.request(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/toggle`,
      { expectedVersion: adoptedRevision + 2, overrideMode: 'auto' },
    )
    expect(autoRes.status).toBe(200)
    const autoParsed = diseasePackToggleResponseSchema.parse(await autoRes.json())
    expect(autoParsed.data.manualOverride).toBeNull()
    expect(autoParsed.data.manualOverrideNote).toBeUndefined()
    expect(autoParsed.data.manualOverrideVersion).toBe(adoptedRevision + 3)
    expect(autoParsed.data.bindingStatus).toBe('suggested')
    expect(autoParsed.data.activationStatus).toBe('inactive')
    expect(autoParsed.data.activationReason).toBe('trigger-matched')

    const auditCount = fixture.runtime.database.driver.prepare(`
      SELECT COUNT(*) AS cnt FROM disease_pack_stage_audit
      WHERE subject_kind = 'inpatient' AND subject_id = ? AND pack_id = 'synthetic-test-syndrome'
    `).get(stay.admissionId) as { cnt: number }
    expect(auditCount.cnt).toBeGreaterThanOrEqual(1)
  })

  it('enforces PCI pre-op creatinine red-line refusal, pre-LLM automatic block, suspicious rejection, smoking annotation & task-scoped filtering', async () => {
    const { fixture, modelCalls } = await setupRuntimeWithSyntheticPack({ withGuidelineCorpus: true })
    const stay = await fixture.preparePciAdmission([])
    await adoptSuggestion(fixture, stay.path, 'synthetic-test-syndrome')

    // 1. Missing creatinine -> readiness returns missing-critical with 0 model calls
    const initialReadiness = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/tasks/pci-preop-guideline-advice/readiness`,
      diseasePackTaskReadinessResultSchema,
    )
    expect(initialReadiness.status).toBe('missing-critical')
    expect(initialReadiness.canProceed).toBe(false)
    expect(initialReadiness.missingCriticalItems[0]?.labelZh).toBe('血清肌酐 / eGFR')

    await fixture.runtime.dispatchPending()
    expect(modelCalls).toHaveLength(0)

    const initialFacts = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/tasks/pci-preop-guideline-advice/facts`,
      diseasePackTaskFactsResponseSchema,
    )
    expect(initialFacts.readiness.status).toBe('missing-critical')
    expect(modelCalls).toHaveLength(0)

    // 2. Suspicious out-of-range creatinine MUST NOT satisfy critical requirement!
    insertLocalObservation(fixture, {
      code: '2160-0',
      display: '血清肌酐',
      encounterId: stay.admissionId,
      patientId: stay.patientId,
      unit: 'umol/L',
      value: 999999,
    })
    const suspiciousReadiness = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/tasks/pci-preop-guideline-advice/readiness`,
      diseasePackTaskReadinessResultSchema,
    )
    expect(suspiciousReadiness.status).toBe('missing-critical')
    expect(suspiciousReadiness.canProceed).toBe(false)
    expect(suspiciousReadiness.missingCriticalItems[0]?.ineligibleReasons).toContain('suspicious:out-of-plausible-range')

    // 3. Valid creatinine + 60 unrelated labs, NO smoking status -> missing-secondary with annotation '缺吸烟状态' + filtered facts
    insertLocalObservation(fixture, {
      code: '2160-0',
      display: '血清肌酐',
      encounterId: stay.admissionId,
      patientId: stay.patientId,
      unit: 'umol/L',
      value: 96,
    })
    for (let i = 0; i < 60; i++) {
      insertLocalObservation(fixture, {
        code: `UNREL-${i}`,
        display: `无关实验室项目 ${i}`,
        encounterId: stay.admissionId,
        patientId: stay.patientId,
        unit: 'U/L',
        value: 20 + i,
      })
    }

    const secondaryReadiness = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/tasks/pci-preop-guideline-advice/readiness`,
      diseasePackTaskReadinessResultSchema,
    )
    expect(secondaryReadiness.status).toBe('missing-secondary')
    expect(secondaryReadiness.canProceed).toBe(true)
    expect(secondaryReadiness.annotations).toEqual(['缺吸烟状态'])

    // Task-scoped ledger filtering excludes all 60 unrelated UNREL-* labs!
    const scopedFacts = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/tasks/pci-preop-guideline-advice/facts`,
      diseasePackTaskFactsResponseSchema,
    )
    expect(scopedFacts.declaredItemCodes).toEqual(expect.arrayContaining(['2160-0', 'smoking-status']))
    expect(scopedFacts.readiness.annotations).toEqual(['缺吸烟状态'])
    expect(scopedFacts.ledger.facts.every(f => !f.itemCode.code.startsWith('UNREL-'))).toBe(true)
    expect(scopedFacts.ledger.facts.some(f => f.itemCode.code === '2160-0')).toBe(true)
    expect(scopedFacts.ledger.summary.totalFacts).toBe(scopedFacts.ledger.facts.length)
    expect(scopedFacts.ledger.summary.totalFacts).toBeLessThan(15)

    // Followup-review scope includes LDL-C, BP, discharge-time & active meds, strictly excludes creatinine & 60 UNREL-* labs!
    insertLocalObservation(fixture, {
      code: '13457-7',
      display: '低密度脂蛋白胆固醇 (LDL-C)',
      encounterId: stay.admissionId,
      patientId: stay.patientId,
      unit: 'mmol/L',
      value: 2.1,
    })
    insertLocalObservation(fixture, {
      categoryCode: 'vital-signs',
      code: '8480-6',
      display: '收缩压',
      encounterId: stay.admissionId,
      patientId: stay.patientId,
      unit: 'mmHg',
      value: 124,
    })
    insertLocalObservation(fixture, {
      categoryCode: 'vital-signs',
      code: '8462-4',
      display: '舒张压',
      encounterId: stay.admissionId,
      patientId: stay.patientId,
      unit: 'mmHg',
      value: 76,
    })
    fixture.runtime.fhir.create({ epoch: currentEpoch(fixture), workspaceId: 'workspace-demo' }, {
      code: { coding: [{ code: 'discharge-time', display: '出院时间' }] },
      effectiveDateTime: currentVirtualTime(fixture),
      encounter: { reference: `Encounter/${stay.admissionId}` },
      id: `obs-discharge-${randomUUID()}`,
      issued: currentVirtualTime(fixture),
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: `Patient/${stay.patientId}` },
      valueString: currentVirtualTime(fixture),
    })
    fixture.runtime.fhir.create({ epoch: currentEpoch(fixture), workspaceId: 'workspace-demo' }, {
      authoredOn: currentVirtualTime(fixture),
      id: `med-followup-${randomUUID()}`,
      intent: 'order',
      medicationCodeableConcept: { coding: [{ code: 'atorvastatin', display: '阿托伐他汀' }] },
      resourceType: 'MedicationRequest',
      status: 'active',
      subject: { reference: `Patient/${stay.patientId}` },
    })

    const followupFacts = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/tasks/followup-review/facts`,
      diseasePackTaskFactsResponseSchema,
    )
    expect(followupFacts.declaredItemCodes).toEqual(expect.arrayContaining(['13457-7', '8480-6', '8462-4', 'discharge-time']))
    expect(followupFacts.ledger.facts.map(f => f.itemCode.code)).toEqual(
      expect.arrayContaining(['13457-7', '8480-6', '8462-4', 'discharge-time', 'atorvastatin']),
    )
    expect(followupFacts.ledger.facts.some(f => f.itemCode.code === '2160-0')).toBe(false)
    expect(followupFacts.ledger.facts.some(f => f.itemCode.code.startsWith('UNREL-'))).toBe(false)
    expect(followupFacts.ledger.facts.some(f => f.category === 'diagnosis')).toBe(false)

    // 4. Record smoking-status -> ready!
    const clinicalAfterLabs = await fixture.read('inpatient-doctor', `${stay.path}/clinical`, inpatientFullClinicalSchema)
    const riskRes = await fixture.runtime.app.request(`http://localhost${stay.path}/risk-assessment`, {
      body: JSON.stringify({
        input: {
          encounterVersion: clinicalAfterLabs.encounterVersion,
          expectedRevision: clinicalAfterLabs.riskAssessment?.revision ?? 0,
          fields: { smokingStatus: 'never' },
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: await fixture.login('inpatient-doctor'),
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      method: 'PUT',
    })
    expect(riskRes.status).toBe(200)
    const readyNow = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/disease-packs/synthetic-test-syndrome/tasks/pci-preop-guideline-advice/readiness`,
      diseasePackTaskReadinessResultSchema,
    )
    expect(readyNow.status).toBe('ready')
    expect(readyNow.canProceed).toBe(true)
    expect(readyNow.annotations).toEqual([])
  })

  it('enforces pack toolPolicy whitelist & forbiddenActions with AuditEvent, binds DSH Agent tools, and leaks zero Case Truth', async () => {
    const { fixture } = await setupRuntimeWithSyntheticPack()
    const visit = await startOutpatientVisitForDoctor(fixture)

    // Confirm CAD/I25 diagnosis so synthetic-test-syndrome activates for outpatient case
    const catalog = await fixture.read('doctor', '/api/his/v1/catalogs/clinical', clinicalCatalogSchema)
    const cadDx = catalog.diagnoses.find(d => d.code.startsWith('I25'))!
    const dxDraft = await fixture.runtime.app.request(`http://localhost/api/his/v1/encounters/${visit.encounterId}/diagnosis/draft`, {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${visit.encounterId}`]: visit.detail.encounter.versionId },
        input: { entries: [{ catalogItemId: cadDx.id, role: 'primary' }], expectedDraftVersion: 0 },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: await fixture.login('doctor'),
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      method: 'PUT',
    })
    expect(dxDraft.status).toBe(200)
    const dxDraftData = (await dxDraft.json() as { data: { draftVersion: number } }).data
    const dxConfirm = await fixture.request(
      'doctor',
      `/api/his/v1/encounters/${visit.encounterId}/diagnosis/actions/confirm`,
      { expectedDraftVersion: dxDraftData.draftVersion },
      randomUUID(),
      { [`Encounter/${visit.encounterId}`]: visit.detail.encounter.versionId },
    )
    expect(dxConfirm.status).toBe(200)
    const adoptedRevision = await adoptSuggestion(fixture, `/api/his/v1/outpatient/cases/${visit.caseId}`, 'synthetic-test-syndrome', 'doctor')

    // 1. Disallowed tool rejected with 403 DSAP_TOOL_POLICY_DENIED + AuditEvent persisted
    const deniedTool = await fixture.request(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/synthetic-test-syndrome/tools/authorize`,
      { operationId: 'outpatient.prescription.issue.propose' },
    )
    expect(deniedTool.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedTool.json()).error.code).toBe('DSAP_TOOL_POLICY_DENIED')

    // 2. Mandatory forbidden action rejected even if caller passes actionTag
    const forbiddenTool = await fixture.request(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/synthetic-test-syndrome/tools/authorize`,
      { actionTag: 'auto-prescribe-medication', operationId: 'outpatient.disease-packs.read' },
    )
    expect(forbiddenTool.status).toBe(403)
    expect(apiErrorSchema.parse(await forbiddenTool.json()).error.code).toBe('DSAP_TOOL_POLICY_DENIED')

    const deniedAudits = fixture.runtime.database.driver.prepare(`
      SELECT operation, outcome FROM audit_log
      WHERE operation = 'DSAP_TOOL_POLICY_DENIED'
    `).all() as Array<{ operation: string; outcome: string }>
    expect(deniedAudits.length).toBeGreaterThanOrEqual(2)
    expect(deniedAudits.every(row => row.outcome === 'failed')).toBe(true)

    // Verify FHIR AuditEvent projection also recorded DSAP_TOOL_POLICY_DENIED
    const auditEvents = fixture.runtime.fhir.search(
      { epoch: currentEpoch(fixture), workspaceId: 'workspace-demo' },
      'AuditEvent',
      new URLSearchParams({ _count: '100' }),
    ).resources as Array<{ code?: { coding?: Array<{ code?: string }> } }>
    expect(auditEvents.some(ev => ev.code?.coding?.some(c => c.code === 'DSAP_TOOL_POLICY_DENIED'))).toBe(true)

    // 3. Allowed tool authorized cleanly
    const allowedRes = await fixture.request(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/synthetic-test-syndrome/tools/authorize`,
      { operationId: 'outpatient.disease-packs.read' },
    )
    expect(allowedRes.status).toBe(200)
    expect(diseasePackToolAuthorizeResponseSchema.parse(await allowedRes.json()).authorized).toBe(true)

    // 4. Outpatient tool policy gateway: authorize with packId, enforce forbiddenActions & allowedTools across active packs, and block inactive pack
    const doctorCookie = await fixture.login('doctor')
    const doctorActor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor
    const readBundle = await fixture.read('doctor', `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(JSON.stringify(readBundle)).not.toMatch(/caseTruth|case_truth/i)
    expect(readBundle.packs.find(p => p.packId === 'synthetic-test-syndrome')?.activationStatus).toBe('active')

    const authCountBeforePackAuth = (fixture.runtime.database.driver.prepare(`
      SELECT COUNT(*) AS cnt FROM audit_log WHERE operation = 'DSAP_TOOL_POLICY_AUTHORIZED'
    `).get() as { cnt: number }).cnt
    const packAuthRes = await fixture.request(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/synthetic-test-syndrome/tools/authorize`,
      { operationId: 'outpatient.disease-packs.read' },
    )
    expect(packAuthRes.status, await packAuthRes.clone().text()).toBe(200)
    expect(diseasePackToolAuthorizeResponseSchema.parse(await packAuthRes.json())).toMatchObject({
      authorized: true,
      operationId: 'outpatient.disease-packs.read',
      packId: 'synthetic-test-syndrome',
    })
    const authCountAfterPackAuth = (fixture.runtime.database.driver.prepare(`
      SELECT COUNT(*) AS cnt FROM audit_log WHERE operation = 'DSAP_TOOL_POLICY_AUTHORIZED'
    `).get() as { cnt: number }).cnt
    expect(authCountAfterPackAuth).toBe(authCountBeforePackAuth + 1)

    // Calling enforceActivePacksToolPolicy WITHOUT packId still enforces active pack forbiddenActions & allowedTools whitelist (403 DSAP_TOOL_POLICY_DENIED + AuditEvent)
    let forbiddenErr: unknown
    try {
      fixture.runtime.workflow.diseasePacks.enforceActivePacksToolPolicy({
        actionTag: 'auto-prescribe-medication',
        context: doctorActor,
        operationId: 'outpatient.disease-packs.read',
        subjectId: visit.caseId,
        subjectKind: 'outpatient',
      })
    } catch (err) {
      forbiddenErr = err
    }
    expect(forbiddenErr).toBeInstanceOf(DiseasePackRuntimeError)
    expect((forbiddenErr as DiseasePackRuntimeError).code).toBe('DSAP_TOOL_POLICY_DENIED')

    // Disable coronary-cad for this check so ONLY synthetic-test-syndrome is active; calling WITHOUT packId for a tool outside its allowedTools still throws 403 DSAP_TOOL_POLICY_DENIED
    await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/coronary-cad/toggle`,
      { expectedVersion: readBundle.packs.find(pack => pack.packId === 'coronary-cad')!.manualOverrideVersion, overrideMode: 'disabled' },
    ))
    let unlistedErr: unknown
    try {
      fixture.runtime.workflow.diseasePacks.enforceActivePacksToolPolicy({
        context: doctorActor,
        operationId: 'outpatient.order-set-drafts.read',
        subjectId: visit.caseId,
        subjectKind: 'outpatient',
      })
    } catch (err) {
      unlistedErr = err
    }
    expect(unlistedErr).toBeInstanceOf(DiseasePackRuntimeError)
    expect((unlistedErr as DiseasePackRuntimeError).code).toBe('DSAP_TOOL_POLICY_DENIED')

    // Disabling synthetic pack causes gateway authorization with packId to reject 409 DSAP_PACK_INACTIVE
    const toggleOff = await fixture.request(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/synthetic-test-syndrome/toggle`,
      { expectedVersion: adoptedRevision, overrideMode: 'disabled' },
    )
    expect(toggleOff.status).toBe(200)
    const inactiveAuth = await fixture.request(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/synthetic-test-syndrome/tools/authorize`,
      { operationId: 'outpatient.disease-packs.read' },
    )
    expect(inactiveAuth.status).toBe(409)
    expect(apiErrorSchema.parse(await inactiveAuth.json()).error.code).toBe('DSAP_PACK_INACTIVE')
  })

  it('auto-activates builtin coronary-cad with 0 LLM calls and rejects a clinical toggle for an uninstalled draft', async () => {
    const unsignedDraft = {
      examSuite: {
        cases: [{ caseId: 'draft-case-1', expectedActive: true, expectedBlockedTaskIds: [], expectedStageId: 'draft-stage', titleZh: '合成草案验证' }],
        passThreshold: 0.85,
      },
      formulaRefs: [],
      inapplicablePopulations: [],
      manifest: {
        dependencies: [],
        formatVersion: 2 as const,
        id: 'synthetic-draft-pack',
        operators: [],
        packType: 'full' as const,
        platformVersionRange: '>=0.1.0 <2.0.0',
        publisher: 'clinmesh-synthetic-test',
        referenceDataDependencies: [],
        signingKeyId: null,
        specialty: 'cardiology',
        status: 'draft' as const,
        supportedTasks: ['pci-stent'],
        terminologyDependencies: [],
        titleEn: 'Synthetic Draft Pack',
        titleZh: '合成草案专病包',
        version: '1.0.0',
      },
      qualityTightenings: { examPassThreshold: 0.85, redLineRules: [], validityOverrides: [] },
      readinessTasks: [{ criticalItems: [], secondaryItems: [], taskId: 'pci-stent', titleZh: '草案核对' }],
      stages: [
        {
          entryCondition: {
            category: 'diagnosis' as const,
            itemCodePattern: '^I25',
            kind: 'fact' as const,
            presence: 'present' as const,
            requireEligible: true,
          },
          id: 'draft-stage',
          order: 1,
          orderSetIds: [],
          questionnaireItemCodes: [],
          taskIds: ['pci-stent'],
          titleEn: 'Draft Stage',
          titleZh: '草案评估期',
          topicIds: [],
        },
      ],
      toolPolicy: { allowedTools: ['inpatient.disease-packs.read'], forbiddenActions: [] },
      triggers: [
        {
          condition: {
            category: 'diagnosis' as const,
            itemCodePattern: '^I25',
            kind: 'fact' as const,
            presence: 'present' as const,
            requireEligible: true,
          },
          descriptionZh: '草案触发器测试',
          id: 'draft-cad-trigger',
        },
      ],
    }
    const draftPack = validateAndParseDiseasePack(unsignedDraft)
    const { fixture, modelCalls } = await setupRuntimeWithSyntheticPack({ skipSyntheticPack: true, withGuidelineCorpus: true })
    const stay = await fixture.preparePciAdmission([])
    await adoptSuggestion(fixture, stay.path, 'coronary-cad')
    await fixture.runtime.dispatchPending()
    expect(modelCalls).toHaveLength(0)
    const readinessBlocked = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/disease-packs/coronary-cad/tasks/pci-preop-guideline-advice/readiness`,
      diseasePackTaskReadinessResultSchema,
    )
    expect(readinessBlocked.status).toBe('missing-critical')
    expect(readinessBlocked.canProceed).toBe(false)

    const autoPacks = await fixture.read('inpatient-doctor', `${stay.path}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(autoPacks.packs.find(p => p.packId === 'coronary-cad')).toMatchObject({
      activationReason: 'manual-enabled',
      activationStatus: 'active',
    })

    // 未安装的草稿不会进入范围列表，也不能由病例 toggle 绕过管理员启用。
    const draftPrep = await preparePciPaymentDrgFixture()
    cleanups.push(() => rm(draftPrep.directory, { recursive: true, force: true }))
    draftPrep.options.diseasePacks = [draftPack]
    const draftFixture = await createPciPaymentDrgFixture(draftPrep)
    cleanups.push(() => draftFixture.runtime.close())
    const draftStay = await draftFixture.admitSyntheticCase(['I25.103'], 'bed-general-1')
    const beforeDraftToggle = await draftFixture.read('inpatient-doctor', `${draftStay.path}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(beforeDraftToggle.packs.find(p => p.packId === 'synthetic-draft-pack')).toBeUndefined()
    const enableDraftRes = await draftFixture.request(
      'inpatient-doctor',
      `${draftStay.path}/disease-packs/synthetic-draft-pack/toggle`,
      { expectedVersion: 0, note: '手动启用草案测试专病包', overrideMode: 'enabled' },
    )
    expect(enableDraftRes.status).toBe(404)
    expect(apiErrorSchema.parse(await enableDraftRes.json()).error.code).toBe('DISEASE_PACK_NOT_FOUND')
  })

  it('enforces default publicLayer examPassThreshold, registered reviewer publication gate, and outpatient 3-tier prescription readiness gate', async () => {
    // 1. Default publicLayer floor prevents a hospital overlay from lowering examPassThreshold below 0.8
    const defaultRegistry = new DiseasePackRegistry({
      includeBuiltinDraftPacks: false,
      packDirs: [SYNTHETIC_PACK_DIR],
      registeredClinicianReviewers: [{
        licenseVerified: true,
        nameZh: '合成测试审核人',
        reviewerId: 'reviewer-syn-cardio-01',
        specialty: 'cardiology',
      }],
    })
    expect(() => defaultRegistry.applyHospitalOverlay({
      hospitalId: 'hospital-relax',
      packId: 'synthetic-test-syndrome',
      safetyAdjustments: { examPassThreshold: 0.7 },
    })).toThrow(DiseasePackValidationError)

    // 2. Unregistered reviewer cannot publish claims/topics inside a pack (PACK_UNVERIFIED_PUBLICATION)
    const { fixture: regFixture } = await setupRuntimeWithSyntheticPack()
    const basePack = regFixture.runtime.workflow.diseasePacks.registry.getEffective('synthetic-test-syndrome').pack
    const forgedPubPack = {
      ...basePack,
      knowledgeSnapshots: (basePack.knowledgeSnapshots ?? []).map(snap => ({
        ...snap,
        claims: snap.claims.map(claim => ({ ...claim, reviewerId: 'forged-reviewer', status: 'published' as const })),
      })),
    }
    try {
      new DiseasePackRegistry({
        includeBuiltinDraftPacks: false,
        packs: [forgedPubPack],
        registeredClinicianReviewers: [],
      })
      expect.unreachable('should reject unverified publication reviewer')
    } catch (error) {
      expect((error as DiseasePackValidationError).code).toBe('PACK_UNVERIFIED_PUBLICATION')
    }

    // 3. Outpatient 3-tier prescription readiness gate (via T2DM pack):
    //    Tier 1 (missing-critical: no 2160-0 creatinine) -> readiness returns missing-critical (血清肌酐) AND outpatient.prescription.draft.set fails 409 DSAP_TASK_MISSING_CRITICAL_FACTS
    //    Tier 2 (missing-secondary: valid creatinine, no 4548-4 HbA1c) -> readiness returns missing-secondary (HbA1c), prescription draft allowed (200) with readinessAnnotations
    //    Tier 3 (ready: both valid creatinine and HbA1c) -> neither missing label remains
    const { fixture } = await setupRuntimeWithSyntheticPack({ skipSyntheticPack: true })
    const visit = await startOutpatientVisitForDoctor(fixture)
    const doctorCookie = await fixture.login('doctor')
    const catalog = await fixture.read('doctor', '/api/his/v1/catalogs/clinical', clinicalCatalogSchema)
    const t2dmDx = catalog.diagnoses.find(d => d.code.startsWith('E11'))
    const confirmedDx = t2dmDx ?? catalog.diagnoses.find(d => !d.code.startsWith('I2')) ?? catalog.diagnoses[0]!
    const dxDraft = await fixture.runtime.app.request(`http://localhost/api/his/v1/encounters/${visit.encounterId}/diagnosis/draft`, {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${visit.encounterId}`]: visit.detail.encounter.versionId },
        input: { entries: [{ catalogItemId: confirmedDx.id, role: 'primary' }], expectedDraftVersion: 0 },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      method: 'PUT',
    })
    expect(dxDraft.status).toBe(200)
    const dxDraftData = (await dxDraft.json() as { data: { draftVersion: number } }).data
    const dxConfirm = await fixture.request(
      'doctor',
      `/api/his/v1/encounters/${visit.encounterId}/diagnosis/actions/confirm`,
      { expectedDraftVersion: dxDraftData.draftVersion },
      randomUUID(),
      { [`Encounter/${visit.encounterId}`]: visit.detail.encounter.versionId },
    )
    expect(dxConfirm.status).toBe(200)
    if (t2dmDx === undefined) {
      fixture.runtime.fhir.create({ epoch: currentEpoch(fixture), workspaceId: 'workspace-demo' }, {
        clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
        code: { coding: [{ code: 'E11.9', display: '2型糖尿病', system: 'http://hl7.org/fhir/sid/icd-10' }], text: '2型糖尿病' },
        encounter: { reference: `Encounter/${visit.encounterId}` },
        id: `cond-t2dm-${randomUUID()}`,
        recordedDate: currentVirtualTime(fixture),
        resourceType: 'Condition',
        subject: { reference: `Patient/${visit.patientId}` },
        verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
      })
    }

    const doctorActor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor
    const tier1Readiness = await fixture.read(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/t2dm-renal-care/tasks/t2dm-renal-medication/readiness`,
      diseasePackTaskReadinessResultSchema,
    )
    expect(tier1Readiness.status).toBe('missing-critical')
    expect(tier1Readiness.canProceed).toBe(false)
    expect(tier1Readiness.missingCriticalItems.some(item => item.labelZh.includes('血清肌酐'))).toBe(true)

    const tier1Blocked = fixture.runtime.workflow.diseasePacks.evaluateSubjectStageReadiness({
      auditBlockedOperation: 'outpatient.prescription.draft.set',
      context: doctorActor,
      relevantCategory: 'medication',
      subjectId: visit.caseId,
      subjectKind: 'outpatient',
    })
    expect(tier1Blocked.blocked).toBe(true)
    expect(tier1Blocked.missingCriticalLabels.some(label => label.includes('血清肌酐'))).toBe(true)

    // Tier 2: insert valid creatinine (2160-0), missing HbA1c (4548-4) -> missing-secondary annotation, readiness allows draft (blocked: false) with annotations
    insertLocalObservation(fixture, {
      code: '2160-0',
      display: '血清肌酐',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
      unit: 'umol/L',
      value: 88,
    })
    const tier2Readiness = await fixture.read(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/t2dm-renal-care/tasks/t2dm-renal-medication/readiness`,
      diseasePackTaskReadinessResultSchema,
    )
    expect(tier2Readiness.status).toBe('missing-secondary')
    expect(tier2Readiness.canProceed).toBe(true)
    expect(tier2Readiness.annotations.some(note => note.includes('HbA1c'))).toBe(true)

    const tier2StageReadiness = fixture.runtime.workflow.diseasePacks.evaluateSubjectStageReadiness({
      auditBlockedOperation: 'outpatient.prescription.draft.set',
      context: doctorActor,
      relevantCategory: 'medication',
      subjectId: visit.caseId,
      subjectKind: 'outpatient',
    })
    expect(tier2StageReadiness.blocked).toBe(false)
    expect(tier2StageReadiness.annotations.some(note => note.includes('HbA1c'))).toBe(true)

    // Tier 3: insert valid HbA1c (4548-4) -> ready, no missing readiness labels remain
    insertLocalObservation(fixture, {
      code: '4548-4',
      display: '糖化血红蛋白 (HbA1c)',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
      unit: '%',
      value: 7.2,
    })
    const tier3Readiness = await fixture.read(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/t2dm-renal-care/tasks/t2dm-renal-medication/readiness`,
      diseasePackTaskReadinessResultSchema,
    )
    expect(tier3Readiness.status).toBe('ready')
    expect(tier3Readiness.canProceed).toBe(true)
    expect(tier3Readiness.annotations).toEqual([])
    const tier3StageReadiness = fixture.runtime.workflow.diseasePacks.evaluateSubjectStageReadiness({
      auditBlockedOperation: 'outpatient.prescription.draft.set',
      context: doctorActor,
      relevantCategory: 'medication',
      subjectId: visit.caseId,
      subjectKind: 'outpatient',
    })
    expect(tier3StageReadiness.blocked).toBe(false)
    expect(tier3StageReadiness.annotations).toEqual([])
  })

  it('resolves built-in disease packs and frozen baseline deterministically across source, bundled dist, standalone dist, and unbuilt layouts', async () => {
    const tempWorkspace = await mkdtemp(join(tmpdir(), 'clinmesh-layout-resolve-'))
    cleanups.push(() => rm(tempWorkspace, { recursive: true, force: true }))
    const officialPackIds = ['coronary-cad', 'familial-hypercholesterolemia', 't2dm-renal-care'] as const

    // 1. Monorepo layout with both source tree and bundled dist/disease-packs
    const monoRoot = join(tempWorkspace, 'monorepo')
    const monoSrcAppDir = join(monoRoot, 'apps/server/src/modules/clinical-evidence/application')
    const monoSrcPacksRoot = join(monoRoot, 'apps/server/disease-packs')
    const monoDistDir = join(monoRoot, 'apps/server/dist')
    const monoDistAssetsDir = join(monoDistDir, 'assets')
    const monoDistPacksRoot = join(monoDistDir, 'disease-packs')
    const monoBaselineFile = join(monoRoot, 'data/manifests/dsap-golden-baseline.json')

    await mkdir(monoSrcAppDir, { recursive: true })
    await mkdir(monoDistAssetsDir, { recursive: true })
    await mkdir(join(monoRoot, 'data/manifests'), { recursive: true })
    await writeFile(monoBaselineFile, '{}\n', 'utf8')
    for (const packId of officialPackIds) {
      await mkdir(join(monoSrcPacksRoot, packId), { recursive: true })
      await mkdir(join(monoDistPacksRoot, packId), { recursive: true })
    }

    // Source layout discovers source disease-packs/
    const expectedSrcDirs = officialPackIds.map(id => join(monoSrcPacksRoot, id))
    expect(discoverDefaultDiseasePackDirs(monoSrcAppDir)).toEqual(expectedSrcDirs)

    // Bundled dist layout (both dist/ and dist/assets/) prefers shipped dist/disease-packs/ over source tree
    const expectedDistDirs = officialPackIds.map(id => join(monoDistPacksRoot, id))
    expect(discoverDefaultDiseasePackDirs(monoDistDir)).toEqual(expectedDistDirs)
    expect(discoverDefaultDiseasePackDirs(monoDistAssetsDir)).toEqual(expectedDistDirs)

    // Frozen baseline manifest resolves upward cleanly from source, dist/, and dist/assets/
    expect(resolveServerPackageAsset('data/manifests/dsap-golden-baseline.json', monoSrcAppDir)).toBe(monoBaselineFile)
    expect(resolveServerPackageAsset('data/manifests/dsap-golden-baseline.json', monoDistDir)).toBe(monoBaselineFile)
    expect(resolveServerPackageAsset('data/manifests/dsap-golden-baseline.json', monoDistAssetsDir)).toBe(monoBaselineFile)

    // 2. Source-tree-free standalone production dist layout (only dist/disease-packs/ exists)
    const standaloneDist = join(tempWorkspace, 'standalone-prod/dist')
    const standaloneAssets = join(standaloneDist, 'assets')
    const standalonePacks = join(standaloneDist, 'disease-packs')
    await mkdir(standaloneAssets, { recursive: true })
    for (const packId of officialPackIds) {
      await mkdir(join(standalonePacks, packId), { recursive: true })
    }
    const expectedStandaloneDirs = officialPackIds.map(id => join(standalonePacks, id))
    expect(discoverDefaultDiseasePackDirs(standaloneDist)).toEqual(expectedStandaloneDirs)
    expect(discoverDefaultDiseasePackDirs(standaloneAssets)).toEqual(expectedStandaloneDirs)

    // 3. Unbuilt dist fallback layout (no dist/disease-packs/ -> resolves upward to apps/server/disease-packs/)
    const unbuiltRoot = join(tempWorkspace, 'unbuilt-repo')
    const unbuiltSrcPacks = join(unbuiltRoot, 'apps/server/disease-packs')
    const unbuiltDistAssets = join(unbuiltRoot, 'apps/server/dist/assets')
    await mkdir(unbuiltDistAssets, { recursive: true })
    for (const packId of officialPackIds) {
      await mkdir(join(unbuiltSrcPacks, packId), { recursive: true })
    }
    expect(discoverDefaultDiseasePackDirs(join(unbuiltRoot, 'apps/server/dist'))).toEqual(
      officialPackIds.map(id => join(unbuiltSrcPacks, id)),
    )
    expect(discoverDefaultDiseasePackDirs(unbuiltDistAssets)).toEqual(
      officialPackIds.map(id => join(unbuiltSrcPacks, id)),
    )

    // Sanity check real repo source tree also discovers all 3 official packs
    const serverRoot = resolve(import.meta.dirname, '..')
    const repoSourceDirs = discoverDefaultDiseasePackDirs(resolve(serverRoot, 'src/modules/clinical-evidence/application'))
    expect(repoSourceDirs.map(dir => basename(dir))).toEqual(
      expect.arrayContaining(['coronary-cad', 'familial-hypercholesterolemia', 't2dm-renal-care']),
    )
  })
})
