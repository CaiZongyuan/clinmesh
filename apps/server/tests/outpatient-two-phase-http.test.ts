import { documentReviewResponseSchema } from '@clinmesh/contracts/external-documents'
import { readClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mutation } from './fixtures/imaging-scenario.ts'
import { buildDsapReferenceDb, dsapReferenceReleaseId } from './fixtures/dsap-browser.ts'
import { apiErrorSchema, caseLaboratoryCatalogSearchSchema, confirmDiagnosisResponseSchema, doctorCaseDetailSchema, encounterCompletionPreviewSchema, type ClinicalDocumentContent, type DiagnosisDraftEntry } from '@clinmesh/contracts/his'
import { expect, it, type TestContext } from 'vitest'
import { dispatchAutomaticInvestigation, setupConsultedCoronaryCase } from './fixtures/advice-case.ts'
import { defaultOutpatientGateDocument, signInitialOutpatientDocument } from './fixtures/outpatient-order-gate.ts'
import { coronaryTurn } from './fixtures/previsit-turn.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

async function start(context: TestContext, includeTroponin = false) {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-two-phase-'))
  const runtime = await createTestClinMeshRuntime({
    ...(includeTroponin ? { referenceDatabasePath: await buildDsapReferenceDb(root), activeReferenceReleaseId: dsapReferenceReleaseId } : {}),
    consultationModel: 'controlled-advice-model',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        if (input.schemaName === 'previsit_intake') return coronaryTurn(input)
        return { model: input.model, content: JSON.stringify({ summaryZh: '无新增信息', proposals: [] }) }
      },
    },
    authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-key-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters', databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!', migrationMode: 'apply', trustedOrigins: ['http://localhost'],
  })
  context.onTestFinished(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const visit = await setupConsultedCoronaryCase(runtime, 'chest-b', '最近三个星期上坡会胸口发紧，停下来就好。', true)
  const { doctor, caseId, get } = visit
  const detail = async () => doctorCaseDetailSchema.parse(await get('/api/his/v1/doctor/cases/' + caseId))
  const first = await signInitialOutpatientDocument(runtime, doctor, caseId, {
    chiefComplaint: '胸部不适三周', assessment: '胸痛待查', disposition: '', followUp: '',
  })
  expect((await detail()).clinicalDocument?.signed).toMatchObject([{
    revisionNumber: 1, content: { assessment: '胸痛待查', disposition: '', followUp: '' },
  }])
  return { ...visit, runtime, detail, first }
}

it('首版可暂缓处置与随访', async context => {
  await start(context)
})

