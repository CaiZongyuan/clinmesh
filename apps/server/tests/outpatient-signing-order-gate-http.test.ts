import { randomUUID } from 'node:crypto'
import { getCookiePractitionerRole } from './fixtures/request-role.ts'
import { encounterReviewResponseSchema } from '@clinmesh/contracts/encounter-review'
import { previewClinicalChangesetSignResponseSchema, readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { rm } from 'node:fs/promises'
import {
  apiErrorSchema,
  billingCaseSchema,
  caseImagingServiceCatalogSchema,
  casePathologyServiceCatalogSchema,
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentRevisionResponseSchema,
  clinicalCatalogSchema,
  confirmNoMedicationResponseSchema,
  confirmDiagnosisResponseSchema,
  createPatientResponseSchema,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  doctorCompletedCaseDetailSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  examinationRequestDraftResponseSchema,
  firstVisitDraftResponseSchema,
  imagingRequestDraftResponseSchema,
  issueExaminationRequestResponseSchema,
  issueImagingRequestResponseSchema,
  issueLaboratoryRequestResponseSchema,
  issuePathologyRequestResponseSchema,
  issuePrescriptionResponseSchema,
  laboratoryOrderResponseSchema,
  laboratoryRequestDraftResponseSchema,
  pathologyRequestDraftResponseSchema,
  prescriptionDraftResponseSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { HospitalCatalogRepository } from '../src/modules/hospital-catalog/index.ts'
import { EXAMINATION_ECG_SYSTEM } from '../src/modules/case-simulation/index.ts'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import { useSyntheticLaboratoryCatalog } from './fixtures/consultation.ts'
import { installSyntheticImagingAssets } from './fixtures/imaging-catalog.ts'
import {
  createImagingRuntime,
  generateCase,
  mutation,
  prepareImaging,
  signIn,
  snomed,
  startConsultation,
} from './fixtures/imaging-scenario.ts'
import {
  confirmPrimaryOutpatientDiagnosis,
  defaultOutpatientGateDocument,
  signInitialOutpatientDocument,
} from './fixtures/outpatient-order-gate.ts'
import { installSyntheticPathologySlides } from './fixtures/pathology-catalog.ts'
import {
  breastCaseBundle,
  lumpectomy,
  preparePathology,
} from './fixtures/pathology-scenario.ts'
import { payOutpatientInvestigation } from './fixtures/pay-outpatient-investigation.ts'

type Runtime = Awaited<ReturnType<typeof createClinMeshRuntime>>

describe('Outpatient initial clinical document signing & diagnosis order gate (#515)', () => {
  const runtimes: Runtime[] = []
  const directories: string[] = []

  // 首次创建运行时要跑全部迁移并写入种子数据，这笔一次性开销不应计入第一条用例的 15 秒。
  beforeAll(async () => {
    const { runtime, directory } = await createImagingRuntime([])
    await runtime.close()
    await rm(directory, { force: true, recursive: true })
  }, 60_000)

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
    await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true })))
  })

  async function setupBreastAndChestConsultation(
    visitTypeId?: string,
    options: { readonly includeImagingAndPathology?: boolean } = {},
  ) {
    const includeImagingAndPathology = options.includeImagingAndPathology ?? true
    const bundle = breastCaseBundle({
      name: '合成门禁闭环患者',
      procedures: [lumpectomy],
    })
    bundle.entry.push(
      {
        fullUrl: 'urn:uuid:index-bronchitis',
        resource: {
          code: { coding: [{ code: '10509002', display: '急性支气管炎', system: snomed }] },
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'ibronch',
          recordedDate: '2026-06-01T10:05:00+08:00',
          resourceType: 'Condition',
          subject: { reference: 'urn:uuid:patient' },
        } as never,
      },
      {
        fullUrl: 'urn:uuid:index-wbc',
        resource: {
          code: { coding: [{ code: '6690-2', display: '白细胞计数', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'iwtest',
          interpretation: [{ coding: [{ code: 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 9.5 }, low: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 3.5 }, text: '3.5-9.5 x10^9/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 6.8 },
        } as never,
      },
      {
        fullUrl: 'urn:uuid:index-hgb',
        resource: {
          code: { coding: [{ code: '718-7', display: '血红蛋白', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'ihtest',
          interpretation: [{ coding: [{ code: 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 150 }, low: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 115 }, text: '115-150 g/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 132 },
        } as never,
      },
      {
        fullUrl: 'urn:uuid:index-plt',
        resource: {
          code: { coding: [{ code: '777-3', display: '血小板计数', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'iptest',
          interpretation: [{ coding: [{ code: 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 350 }, low: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 125 }, text: '125-350 x10^9/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 210 },
        } as never,
      },
      ...([
        ['rhythm', { valueString: '窦性心律' }],
        ['ventricular-rate', { valueQuantity: { code: '/min', system: 'http://unitsofmeasure.org', unit: '/min', value: 72 } }],
        ['pr-interval', { valueQuantity: { code: 'ms', system: 'http://unitsofmeasure.org', unit: 'ms', value: 160 } }],
        ['qrs-duration', { valueQuantity: { code: 'ms', system: 'http://unitsofmeasure.org', unit: 'ms', value: 90 } }],
        ['qtc-interval', { valueQuantity: { code: 'ms', system: 'http://unitsofmeasure.org', unit: 'ms', value: 410 } }],
        ['st-t-anterior', { valueString: '未见明显异常' }],
        ['st-t-inferior', { valueString: '未见明显异常' }],
        ['st-t-lateral', { valueString: '未见明显异常' }],
      ] as const).map(([code, val], index) => ({
        fullUrl: `urn:uuid:index-ecg-${index}`,
        resource: {
          code: { coding: [{ code, system: EXAMINATION_ECG_SYSTEM }] },
          effectiveDateTime: '2026-06-01T10:16:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: `iecg-${index}`,
          interpretation: [{ coding: [{ code: 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          ...val,
        } as never,
      })),
    )
    const created = await createImagingRuntime([bundle], {
      assets: includeImagingAndPathology,
      catalog: includeImagingAndPathology,
      persona: true,
    })
    directories.push(created.directory)
    runtimes.push(created.runtime)
    useSyntheticLaboratoryCatalog(created.runtime)
    created.runtime.database.driver.prepare("UPDATE outpatient_catalog SET price_fen = 1800 WHERE item_id = 'lab-cbc'").run()

    if (includeImagingAndPathology) {
      await installSyntheticImagingAssets({
        assetDirectory: created.assetDirectory,
        assets: [{ assetId: 'synthetic-chest-normal', examCode: 'chest-radiograph' }],
        catalogDirectory: created.catalogDirectory,
        matching: {
          codeSystem: snomed,
          profiles: [{
            ageRange: [18, 89],
            assets: { 'chest-radiograph': 'synthetic-chest-normal' },
            finding: 'negative',
            id: 'breast-followup-chest-normal',
            indexConditionCodes: ['10509002'],
            label: '乳腺术后随访胸片未见结节',
          }],
          ruleVersion: 1,
          schemaVersion: 1,
          sourceExamCodes: {},
          uncoveredConditions: [],
        },
      })
      await installSyntheticPathologySlides({
        assetDirectory: created.pathologyAssetDirectory,
        catalogDirectory: created.pathologyCatalogDirectory,
        slides: [{ assetId: 'synthetic-slide-luminal' }],
      })
    }

    const admin = await signIn(created.runtime)
    const syntheticCaseId = await generateCase(created.runtime, admin)
    if (includeImagingAndPathology) {
      await prepareImaging(created.runtime, admin, [syntheticCaseId])
      await preparePathology(created.runtime, admin, [syntheticCaseId])
    }

    if (visitTypeId) {
      new HospitalCatalogRepository(created.runtime.database).seedEpochOutpatientCatalog('workspace-demo', 'epoch-1', [
        [visitTypeId, 'visit-type', 'CAD', '冠心病专病门诊', 'Cardiology clinic', 2000, '{}'],
      ])
    }
    const visit = await startConsultation(created.runtime, admin, syntheticCaseId, { visitTypeId })
    return { ...created, ...visit, admin }
  }

  async function dispatchAll(runtime: Runtime) {
    while ((await runtime.dispatcher.dispatchOnce()) !== undefined) {
      // drain synthetic outbox
    }
  }

  async function setupCadReports(auxiliaryExamination = '院外检查待核实。') {
    const visit = await setupBreastAndChestConsultation('visit-specialist-cad', {
      includeImagingAndPathology: false,
    })
    const { runtime, doctor, encounterId, outpatientCaseId } = visit
    await signInitialOutpatientDocument(runtime, doctor, outpatientCaseId, { auxiliaryExamination })
    const { encounterVersion } = await confirmPrimaryOutpatientDiagnosis(runtime, doctor, outpatientCaseId)
    const catalog = clinicalCatalogSchema.parse(
      await (await runtime.app.request('/api/his/v1/catalogs/clinical', { headers: { cookie: doctor } })).json(),
    )
    const lab = catalog.laboratory.find(item => item.id === 'lab-cbc')!
    for (const [category, values, schema] of [
      ['laboratory', { catalogItemId: lab.id, indicationCode: lab.allowedIndicationCodes[0]! }, issueLaboratoryRequestResponseSchema],
      ['examination', { indication: '门诊初诊心律筛查', serviceId: 'examination-ecg-12-lead' }, issueExaminationRequestResponseSchema],
    ] as const) {
      const path = `/api/his/v1/encounters/${encounterId}/${category}-request`
      const expectedVersions = { [`Encounter/${encounterId}`]: encounterVersion }
      expect((await runtime.app.request(`${path}/draft`, mutation(doctor, {
        expectedVersions, input: { ...values, expectedDraftVersion: 0 },
      }, 'PUT'))).status).toBe(200)
      const issued = schema.parse(await (await runtime.app.request(`${path}/actions/issue`, mutation(doctor, {
        expectedVersions, input: { expectedDraftVersion: 1 },
      }))).json()).data.request
      await payOutpatientInvestigation(runtime, { caseId: outpatientCaseId, category, chargeItemId: issued.billing!.chargeItemId })
    }
    await dispatchAll(runtime)
    const headers = { cookie: doctor }
    const detail = async () => doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${outpatientCaseId}`, { headers })).json(),
    )
    const read = async () => readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${outpatientCaseId}`, { headers })).json(),
    ).changeset
    async function view(category: 'laboratory' | 'examination') {
      const request = (await detail())[`${category}Requests`]!.requests[0]!
      const report = request.report!
      const response = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/reports/actions/view`, mutation(doctor, {
        input: { reportId: report.diagnosticReportId, version: report.diagnosticReportVersion },
      }))
      expect(response.status, await response.clone().text()).toBe(200)
    }
    return { ...visit, detail, read, view }
  }

  it('不用药结论可作为首次复核签署，缺少复核确认时不落库', async () => {
    const { runtime, doctor, outpatientCaseId, detail, view, read } = await setupCadReports()
    await view('laboratory')
    await view('examination')
    const before = (await detail())
    const path = `/api/his/v1/encounters/${before.encounter.id}/diagnosis`
    const expectedVersions = { [`Encounter/${before.encounter.id}`]: before.encounter.versionId }
    const expectedDraftVersion = before.diagnosis!.draftVersion
    expect((await runtime.app.request(path + '/draft', mutation(doctor, { expectedVersions, input: {
      expectedDraftVersion, entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary', verificationStatus: 'confirmed' }],
    } }, 'PUT'))).status).toBe(200)
    expect((await runtime.app.request(path + '/actions/confirm', mutation(doctor, { expectedVersions, input: {
      expectedDraftVersion: expectedDraftVersion + 1,
    } }))).status).toBe(200)
    const subject = { subjectKind: 'outpatient', subjectId: outpatientCaseId }
    const command = (action: string, input: object) => runtime.app.request('/api/his/v1/clinical-changesets/actions/' + action,
      mutation(doctor, { input: { ...subject, ...input } }))
    expect((await command('edit', { expectedRev: (await read())!.rev, edits: [{
      groupKind: 'medication-conclusion', operations: [
        { kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' },
        { kind: 'set', fieldPath: 'medicationConclusion.reason', value: '症状轻微，建议观察' },
      ],
    }] })).status).toBe(200)
    const draft = (await read())!
    const input = { expectedRev: draft.rev, selectedGroupIds: [draft.groups.find(group => group.groupKind === 'medication-conclusion')!.groupId] }
    const preview = previewClinicalChangesetSignResponseSchema.parse(await (await command('preview-sign', input)).json())
    expect(preview.reportReview?.reports).toHaveLength(2)
    const sign = { ...input, previewDigest: preview.payloadDigest }
    expect((await command('sign', sign)).status).toBe(409)
    expect((await detail()).laboratoryRequests!.requests[0]!.report?.acknowledgement).toBeUndefined()
    const result = await command('sign', { ...sign, confirmReportReview: true })
    expect(result.status, await result.clone().text()).toBe(200)
    expect((await detail()).laboratoryRequests!.requests[0]!.report?.acknowledgement).toBeDefined()
  })

  it.each([false, true])('助手病历提案一次写入并逐字段保留来源（混合后台整理和报告 %s）', async mixed => {
    const { read, view, runtime, admin, doctor, outpatientCaseId } = await setupCadReports()
    const adminHeaders = new Headers(mutation(admin, {}).headers)
    const client = await runtime.identity.createAgentClient(adminHeaders, { name: '病历整理测试' }, randomUUID())
    const grant = await runtime.identity.createAgentGrant(adminHeaders, {
      agentClientId: client.agentClientId, operationIds: ['clinical-changeset.propose'],
      practitionerRoleId: getCookiePractitionerRole(doctor)!, purpose: 'assist', ttlSeconds: 3600,
    }, randomUUID())
    const subject = { subjectKind: 'outpatient', subjectId: outpatientCaseId }
    const path = '/api/his/v1/clinical-changesets/actions/'
    async function propose(turnId: string, fieldPath: string, value: string) {
      const response = await runtime.app.request(path + 'propose', {
        method: 'POST', headers: { origin: 'http://localhost', 'content-type': 'application/json',
          'idempotency-key': randomUUID(), authorization: 'Bearer ' + grant.token },
        body: JSON.stringify({ input: { ...subject, expectedRev: (await read())?.rev ?? 0, turnId,
          proposals: [{ groupKind: 'clinical-note', entries: [{ fieldPath, operation: 'set', value }] }] } }),
      })
      expect(response.status, await response.clone().text()).toBe(200)
    }
    if (mixed) {
      await view('laboratory')
      await view('examination')
      await propose('ambient-trigger:record', 'clinicalNote.familyHistory', '已核对家族史。')
    }
    await propose('chat-record', 'clinicalNote.followUp', '门诊复查。')
    const before = (await read())!
    const note = before.groups.find(group => group.groupKind === 'clinical-note' && group.status === 'draft')!
    const reportChoices = note.reportSummary?.sources.map(({ reportId, version }) => ({ reportId, version, action: 'adopt' }))
    const operations = note.agentDrafts.map(({ fieldPath, value, draftId }) => ({
      kind: 'set', fieldPath, value, adoptedFromDraftId: draftId,
    }))
    const response = await runtime.app.request(path + 'edit', mutation(doctor, {
      input: { ...subject, expectedRev: before.rev, edits: [{ groupKind: 'clinical-note', groupId: note.groupId, operations, reportChoices }] },
    }))
    expect(response.status, await response.clone().text()).toBe(200)
    const after = (await read())!
    expect(after.rev).toBe(before.rev + 1)
    const saved = after.groups.find(group => group.groupId === note.groupId)!
    expect(saved.agentDrafts).toEqual([])
    expect(saved.payload.followUp).toBe('门诊复查。')
    expect(saved.fieldOrigins?.['clinicalNote.followUp']).toMatchObject({ sourceKind: 'assistant-chat', adoptionMode: 'ai-adopted' })
    if (mixed) {
      expect(saved.payload.familyHistory).toBe('已核对家族史。')
      expect(saved.fieldOrigins?.['clinicalNote.familyHistory']?.sourceKind).toBe('ambient-trigger')
      expect(saved.fieldOrigins?.['clinicalNote.auxiliaryExamination']?.sourceKind).toBe('report-summary')
      expect(saved.fieldOrigins?.['clinicalNote.auxiliaryExamination']?.sourceReferences).toHaveLength(2)
    } else {
      const manual = await runtime.app.request(path + 'edit', mutation(doctor, {
        input: { ...subject, expectedRev: after.rev, edits: [{ groupKind: 'clinical-note', groupId: note.groupId,
          operations: [{ kind: 'set', fieldPath: 'clinicalNote.familyHistory', value: '医生手写。' }] }] },
      }))
      expect(manual.status).toBe(200)
      await propose('chat-rewrite', 'clinicalNote.followUp', '按约复诊。')
      await propose('ambient-trigger:later', 'clinicalNote.followUp', '定期复诊。')
      await propose('ambient-trigger:history', 'clinicalNote.familyHistory', '另一段。')
      const pending = (await read())!
      const candidates = pending.groups.find(group => group.groupId === note.groupId)!.agentDrafts
      expect(candidates.filter(d => d.fieldPath === 'clinicalNote.followUp').map(d => d.value)).toEqual(['定期复诊。', '按约复诊。'])
      const section = { ...subject, expectedRev: pending.rev, scope: 'section', groupId: note.groupId }
      const missing = await runtime.app.request(path + 'adopt', mutation(doctor, { input: section }))
      expect(missing.status).toBe(400)
      // 即使修订号已刷新，旧画面中的编号也不能匹配后来提出的同字段建议。
      const conflict = await runtime.app.request(path + 'adopt', mutation(doctor, {
        input: { ...section, draftIds: note.agentDrafts.map(draft => draft.draftId) },
      }))
      expect(conflict.status).toBe(409)
      expect(await conflict.text()).toContain('CHANGESET_REV_CONFLICT')
      expect((await read())!.groups.find(group => group.groupId === note.groupId)!.agentDrafts).toEqual(candidates)
      const bulk = await runtime.app.request(path + 'adopt', mutation(doctor, {
        input: { ...section, draftIds: [candidates.find(draft => draft.turnId === 'chat-rewrite')!.draftId] },
      }))
      expect(bulk.status, await bulk.clone().text()).toBe(200)
      const result = (await read())!.groups.find(group => group.groupId === note.groupId)!
      expect(result.payload).toMatchObject({ followUp: '按约复诊。', familyHistory: '医生手写。' })
      expect(result.fieldOrigins?.['clinicalNote.followUp']).toMatchObject({ turnId: 'chat-rewrite', adoptionMode: 'ai-adopted' })
      expect(result.agentDrafts.map(d => d.fieldPath)).toEqual(['clinicalNote.familyHistory'])

      await propose('chat-ignore', 'clinicalNote.familyHistory', '本轮建议。')
      await propose('ambient-trigger:independent', 'clinicalNote.followUp', '独立建议。')
      const current = (await read())!
      const visible = current.groups.find(group => group.groupId === note.groupId)!.agentDrafts.find(d => d.turnId === 'chat-ignore')!
      const ignored = await runtime.app.request(path + 'dismiss', mutation(doctor, {
        input: { ...subject, expectedRev: current.rev, mode: 'entries', groupId: note.groupId, draftIds: [visible.draftId] },
      }))
      expect(ignored.status, await ignored.clone().text()).toBe(200)
      const refreshed = (await read())!.groups.find(group => group.groupId === note.groupId)!
      expect(refreshed.agentDrafts.map(d => d.value)).toEqual(['独立建议。'])
      expect(refreshed.payload.familyHistory).toBe('医生手写。')
    }
  })

  it('主动采纳报告时替换空状态，保留医生手写的外院说明', async () => {
    const { read, view, runtime, doctor, outpatientCaseId } = await setupCadReports('院外检查待核实。\n暂无辅助检查结果。')
    await view('laboratory')
    await view('examination')
    const before = (await read())!
    const reportChoices = before.groups[0]!.reportSummary!.sources.map(({ reportId, version }) => ({ reportId, version, action: 'adopt' }))
    const response = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', mutation(doctor, {
      input: { subjectKind: 'outpatient', subjectId: outpatientCaseId, expectedRev: before.rev, edits: [{ groupKind: 'clinical-note', reportChoices }] },
    }))
    expect(response.status).toBe(200)
    const content = (await read())!.groups[0]!.payload.auxiliaryExamination
    expect(content).toContain('院外检查待核实。')
    expect(content).not.toContain('暂无辅助检查结果')
  })

  it('同诊两份最新报告均查看才整理客观事实，反复查看不重复生成或代签', async () => {
    const { read, detail, view } = await setupCadReports()
    await view('laboratory')
    expect(await read()).toBeNull()
    await view('examination')
    const changeset = await read()
    expect(changeset?.groups).toHaveLength(1)
    const note = changeset!.groups[0]!
    expect(note).toMatchObject({ groupKind: 'clinical-note', status: 'draft', reportSummary: { status: 'suggested' } })
    expect(note.payload.auxiliaryExamination).toBeUndefined()
    expect(note.reportSummary?.text).toContain('窦性心律')
    expect(note.reportSummary?.text).toContain('白细胞计数 6.8 10^9/L')
    expect(note.reportSummary?.text).not.toContain('建议')
    expect(note.payload.assessment).toBeUndefined()
    expect(note.payload.disposition).toBeUndefined()
    await view('examination')
    expect(await read()).toEqual(changeset)
    expect((await detail()).laboratoryRequests!.requests[0]!.report?.acknowledgement).toBeUndefined()
    expect((await detail()).clinicalDocument?.signed).toHaveLength(1)
  })

  it.each([true, false])('报告更正使查看整理与预演失效，重新核对同一草稿再签署（有手改 %s）', async handEdited => {
    const { read, detail, view, runtime, doctor, admin, outpatientCaseId } = await setupCadReports()
    await view('examination')
    await view('laboratory')
    const edit = async (expectedRev: number, value: string, field = 'auxiliaryExamination') => {
      const response = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', mutation(doctor, {
        input: { subjectKind: 'outpatient', subjectId: outpatientCaseId, expectedRev, edits: [{
          groupKind: 'clinical-note', operations: [{ kind: 'set', fieldPath: `clinicalNote.${field}`, value }],
        }] },
      }))
      expect(response.status, await response.clone().text()).toBe(200)
    }
    const adopt = async () => {
      const before = (await read())!
      const reportChoices = before.groups[0]!.reportSummary!.sources.filter(source => !source.decision)
        .map(({ reportId, version }) => ({ reportId, version, action: 'adopt' }))
      const response = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', mutation(doctor, {
        input: { subjectKind: 'outpatient', subjectId: outpatientCaseId, expectedRev: before.rev,
          edits: [{ groupKind: 'clinical-note', reportChoices }] },
      }))
      expect(response.status, await response.clone().text()).toBe(200)
    }
    await adopt()
    const original = (await read())!
    expect(original.groups[0]!.fieldOrigins?.['clinicalNote.auxiliaryExamination']?.sourceReferences).toHaveLength(2)
    if (handEdited) await edit(original.rev, `本人补充。\n${original.groups[0]!.payload.auxiliaryExamination}`)
    if (handEdited) {
      await edit((await read())!.rev, '原评估', 'assessment')
      await edit((await read())!.rev, '原处置', 'disposition')
    }
    const before = (await read())!
    const groupId = before.groups[0]!.groupId
    const input = { subjectKind: 'outpatient', subjectId: outpatientCaseId, selectedGroupIds: [groupId] }
    const preview = (expectedRev: number) => runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign',
      mutation(doctor, { input: { ...input, expectedRev } }))
    const sign = (expectedRev: number, previewDigest: string, confirmReportReview = true) => runtime.app.request('/api/his/v1/clinical-changesets/actions/sign',
      mutation(doctor, { input: { ...input, expectedRev, previewDigest, confirmReportReview } }))
    const initial = previewClinicalChangesetSignResponseSchema.parse(await (await preview(before.rev)).json())
    expect(initial.reportReview?.reports).toHaveLength(2)
    expect((await sign(before.rev, initial.payloadDigest, false)).status).toBe(409)
    const lab = (await detail()).laboratoryRequests!.requests[0]!
    expect(lab.report!.acknowledgement).toBeUndefined()
    const report = lab.report!
    const correction = await runtime.app.request(`/api/his/v1/laboratory-requests/${lab.id}/reports/${report.diagnosticReportId}/actions/correct`, mutation(admin, {
      expectedVersions: { [`DiagnosticReport/${report.diagnosticReportId}`]: report.diagnosticReportVersion },
      input: { expectedRequestVersion: lab.version, conclusion: '建议复查', reason: '复核后更正数值',
        results: report.results.map(result => ({ code: result.code, value: 7.7 })) },
    }))
    expect(correction.status, await correction.clone().text()).toBe(200)
    const stale = (await read())!
    expect(stale.groups[0]?.reportSummary?.status).toBe('stale')
    expect((await preview(stale.rev)).status).toBe(409)
    expect((await sign(before.rev, initial.payloadDigest)).status).toBe(409)
    await view('laboratory')
    if (handEdited) {
      const review = (await read())!
      const note = review.groups[0]!
      expect(note.reportSummary?.status).toBe('suggested')
      expect(note.payload.auxiliaryExamination).toContain('本人补充。')
      expect(note.reportSummary?.obsoleteLines).toEqual(['检验报告（第1版）：白细胞计数 6.8 10^9/L'])
      expect((await preview(review.rev)).status).toBe(409)
      await edit(review.rev, `本人补充。\n${note.reportSummary!.text}`)
      const reviewed = (await read())!
      expect(reviewed.groups[0]!.reportSummary?.reviewFields).toEqual(['assessment', 'disposition'])
      expect(reviewed.groups[0]!.reportSummary?.obsoleteLines).toBeUndefined()
      expect(reviewed.groups[0]!.payload).toMatchObject({ assessment: '原评估', disposition: '原处置' })
      expect((await preview(reviewed.rev)).status).toBe(409)
      await edit(reviewed.rev, '原评估', 'assessment')
      const partial = (await read())!
      expect(partial.groups[0]!.reportSummary?.reviewFields).toEqual(['disposition'])
      expect((await preview(partial.rev)).status).toBe(409)
      await edit(partial.rev, '新处置', 'disposition')
    }
    if (!handEdited) {
      expect((await preview((await read())!.rev)).status).toBe(409)
      await adopt()
      await edit((await read())!.rev, '结合更正报告重新评估', 'assessment')
      await edit((await read())!.rev, '调整处置方案', 'disposition')
    }
    await edit((await read())!.rev, '一周后复查血常规', 'followUp')
    const revised = (await read())!
    expect(revised.groups).toHaveLength(1)
    expect(revised.groups[0]!.reportSummary?.reviewFields).toBeUndefined()
    expect(revised.groups[0]!.groupId).toBe(groupId)
    expect(revised.groups[0]!.payload.auxiliaryExamination).toContain('第2版')
    expect(revised.groups[0]!.payload.auxiliaryExamination).toContain('7.7 10^9/L')
    expect(revised.groups[0]!.payload.auxiliaryExamination).not.toContain('6.8')
    const current = previewClinicalChangesetSignResponseSchema.parse(await (await preview(revised.rev)).json())
    expect(current.reportReview?.reports).toContainEqual(expect.objectContaining({ revision: 2 }))
    const signed = await sign(revised.rev, current.payloadDigest)
    expect(signed.status, await signed.clone().text()).toBe(200)
    expect((await detail()).laboratoryRequests!.requests[0]!.report?.acknowledgement).toBeDefined()
    expect((await detail()).clinicalDocument?.signed.at(-1)?.originSnapshot?.fieldOrigins['clinicalNote.auxiliaryExamination']?.adoptionMode)
      .toBe(handEdited ? 'ai-edited' : 'ai-adopted')
    expect((await detail()).clinicalDocument?.signed.at(-1)?.content.auxiliaryExamination).toContain('7.7 10^9/L')
  })

  it('逐份修改、忽略与手写同次提交，过期、重复与超长均不能覆盖', async () => {
    const { read, view, runtime, doctor, outpatientCaseId } = await setupCadReports()
    await view('laboratory')
    await view('examination')
    const before = (await read())!
    const [first, second] = before.groups[0]!.reportSummary!.sources
    const edit = (expectedRev: number, version: string, text: string) =>
      runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', mutation(doctor, {
        input: { subjectKind: 'outpatient', subjectId: outpatientCaseId, expectedRev, edits: [{
          groupKind: 'clinical-note', operations: [{ kind: 'set', fieldPath: 'clinicalNote.assessment', value: '本人评估' }],
          reportChoices: [
            { reportId: first!.reportId, version, action: 'edit', text },
            { reportId: second!.reportId, version: second!.version, action: 'ignore' },
          ],
        }] },
      }))
    expect((await edit(before.rev, '99', '旧建议')).status).toBe(409)
    expect((await edit(before.rev, first!.version, '长'.repeat(4000))).status).toBe(409)
    expect(await read()).toEqual(before)
    const adopted = await edit(before.rev, first!.version, '医生改写的检查所见')
    expect(adopted.status, await adopted.clone().text()).toBe(200)
    const current = (await read())!
    expect(current.rev).toBe(before.rev + 1)
    expect(current.groups[0]!.payload.auxiliaryExamination).toBe('院外检查待核实。\n医生改写的检查所见')
    expect(current.groups[0]!.reportSummary!.sources.map(source => source.decision)).toEqual(['edit', 'ignore'])
    expect(current.groups[0]!.fieldOrigins).toMatchObject({
      'clinicalNote.assessment': { adoptionMode: 'manual' },
      'clinicalNote.auxiliaryExamination': { adoptionMode: 'ai-edited',
        sourceReferences: [{ reference: 'DiagnosticReport/' + first!.reportId, versionId: first!.version }] },
    })
    expect((await edit(current.rev, first!.version, '重复写入')).status).toBe(409)
    expect(await read()).toEqual(current)
  })

  it('医生明确清空辅助检查时查看整理只留建议，同时保留其余手改', async () => {
    const { read, view, runtime, doctor, outpatientCaseId } = await setupCadReports()
    await view('examination')
    const edit = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', mutation(doctor, {
      input: { subjectKind: 'outpatient', subjectId: outpatientCaseId, expectedRev: 0, edits: [{
        groupKind: 'clinical-note', operations: [
          { kind: 'clear', fieldPath: 'clinicalNote.auxiliaryExamination' },
          { kind: 'set', fieldPath: 'clinicalNote.assessment', value: '本人评估' },
        ],
      }] },
    }))
    expect(edit.status).toBe(200)
    await view('laboratory')
    const note = (await read())!.groups[0]!
    expect(note.payload.auxiliaryExamination).toBeUndefined()
    expect(note.payload.assessment).toBe('本人评估')
    expect(note.reportSummary?.status).toBe('suggested')
    expect(note.reportSummary?.text).toContain('窦性心律')
  })

  it.each([undefined, 'unconfirmed'])('主诊断 %s 允许检查，已确认次诊断不能替代主诊断开方或完诊', async verificationStatus => {
    const { runtime, doctor, encounterId, outpatientCaseId } = await setupBreastAndChestConsultation('visit-specialist-cad')
    const path = `/api/his/v1/encounters/${encounterId}`
    const signed = await signInitialOutpatientDocument(runtime, doctor, outpatientCaseId)
    let version = signed.encounterVersion
    const write = (suffix: string, input: Record<string, unknown>, method: 'POST' | 'PUT' = 'POST') => runtime.app.request(
      `${path}/${suffix}`,
      mutation(doctor, { expectedVersions: { [`Encounter/${encounterId}`]: version }, input }, method),
    )
    const draft = await write('diagnosis/draft', {
      entries: [
        { catalogItemId: 'diagnosis-acute-upper-respiratory-infection', role: 'primary', verificationStatus },
        { catalogItemId: 'diagnosis-influenza', role: 'secondary', verificationStatus: 'confirmed' },
      ],
      expectedDraftVersion: 0,
    }, 'PUT')
    expect(draft.status).toBe(200)
    const diagnosis = confirmDiagnosisResponseSchema.parse(
      await (await write('diagnosis/actions/confirm', { expectedDraftVersion: 1 })).json(),
    ).data
    version = diagnosis.encounterVersion
    expect(diagnosis.confirmation.entries.map(entry => entry.verificationStatus)).toEqual([verificationStatus ?? 'provisional', 'confirmed'])
    const preview = encounterCompletionPreviewSchema.parse(
      await (await runtime.app.request(`${path}/completion`, { headers: { cookie: doctor } })).json(),
    )
    expect(preview.items.find(item => item.target === 'diagnosis')).toMatchObject({ status: 'incomplete', statusText: '主诊断仍为初步' })
    // 专病同诊复核号别下，无需用药仍保留必要报告同诊复核安全线（不再被主诊断初步误锁，而是被必要报告门禁阻断）
    const none = await write('medication-conclusion/actions/confirm-no-medication', { expectedDraftVersion: 0 })
    expect(none.status).toBe(409)
    expect(apiErrorSchema.parse(await none.json()).error).toMatchObject({
      code: 'WORKFLOW_CONFLICT',
      message: expect.stringContaining('必要报告'),
    })
    const rx = await write('prescription/draft', {
      expectedDraftVersion: 0,
      items: [{ catalogItemId: 'medication-oseltamivir', courseDays: 5, doseText: '75 mg', frequencyCode: 'BID', quantity: 10, routeCode: 'PO' }],
    }, 'PUT')
    expect(rx.status).toBe(200)
    const blocked = await write('prescription/actions/issue', { expectedDraftVersion: 1 })
    expect(blocked.status).toBe(409)
    expect(apiErrorSchema.parse(await blocked.json()).error).toMatchObject({ code: 'DIAGNOSIS_UNCONFIRMED', message: '主诊断仍为初步' })
    const catalog = clinicalCatalogSchema.parse(
      await (await runtime.app.request('/api/his/v1/catalogs/clinical', { headers: { cookie: doctor } })).json(),
    )
    const lab = catalog.laboratory.find(item => item.id === 'lab-cbc')!
    const request = await write('laboratory-request/draft', {
      catalogItemId: lab.id, expectedDraftVersion: 0, indicationCode: lab.allowedIndicationCodes[0]!,
    }, 'PUT')
    expect(request.status).toBe(200)
    expect((await write('laboratory-request/actions/issue', { expectedDraftVersion: 1 })).status).toBe(200)
    const corrected = await write('diagnosis/draft', {
      entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary', verificationStatus: 'confirmed' }],
      expectedDraftVersion: diagnosis.diagnosisVersion,
    }, 'PUT')
    expect(corrected.status).toBe(200)
    version = confirmDiagnosisResponseSchema.parse(
      await (await write('diagnosis/actions/confirm', { expectedDraftVersion: 3 })).json(),
    ).data.encounterVersion
    for (const action of ['prescription/actions/issue', 'medication-conclusion/actions/confirm-no-medication']) {
      const pending = await write(action, { expectedDraftVersion: 1 })
      expect(pending.status).toBe(409)
      expect(apiErrorSchema.parse(await pending.json()).error.message).toContain('必要报告')
    }
  })

  it('DR-07 完诊后回顾显示签署版本、完诊时刻与四类已复核报告 · DR-08 四类报告按版本查看，草稿阻断时复核回滚，完诊一并复核 · rejects all 6 outpatient issuance commands before signing & diagnosis confirmation and keeps retired batch routes absent, preserves drafts, keeps eligibility during post-sign revision drafting, and enforces revision draft completion gate', async () => {
    const visit = await setupBreastAndChestConsultation()
    const { runtime, doctor, encounterId, outpatientCaseId } = visit
    const cashier = await signIn(runtime, 'cashier@demo.clinmesh.local')
    const encounterPath = `/api/his/v1/encounters/${encounterId}`

    const clinicalCatalog = clinicalCatalogSchema.parse(
      await (await runtime.app.request('/api/his/v1/catalogs/clinical', { headers: { cookie: doctor } })).json(),
    )
    expect(clinicalCatalog.medications.length).toBeGreaterThan(0)
    const labService = clinicalCatalog.laboratory.find(item => item.id === 'lab-cbc')!
    expect(labService).toBeDefined()
    const imagingCatalog = caseImagingServiceCatalogSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/doctor/cases/${outpatientCaseId}/imaging-services`,
        { headers: { cookie: doctor } },
      )).json(),
    )
    const imagingService = imagingCatalog.items.find(item => item.available)!.service
    const pathologyCatalog = casePathologyServiceCatalogSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/doctor/cases/${outpatientCaseId}/pathology-services`,
        { headers: { cookie: doctor } },
      )).json(),
    )
    const pathologyOffering = pathologyCatalog.items.find(item => item.available)!
    const pathologyProcedure = pathologyOffering.sourceProcedures[0]!

    // 1. Pre-gate draft saving & read-only order-set / clinical-quality preflight remain allowed
    const orderSetsPreflight = await runtime.app.request(
      `/api/his/v1/doctor/cases/${outpatientCaseId}/order-set-drafts`,
      { headers: { cookie: doctor } },
    )
    expect(orderSetsPreflight.status).toBe(200)
    const qualityPreflight = await runtime.app.request(
      `${encounterPath}/clinical-quality?gate=outpatient-prescription`,
      { headers: { cookie: doctor } },
    )
    expect(qualityPreflight.status).toBe(200)

    const initialDocDraftRes = await runtime.app.request(
      `${encounterPath}/clinical-document/draft`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: '3' },
        input: { document: defaultOutpatientGateDocument, expectedDraftVersion: 0 },
      }, 'PUT'),
    )
    expect(initialDocDraftRes.status).toBe(200)
    clinicalDocumentDraftResponseSchema.parse(await initialDocDraftRes.json())

    const labDraft = laboratoryRequestDraftResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/laboratory-request/draft`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: '3' },
        input: {
          catalogItemId: labService.id,
          expectedDraftVersion: 0,
          indicationCode: labService.allowedIndicationCodes[0]!,
        },
      }, 'PUT'),
    )).json()).data

    const examDraft = examinationRequestDraftResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/examination-request/draft`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: '3' },
        input: {
          expectedDraftVersion: 0,
          indication: '门诊初诊心律筛查',
          serviceId: 'examination-ecg-12-lead',
        },
      }, 'PUT'),
    )).json()).data

    const imagingDraft = imagingRequestDraftResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/imaging-request/draft`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: '3' },
        input: {
          expectedDraftVersion: 0,
          indication: '门诊胸部影像学基线评估',
          serviceId: imagingService.id,
        },
      }, 'PUT'),
    )).json()).data

    const pathologyDraft = pathologyRequestDraftResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/pathology-request/draft`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: '3' },
        input: {
          expectedDraftVersion: 0,
          purpose: '既往乳腺手术切片本院病理复核',
          serviceId: pathologyOffering.service.id,
          sourceProcedureReference: pathologyProcedure.sourceReference,
        },
      }, 'PUT'),
    )).json()).data

    const rxDraft = prescriptionDraftResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/prescription/draft`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: '3' },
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
      }, 'PUT'),
    )).json()).data

    // 2. All 6 current commands retain the signing gate; #777 retires batch routes.
    const assertGateBlocked = async (expectedCode: 'CLINICAL_DOCUMENT_UNSIGNED' | 'DIAGNOSIS_UNCONFIRMED', encounterVer: string) => {
      const expectedVersions = { [`Encounter/${encounterId}`]: encounterVer }
      const singleEndpoints = [
        [`${encounterPath}/laboratory-request/actions/issue`, { expectedDraftVersion: labDraft.draftVersion }],
        [`${encounterPath}/examination-request/actions/issue`, { expectedDraftVersion: examDraft.draftVersion }],
        [`${encounterPath}/imaging-request/actions/issue`, { expectedDraftVersion: imagingDraft.draftVersion }],
        [`${encounterPath}/pathology-request/actions/issue`, { expectedDraftVersion: pathologyDraft.draftVersion }],
        [`${encounterPath}/prescription/actions/issue`, { expectedDraftVersion: rxDraft.draftVersion }],
        [`${encounterPath}/medication-conclusion/actions/confirm-no-medication`, { expectedDraftVersion: rxDraft.draftVersion }],
      ] as const
      for (const [path, input] of singleEndpoints) {
        const res = await runtime.app.request(path, mutation(doctor, { expectedVersions, input }))
        expect(res.status, path).toBe(409)
        expect(apiErrorSchema.parse(await res.json()), path).toMatchObject({
          error: { code: expectedCode },
        })
      }

      const batchPayloads = [
        ['laboratory', {
          expectedDraftVersion: labDraft.draftVersion,
          resolveExistingDraft: true,
          selections: [{
            catalogItemId: labService.id,
            indicationCode: labService.allowedIndicationCodes[0]!,
            kind: 'laboratory',
            reviewedService: { id: labService.id, outpatientBilling: labService.outpatientBilling ?? null, version: labService.version },
            source: 'manual',
          }],
        }],
        ['imaging', {
          expectedDraftVersion: imagingDraft.draftVersion,
          resolveExistingDraft: true,
          selections: [{
            indication: '门诊胸部影像学基线评估',
            kind: 'imaging',
            reviewedService: { id: imagingService.id, outpatientBilling: imagingService.outpatientBilling ?? null, version: imagingService.version },
            serviceId: imagingService.id,
            source: 'manual',
          }],
        }],
        ['pathology', {
          expectedDraftVersion: pathologyDraft.draftVersion,
          resolveExistingDraft: true,
          selections: [{
            kind: 'pathology',
            purpose: '既往乳腺手术切片本院病理复核',
            reviewedService: {
              id: pathologyOffering.service.id,
              outpatientBilling: pathologyOffering.service.outpatientBilling ?? null,
              version: pathologyOffering.service.version,
            },
            serviceId: pathologyOffering.service.id,
            source: 'manual',
            sourceProcedureReference: pathologyProcedure.sourceReference,
          }],
        }],
        ['prescription', {
          expectedDraftVersion: rxDraft.draftVersion,
          resolveExistingDraft: true,
          selections: [{
            catalogItemId: 'medication-oseltamivir',
            courseDays: 5,
            doseText: '75 mg',
            frequencyCode: 'BID',
            kind: 'prescription',
            quantity: 10,
            routeCode: 'PO',
            source: 'manual',
          }],
        }],
      ] as const
      for (const [kind, input] of batchPayloads) {
        const res = await runtime.app.request(
          `/api/his/v1/doctor/cases/${outpatientCaseId}/recommendations/${kind}/actions/confirm`,
          mutation(doctor, { expectedVersions, input }),
        )
        expect(res.status, `retired batch:${kind}`).toBe(404)
      }
    }

    await assertGateBlocked('CLINICAL_DOCUMENT_UNSIGNED', '3')

    const billingBeforeGate = billingCaseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/billing/cases/${outpatientCaseId}`, { headers: { cookie: cashier } })).json(),
    )
    expect(billingBeforeGate.charges.map(charge => charge.category)).toEqual(['registration'])

    // 3. Sign initial structured clinical document, save unconfirmed diagnosis draft -> still rejected with DIAGNOSIS_UNCONFIRMED
    const rootSigned = await signInitialOutpatientDocument(runtime, doctor, outpatientCaseId)
    const unconfirmedDiagDraft = await runtime.app.request(
      `${encounterPath}/diagnosis/draft`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: rootSigned.encounterVersion },
        input: {
          entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary' }],
          expectedDraftVersion: 0,
        },
      }, 'PUT'),
    )
    expect(unconfirmedDiagDraft.status).toBe(200)
    diagnosisDraftResponseSchema.parse(await unconfirmedDiagDraft.json())

    await assertGateBlocked('DIAGNOSIS_UNCONFIRMED', rootSigned.encounterVersion)

    // 4. Confirm primary diagnosis -> gate opens; subsequent revision drafts of document & diagnosis do NOT revoke eligibility
    const confirmed = await confirmPrimaryOutpatientDiagnosis(
      runtime,
      doctor,
      outpatientCaseId,
      'diagnosis-influenza',
    )
    const currentDetailAfterConfirm = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${outpatientCaseId}`, { headers: { cookie: doctor } })).json(),
    )
    const interimRevisionSave = await runtime.app.request(
      `${encounterPath}/clinical-document/draft`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: confirmed.encounterVersion },
        input: {
          document: {
            ...defaultOutpatientGateDocument,
            assessment: '首签后正在整理补充评估（尚未签署修订版）。',
          },
          expectedDraftVersion: currentDetailAfterConfirm.clinicalDocument!.draft!.version,
        },
      }, 'PUT'),
    )
    expect(interimRevisionSave.status).toBe(200)
    const interimRevisionDraft = clinicalDocumentDraftResponseSchema.parse(await interimRevisionSave.json()).data

    const secondDiagDraftRes = await runtime.app.request(
      `${encounterPath}/diagnosis/draft`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: confirmed.encounterVersion },
        input: {
          entries: [
            { catalogItemId: 'diagnosis-influenza', role: 'primary' },
            { catalogItemId: 'diagnosis-fever', role: 'secondary' },
          ],
          expectedDraftVersion: confirmed.diagnosisVersion,
        },
      }, 'PUT'),
    )
    expect(secondDiagDraftRes.status).toBe(200)
    const secondDiagDraft = diagnosisDraftResponseSchema.parse(await secondDiagDraftRes.json()).data

    // Issue all 4 investigation modalities + prescription while both revision drafts are active!
    const expectedAfterConfirm = { [`Encounter/${encounterId}`]: confirmed.encounterVersion }
    const issuedLab = issueLaboratoryRequestResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/laboratory-request/actions/issue`,
      mutation(doctor, { expectedVersions: expectedAfterConfirm, input: { expectedDraftVersion: labDraft.draftVersion } }),
    )).json()).data.request
    const issuedExam = issueExaminationRequestResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/examination-request/actions/issue`,
      mutation(doctor, { expectedVersions: expectedAfterConfirm, input: { expectedDraftVersion: examDraft.draftVersion } }),
    )).json()).data.request
    const issuedImaging = issueImagingRequestResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/imaging-request/actions/issue`,
      mutation(doctor, { expectedVersions: expectedAfterConfirm, input: { expectedDraftVersion: imagingDraft.draftVersion } }),
    )).json()).data.request
    const issuedPathology = issuePathologyRequestResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/pathology-request/actions/issue`,
      mutation(doctor, { expectedVersions: expectedAfterConfirm, input: { expectedDraftVersion: pathologyDraft.draftVersion } }),
    )).json()).data.request
    const issuedPrescription = issuePrescriptionResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/prescription/actions/issue`,
      mutation(doctor, { expectedVersions: expectedAfterConfirm, input: { expectedDraftVersion: rxDraft.draftVersion } }),
    )).json()).data.prescriptions[0]!
    expect(issuedPrescription.status).toBe('signed')

    // Pay & dispatch all 4 investigations and acknowledge reports
    for (const [category, chargeItemId] of [
      ['laboratory', issuedLab.billing!.chargeItemId],
      ['examination', issuedExam.billing!.chargeItemId],
      ['imaging', issuedImaging.billing!.chargeItemId],
      ['pathology', issuedPathology.billing!.chargeItemId],
    ] as const) {
      await payOutpatientInvestigation(runtime, {
        caseId: outpatientCaseId,
        category,
        chargeItemId,
      })
    }
    await dispatchAll(runtime)

    const reportedDetail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${outpatientCaseId}`, { headers: { cookie: doctor } })).json(),
    )
    const reports = (['laboratory', 'examination', 'imaging', 'pathology'] as const).map(category => {
      const requests = reportedDetail[`${category}Requests`]!.requests
      expect(requests).toHaveLength(1)
      return requests.find(request => request.status === 'reported')!.report!
    })
    const completion = async () => encounterCompletionPreviewSchema.parse(
      await (await runtime.app.request(`${encounterPath}/completion`, { headers: { cookie: doctor } })).json(),
    )
    expect((await completion()).reports?.map(item => item.status)).toEqual(Array(4).fill('待查看'))
    const imagingReport = reportedDetail.imagingRequests!.requests.find(request => request.id === issuedImaging.id)!
    const pathologyReport = reportedDetail.pathologyRequests!.requests.find(request => request.id === issuedPathology.id)!
    // Discard pending diagnosis draft so only the post-sign clinical document revision draft remains pending
    await runtime.app.request(
      `${encounterPath}/diagnosis/draft`,
      mutation(doctor, {
        expectedVersions: expectedAfterConfirm,
        input: { entries: [], expectedDraftVersion: secondDiagDraft.draftVersion },
      }, 'PUT'),
    )

    // 5. Post-sign clinical document revision draft blocks encounter.complete via no-pending-drafts
    const blockedPreview = encounterCompletionPreviewSchema.parse(
      await (await runtime.app.request(`${encounterPath}/completion`, { headers: { cookie: doctor } })).json(),
    )
    expect(blockedPreview.canComplete).toBe(false)
    expect(blockedPreview.items.find(item => item.code === 'no-pending-drafts')).toMatchObject({
      status: 'incomplete',
      target: 'clinical-document',
    })
    const blockedComplete = await runtime.app.request(
      `${encounterPath}/actions/complete`,
      mutation(doctor, { expectedVersions: expectedAfterConfirm, input: {} }),
    )
    expect(blockedComplete.status).toBe(409)
    expect(apiErrorSchema.parse(await blockedComplete.json())).toMatchObject({
      error: { code: 'ENCOUNTER_COMPLETION_BLOCKED' },
    })

    // Reverting post-sign revision draft back to root signed content clears no-pending-drafts
    const revertedDraft = clinicalDocumentDraftResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/clinical-document/draft`,
      mutation(doctor, {
        expectedVersions: expectedAfterConfirm,
        input: {
          document: defaultOutpatientGateDocument,
          expectedDraftVersion: interimRevisionDraft.draftVersion,
        },
      }, 'PUT'),
    )).json()).data
    const clearedPreview = encounterCompletionPreviewSchema.parse(
      await (await runtime.app.request(`${encounterPath}/completion`, { headers: { cookie: doctor } })).json(),
    )
    expect(clearedPreview.items.find(item => item.code === 'no-pending-drafts')?.status).toBe('complete')

    // Insert imaging + pathology report summaries into revision draft, then sign Composition v2 via clinical-document.revise
    const revisedDocument = {
      ...defaultOutpatientGateDocument,
      familyHistory: '',
      assessment: '结合血常规、心电图、胸片及乳腺切片会诊结果更新临床评估。',
      auxiliaryExamination: `${imagingService.name}（放射报告第 1 版）：${imagingReport.report!.impression}\n${pathologyOffering.service.name}（病理会诊报告第 1 版）：${pathologyReport.report!.diagnosis}`,
      disposition: '予奥司他韦抗病毒治疗，乳腺术后随访管理。',
      followUp: '5 天后门诊复查，不适随诊。',
    }
    clinicalDocumentDraftResponseSchema.parse(await (await runtime.app.request(
      `${encounterPath}/clinical-document/draft`,
      mutation(doctor, {
        expectedVersions: expectedAfterConfirm,
        input: {
          document: revisedDocument,
          expectedDraftVersion: revertedDraft.draftVersion,
        },
      }, 'PUT'),
    )).json())
    const blockedAgain = encounterCompletionPreviewSchema.parse(
      await (await runtime.app.request(`${encounterPath}/completion`, { headers: { cookie: doctor } })).json(),
    )
    expect(blockedAgain.items.find(item => item.code === 'no-pending-drafts')?.status).toBe('incomplete')

    const reviseRes = await runtime.app.request(
      `/api/his/v1/clinical-documents/${rootSigned.compositionId}/actions/revise`,
      mutation(doctor, {
        expectedVersions: {
          [`Composition/${rootSigned.compositionId}`]: rootSigned.compositionVersion,
          [`Encounter/${encounterId}`]: confirmed.encounterVersion,
        },
        input: {
          document: revisedDocument,
          reason: '检验检查及病理会诊报告回传后补充辅助检查摘要与处置方案',
        },
      }),
    )
    expect(reviseRes.status, await reviseRes.clone().text()).toBe(200)
    const revised = clinicalDocumentRevisionResponseSchema.parse(await reviseRes.json()).data
    expect(revised.revisionNumber).toBe(2)
    expect(revised.revisionOfCompositionId).toBe(rootSigned.compositionId)

    for (const report of reports) {
      const view = await runtime.app.request(`${encounterPath}/reports/actions/view`, mutation(doctor, {
        input: { reportId: report.diagnosticReportId, version: report.diagnosticReportVersion },
      }))
      expect(view.status, await view.clone().text()).toBe(200)
    }

    const changeset = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${outpatientCaseId}`, { headers: { cookie: doctor } },
    )).json()).changeset!
    const note = changeset.groups.find(group => group.groupKind === 'clinical-note')!
    expect(note.reportSummary?.sources.map(source => source.reportId).sort()).toEqual(reports.map(report => report.diagnosticReportId).sort())
    const review = encounterReviewResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${outpatientCaseId}/encounter-review`, { headers: { cookie: doctor } },
    )).json())
    for (const report of reports) {
      expect(review.timeline.find(item => item.sourceRef === `DiagnosticReport/${report.diagnosticReportId}`)?.body).toContain('已查看待复核')
    }
    expect(note.payload.auxiliaryExamination).toBeUndefined()
    const reportChoices = note.reportSummary!.sources.map(({ reportId, version }) => ({ reportId, version, action: 'adopt' }))
    const adopted = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', mutation(doctor, { input: {
      subjectKind: 'outpatient', subjectId: outpatientCaseId, expectedRev: changeset.rev,
      edits: [{ groupId: note.groupId, groupKind: note.groupKind, reportChoices }],
    } }))
    expect(adopted.status, await adopted.clone().text()).toBe(200)
    const blocked = await runtime.app.request(`${encounterPath}/actions/complete`,
      mutation(doctor, { expectedVersions: expectedAfterConfirm, input: {} }))
    expect(blocked.status, await blocked.clone().text()).toBe(409)
    expect(apiErrorSchema.parse(await blocked.json()).error.code).toBe('ENCOUNTER_COMPLETION_BLOCKED')
    expect((await completion()).reports?.map(item => item.status)).toEqual(Array(4).fill('已查看待复核'))
    // 医生已手写签署第二版，明确放弃重复的已采纳草稿。
    const discard = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', mutation(doctor, { input: {
      subjectKind: 'outpatient', subjectId: outpatientCaseId, expectedRev: changeset.rev + 1,
      edits: [{ action: 'discard-group', groupId: note.groupId, groupKind: note.groupKind }],
    } }))
    expect(discard.status, await discard.clone().text()).toBe(200)
    const readyPreview = encounterCompletionPreviewSchema.parse(
      await (await runtime.app.request(`${encounterPath}/completion`, { headers: { cookie: doctor } })).json(),
    )
    expect(readyPreview.reports?.map(item => item.status)).toEqual(Array(4).fill('已查看待复核'))
    expect(readyPreview.canComplete).toBe(true)

    const completedRes = await runtime.app.request(
      `${encounterPath}/actions/complete`,
      mutation(doctor, { expectedVersions: expectedAfterConfirm, input: {} }),
    )
    expect(completedRes.status).toBe(200)
    const receipt = encounterCompletionResponseSchema.parse(await completedRes.json())
    expect(receipt.effects.filter(effect => effect.reference.startsWith('ReportAcknowledgement/'))).toHaveLength(4)
    expect((await completion()).reports?.map(item => item.status)).toEqual(Array(4).fill('已复核'))

    const completedDetail = doctorCompletedCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/completed-cases/${outpatientCaseId}`, { headers: { cookie: doctor } })).json(),
    )
    const afterCompletion = await runtime.app.request(
      `/api/his/v1/doctor/cases/${outpatientCaseId}/encounter-review`, { headers: { cookie: doctor } },
    )
    expect(afterCompletion.status, await afterCompletion.clone().text()).toBe(200)
    const history = encounterReviewResponseSchema.parse(await afterCompletion.json())
    expect(history.timeline.find(item => item.category === 'completion')?.at).toBe(completedDetail.completedAt)
    expect(history.recordChanges).toEqual(review.recordChanges.filter(item => item.id.startsWith('signed:')))
    expect(history.recordChanges).toContainEqual(expect.objectContaining({
      field: 'familyHistory', previousValue: defaultOutpatientGateDocument.familyHistory,
      currentValue: '', sourceKind: 'unknown', status: 'unknown', actorLabel: '医生签署 · 第 2 版 · 未知',
    }))
    expect(history.recordChanges).toContainEqual(expect.objectContaining({
      field: 'menstrualHistory', fieldLabel: '月经史', currentValue: defaultOutpatientGateDocument.menstrualHistory,
      sourceKind: 'doctor-edit', status: 'manual',
    }))
    for (const report of reports) {
      expect(history.timeline.find(item => item.sourceRef === `DiagnosticReport/${report.diagnosticReportId}`)?.body).toContain('已复核')
    }
    expect(completedDetail.clinicalDocuments).toHaveLength(2)
    expect(completedDetail.clinicalDocuments.at(-1)?.content).toMatchObject({
      auxiliaryExamination: revisedDocument.auxiliaryExamination,
      disposition: revisedDocument.disposition,
    })
  })

  it('allows confirm-no-medication after signing & primary diagnosis confirmation and keeps legacy non-Consultation outpatient path unchanged', async () => {
    const visit = await setupBreastAndChestConsultation()
    const { runtime, doctor, encounterId, outpatientCaseId } = visit
    await signInitialOutpatientDocument(runtime, doctor, outpatientCaseId)
    const confirmed = await confirmPrimaryOutpatientDiagnosis(runtime, doctor, outpatientCaseId, 'diagnosis-influenza')
    const noMedRes = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/medication-conclusion/actions/confirm-no-medication`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: confirmed.encounterVersion },
        input: { expectedDraftVersion: 0 },
      }),
    )
    expect(noMedRes.status).toBe(200)
    confirmNoMedicationResponseSchema.parse(await noMedRes.json())

    // Completed no-medication Encounter keeps outpatient_case.status='first-visit', and post-completion clinical-document.revise must NOT mutate clinical_document_draft
    const completedNoMedRes = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/actions/complete`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: confirmed.encounterVersion },
        input: {},
      }),
    )
    expect(completedNoMedRes.status).toBe(200)
    const completedNoMed = encounterCompletionResponseSchema.parse(await completedNoMedRes.json()).data
    const draftRowBeforePostCompleteRevise = runtime.database.driver.prepare(
      'SELECT version, content_json FROM clinical_document_draft WHERE case_id = ?',
    ).get(outpatientCaseId)
    const completedNoMedDetail = doctorCompletedCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/completed-cases/${outpatientCaseId}`, { headers: { cookie: doctor } })).json(),
    )
    const rootDoc = completedNoMedDetail.clinicalDocuments.at(-1)!
    const postCompleteReviseRes = await runtime.app.request(
      `/api/his/v1/clinical-documents/${rootDoc.compositionId}/actions/revise`,
      mutation(doctor, {
        expectedVersions: {
          [`Composition/${rootDoc.compositionId}`]: rootDoc.compositionVersion,
          [`Encounter/${encounterId}`]: completedNoMed.encounterVersion,
        },
        input: {
          document: {
            ...rootDoc.content,
            followUp: '完诊后病历归档勘误补充随访说明。',
          },
          reason: '完诊后补充随访文字勘误。',
        },
      }),
    )
    expect(postCompleteReviseRes.status, await postCompleteReviseRes.clone().text()).toBe(200)
    clinicalDocumentRevisionResponseSchema.parse(await postCompleteReviseRes.json())
    const draftRowAfterPostCompleteRevise = runtime.database.driver.prepare(
      'SELECT version, content_json FROM clinical_document_draft WHERE case_id = ?',
    ).get(outpatientCaseId)
    expect(draftRowAfterPostCompleteRevise).toEqual(draftRowBeforePostCompleteRevise)

    // Legacy non-Consultation registration path remains compatible without structured clinical document or DiagnosisConfirmation
    const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const triageNurse = await signIn(runtime, 'triage@demo.clinmesh.local')
    const createdPatient = createPatientResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/patients',
      mutation(registrar, {
        expectedVersions: {},
        input: {
          birthDate: '1988-06-15',
          gender: 'male',
          identifier: 'CM-LEGACY-515',
          name: '合成兼容路径患者',
        },
      }),
    )).json()).data.patient
    const regCatalog = registrationCatalogSchema.parse(
      await (await runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: registrar } })).json(),
    )
    const registered = registrationResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/registrations/actions/register',
      mutation(registrar, {
        expectedVersions: { [`Patient/${createdPatient.id}`]: createdPatient.versionId },
        input: {
          departmentId: regCatalog.departments[0]!.id,
          locationId: regCatalog.locations[0]!.id,
          patientId: createdPatient.id,
          visitDate: regCatalog.virtualDate,
          visitTypeId: regCatalog.visitTypes[0]!.id,
        },
      }),
    )).json()).data
    const triaged = triageResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`,
      mutation(triageNurse, {
        expectedVersions: {
          [`Encounter/${registered.encounterId}`]: '1',
          [`Task/${registered.queueTaskId}`]: '1',
        },
        input: {
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 78, systolicMmHg: 120 },
          chiefComplaint: '兼容路径咽痛两天',
          oxygenSaturationPct: 98,
          pulseBpm: 76,
          respirationBpm: 18,
          temperatureC: 37.8,
        },
      }),
    )).json()).data
    startVisitResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${registered.encounterId}/actions/start-first-visit`,
      mutation(doctor, {
        expectedVersions: {
          [`Encounter/${registered.encounterId}`]: '2',
          [`Task/${triaged.doctorTaskId}`]: '1',
        },
        input: {},
      }),
    )).json())
    firstVisitDraftResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${registered.encounterId}/drafts/first-visit`,
      mutation(doctor, {
        expectedVersions: { [`Encounter/${registered.encounterId}`]: '3' },
        input: {
          assessment: '首期兼容路径发热待查',
          expectedDraftVersion: 0,
          historyOfPresentIllness: '咽痛伴低热两天。',
        },
      }, 'PUT'),
    )).json())
    const legacyLabOrder = await runtime.app.request(
      `/api/his/v1/encounters/${registered.encounterId}/actions/issue-laboratory-order`,
      mutation(doctor, {
        expectedVersions: {
          [`Encounter/${registered.encounterId}`]: '3',
          [`Task/${triaged.doctorTaskId}`]: '2',
        },
        input: { catalogItemId: 'lab-cbc', expectedDraftVersion: 1, indicationCode: 'fever' },
      }),
    )
    expect(legacyLabOrder.status, await legacyLabOrder.clone().text()).toBe(200)
    laboratoryOrderResponseSchema.parse(await legacyLabOrder.json())
  })
})