async function reported(context: TestContext, catalogItemId: string, includeTroponin = false, correctBeforeReport = false) {
  const visit = await start(context, includeTroponin)
  const { runtime, doctor, encounterId, get, post, detail } = visit
  const path = '/api/his/v1/encounters/' + encounterId
  const preview = async () => encounterCompletionPreviewSchema.parse(await get(path + '/completion'))
  const version = (v: string) => ({ ['Encounter/' + encounterId]: v })
  async function put(suffix: string, input: object, v: string) {
    const response = await runtime.app.request(path + suffix, mutation(doctor, { expectedVersions: version(v), input }, 'PUT'))
    expect(response.status, await response.clone().text()).toBe(200)
  }
  async function diagnose(entries: DiagnosisDraftEntry[]) {
    const current = await detail()
    const v = current.encounter.versionId
    const expectedDraftVersion = current.diagnosis?.draftVersion ?? 0
    await put('/diagnosis/draft', { expectedDraftVersion, entries }, v)
    const res = await post(path + '/diagnosis/actions/confirm', doctor, {
      expectedVersions: version(v), input: { expectedDraftVersion: expectedDraftVersion + 1 },
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return confirmDiagnosisResponseSchema.parse(await res.json()).data
  }
  async function revise(updates: Partial<ClinicalDocumentContent>, reason = '本次检查已回报') {
    const current = await detail()
    const latest = current.clinicalDocument!.signed.at(-1)!
    return post('/api/his/v1/clinical-documents/' + latest.compositionId + '/actions/revise', doctor, {
      expectedVersions: { ...version(current.encounter.versionId), ['Composition/' + latest.compositionId]: latest.compositionVersion },
      input: { reason, document: { ...defaultOutpatientGateDocument, ...updates } },
    })
  }
  if (correctBeforeReport) {
    const correction = await revise({ assessment: '胸痛待查' }, '报告前勘误并补记检查计划')
    expect(correction.status, await correction.clone().text()).toBe(200)
    expect((await detail()).clinicalDocument!.requiresReportUpdate).toBeUndefined()
  }
  const initial = await diagnose([{ catalogItemId, role: 'primary', verificationStatus: 'provisional' }])
  expect((await preview()).items.find(item => item.target === 'diagnosis')?.status).toBe('incomplete')
  await put('/examination-request/draft', {
    expectedDraftVersion: 0, indication: '胸部不适评估', serviceId: 'examination-ecg-12-lead',
  }, initial.encounterVersion)
  const issued = await post(path + '/examination-request/actions/issue', doctor, {
    expectedVersions: version(initial.encounterVersion), input: { expectedDraftVersion: 1 },
  })
  expect(issued.status, await issued.clone().text()).toBe(200)
  if (includeTroponin) {
    const search = caseLaboratoryCatalogSearchSchema.parse(await get(
      '/api/his/v1/doctor/cases/' + visit.caseId + '/reference-catalogs/laboratory?query=2100404B&page=1&pageSize=20',
    ))
    const item = search.items.find(candidate => candidate.referenceConcept?.code === '2100404B')!
    await put('/laboratory-request/draft', {
      catalogItemId: item.id, expectedDraftVersion: 0, indicationCode: 'clinical-evaluation',
    }, initial.encounterVersion)
    const lab = await post(path + '/laboratory-request/actions/issue', doctor, {
      expectedVersions: version(initial.encounterVersion), input: { expectedDraftVersion: 1 },
    })
    expect(lab.status, await lab.clone().text()).toBe(200)
  }
  await dispatchAutomaticInvestigation(runtime)
  if (includeTroponin) await dispatchAutomaticInvestigation(runtime)
  const { reports } = await preview()
  expect(reports?.length).toBe(includeTroponin ? 2 : 1)
  const sources = reports!.map(({ reportId, version }) => ({ reportId, version }))
  expect((await detail()).clinicalDocument!.requiresReportUpdate).toBe(true)
  for (const source of sources) {
    expect((await post(path + '/reports/actions/view', doctor, { input: source })).status).toBe(200)
  }
  return { ...visit, preview, diagnose, sources, revise, path, version }
}

it('报告回传后第二版逐项更新评估、处置和随访，不得只改一部分', async context => {
  const { revise, detail } = await reported(context, 'diagnosis-dyslipidemia')
  for (const [field, value, label] of [
    ['assessment', ' 胸痛待查 ', '评估'], ['disposition', '', '处置'], ['followUp', '', '随访'],
  ] as const) {
    const result = await revise({ [field]: value })
    expect(result.status).toBe(409)
    expect(apiErrorSchema.parse(await result.json()).error.message).toContain(label)
    expect((await detail()).clinicalDocument?.signed).toHaveLength(1)
  }
})

it('报告前勘误到第二版，报告回传后第三版须相对第二版逐项更新，第四版可单独勘误', async context => {
  const { revise, detail } = await reported(context, 'diagnosis-dyslipidemia', false, true)
  const before = (await detail()).clinicalDocument!.signed
  expect(before).toMatchObject([{ revisionNumber: 1 }, { revisionNumber: 2, content: {
    assessment: '胸痛待查', disposition: defaultOutpatientGateDocument.disposition, followUp: defaultOutpatientGateDocument.followUp,
  } }])
  const updated = { assessment: '结合心电图继续评估胸痛', disposition: '暂缓用药并记录症状', followUp: '一周后复诊' }
  for (const [field, label] of [['assessment', '评估'], ['disposition', '处置'], ['followUp', '随访']] as const) {
    const result = await revise({ ...updated, [field]: ' ' + before[1]!.content[field] + ' ' })
    expect(result.status).toBe(409)
    expect(apiErrorSchema.parse(await result.json()).error).toMatchObject({ code: 'WORKFLOW_CONFLICT', message: '请更新' + label })
    expect((await detail()).clinicalDocument!.signed).toEqual(before)
  }
  const signed = await revise(updated)
  expect(signed.status, await signed.clone().text()).toBe(200)
  expect((await detail()).clinicalDocument!.requiresReportUpdate).toBeUndefined()
  const correction = await revise({ ...updated, chiefComplaint: '活动后胸部不适三周' }, '勘误主诉')
  expect(correction.status, await correction.clone().text()).toBe(200)
  expect((await detail()).clinicalDocument!.signed).toMatchObject([
    ...before, { revisionNumber: 3, content: updated },
    { revisionNumber: 4, content: { ...updated, chiefComplaint: '活动后胸部不适三周' } },
  ])
})

async function complete(visit: Awaited<ReturnType<typeof reported>>, assessment: string, entries: DiagnosisDraftEntry[]) {
  const { caseId, get, post, doctor, detail, path, version, diagnose, preview } = visit
  const subject = { subjectKind: 'outpatient', subjectId: caseId }
  const read = async () => readClinicalChangesetResponseSchema.parse(await get(
    '/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=' + caseId,
  )).changeset!
  const command = (action: string, input: object) => post('/api/his/v1/clinical-changesets/actions/' + action, doctor, {
    input: { ...subject, ...input },
  })
  const updates = { assessment, disposition: '无需用药，规律作息，适量运动。', followUp: '症状反复时复诊，持续胸痛立即急诊。' }
  const edit = await command('edit', { expectedRev: (await read()).rev, edits: [{
    groupKind: 'clinical-note', operations: Object.entries(updates).map(([key, value]) => ({
      kind: 'set', fieldPath: 'clinicalNote.' + key, value,
    })),
  }] })
  expect(edit.status, await edit.clone().text()).toBe(200)
  const draft = await read()
  const input = { expectedRev: draft.rev, selectedGroupIds: [draft.groups.find(group => group.groupKind === 'clinical-note')!.groupId] }
  const signPreview = previewClinicalChangesetSignResponseSchema.parse(await (await command('preview-sign', input)).json())
  const signed = await command('sign', { ...input, previewDigest: signPreview.payloadDigest, confirmReportReview: true })
  expect(signed.status, await signed.clone().text()).toBe(200)
  const documents = (await detail()).clinicalDocument!.signed
  expect(documents).toMatchObject([
    { revisionNumber: 1, content: { assessment: '胸痛待查', disposition: '', followUp: '' } },
    { revisionNumber: 2, content: updates, originSnapshot: { fieldOrigins: {
      'clinicalNote.assessment': { sourceKind: 'doctor-edit' },
    } } },
  ])
  const blocked = await preview()
  expect(blocked.canComplete).toBe(false)
  expect(blocked.items.find(item => item.code === 'primary-diagnosis-confirmed')?.status).toBe('incomplete')
  const refused = await post(path + '/actions/complete', doctor, { expectedVersions: version(blocked.encounterVersion), input: {} })
  expect(refused.status).toBe(409)
  expect(apiErrorSchema.parse(await refused.json()).error.code).toBe('ENCOUNTER_COMPLETION_BLOCKED')
  const diagnosis = await diagnose(entries)
  const expectedVersions = version(diagnosis.encounterVersion)
  const conclusion = await post(path + '/medication-conclusion/actions/confirm-no-medication', doctor, {
    expectedVersions, input: { expectedDraftVersion: 0 },
  })
  expect(conclusion.status, await conclusion.clone().text()).toBe(200)
  const current = await preview()
  expect(current.canComplete, JSON.stringify(current.items)).toBe(true)
  const completed = await post(path + '/actions/complete', doctor, { expectedVersions: version(current.encounterVersion), input: {} })
  expect(completed.status, await completed.clone().text()).toBe(200)
  const final = await detail()
  expect(final.clinicalDocument?.signed).toEqual(documents)
  return final.diagnosis!.confirmation!.entries
}

it('DR-10 仅血脂异常为已确认主诊断也可按通用门禁完诊', async context => {
  const visit = await reported(context, 'diagnosis-dyslipidemia')
  const result = await complete(visit, '血脂异常，胸部不适原因仍待查。', [
    { catalogItemId: 'diagnosis-dyslipidemia', role: 'primary', verificationStatus: 'confirmed' },
  ])
  expect(result).toMatchObject([{ code: 'E78.5', role: 'primary', verificationStatus: 'confirmed' }])
})

it('DR-09 阴性例以已确认胸痛完诊，排除冠心病并保留外院采信与本院报告依据', async context => {
  const visit = await reported(context, 'diagnosis-chest-pain', true)
  const { doctor, post, caseId, patientId, materialReceipt, sources, first } = visit
  const reviewed = await post('/api/his/v1/doctor/cases/' + caseId + '/external-documents/review', doctor, {
    input: { ...materialReceipt, patientId, metric: 'external-report-finding', decision: 'verify-and-adopt', page: 2 },
  })
  const accepted = documentReviewResponseSchema.parse(await reviewed.json()).data
  const evidence = [
    { kind: 'external' as const, documentId: accepted.documentId, version: accepted.version, factId: accepted.factId! },
    ...sources.map(source => ({ kind: 'report' as const, ...source })),
  ]
  const history = [{ kind: 'section' as const, compositionId: first.compositionId, field: 'historyOfPresentIllness' as const }]
  const current = await visit.detail()
  for (const invalid of [
    { kind: 'external', documentId: accepted.documentId, version: accepted.version + 1, factId: accepted.factId },
    { kind: 'report', reportId: sources.find(source => source.version === '1')!.reportId, version: '99' },
    { kind: 'section', compositionId: first.compositionId, field: 'disposition' },
  ]) {
    const rejected = await visit.runtime.app.request(visit.path + '/diagnosis/draft', mutation(doctor, {
      expectedVersions: visit.version(current.encounter.versionId),
      input: { expectedDraftVersion: current.diagnosis!.draftVersion, entries: [{
        catalogItemId: 'diagnosis-chest-pain', role: 'primary', verificationStatus: 'confirmed', evidence: [invalid],
      }] },
    }, 'PUT'))
    expect(rejected.status).toBe(409)
    expect(apiErrorSchema.parse(await rejected.json()).error.message).toBe('诊断依据不可用，请重新核对。')
  }
  const result = await complete(visit, '胸痛，结合外院冠脉 CTA 与本院心电图排除冠心病。', [
    { catalogItemId: 'diagnosis-chest-pain', role: 'primary', verificationStatus: 'confirmed', evidence: history },
    { catalogItemId: 'diagnosis-coronary-heart-disease', role: 'secondary', verificationStatus: 'refuted', evidence },
  ])
  expect(result).toMatchObject([
    { code: 'R07.4', role: 'primary', verificationStatus: 'confirmed', evidence: history },
    { code: 'I25.1', role: 'secondary', verificationStatus: 'refuted', evidence },
  ])
})
