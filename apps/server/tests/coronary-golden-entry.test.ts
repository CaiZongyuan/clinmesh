import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { intakeViewSchema } from '@clinmesh/contracts/patient-channel'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { commandResponseSchema, registrationCatalogSchema, scenarioStateSchema, triageResponseSchema } from '@clinmesh/contracts/his'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { startSyntheticCaseResultSchema, syntheticCaseRegistrationListSchema } from '@clinmesh/contracts/scenario'
import { expect, it } from 'vitest'
import { signIn } from './fixtures/imaging-scenario.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

for (const mode of ['offline', 'model', 'invalid', 'correction']) {
const changeSubject = mode === 'correction'
it(mode === 'invalid' ? 'AI 返回额外字段时仅保留有来源的合成开场' : mode === 'model' ? 'AI 患者只根据自知内容补答，模型不可读取报告或隐藏事实' : changeSubject ? '主体更正后接诊不沿用亲属的胸闷线索'
  : '管理员只准备冠心病门诊，登记员带出专病号，正式接诊才采用冠心病包', async context => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-coronary-entry-'))
  const calls: unknown[] = []
  const runtime = await createTestClinMeshRuntime({
    ...((mode === 'model' || mode === 'invalid') && {
      consultationModel: 'controlled-intake',
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          if (input.schemaName !== 'previsit_patient') throw new Error('仅测试模拟患者')
          calls.push(input.userPayload)
          return { model: input.model, content: JSON.stringify(mode === 'invalid' ? { answers: ['medicationMemory'], fabricated: '伪造回答' } : { answers: ['symptomExperience', 'medicationMemory'] }) }
        },
      },
    }),
    authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-key-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters', databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!', migrationMode: 'apply', trustedOrigins: ['http://localhost'],
  })
  context.onTestFinished(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const admin = await signIn(runtime)
  const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local')
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const get = async (path: string, cookie = registrar) =>
    (await runtime.app.request(path, { headers: { cookie } })).json()
  const post = (path: string, cookie: string, body: unknown) => runtime.app.request(path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'idempotency-key': randomUUID() },
  })
  const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  const selection = { draftId: 'chest-a', version: '2026-12-15.r1', runId: randomUUID(), participation: 'human' }
  const prepare = (cookie: string, choice = selection) => post('/api/sim/v1/synthetic-cases/golden-pack/prepare', cookie, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: choice },
  })
  expect((await prepare(admin, { ...selection, version: 'obsolete' })).ok).toBe(false)
  expect((await prepare(registrar)).status).toBe(403)
  const response = await prepare(admin)
  expect(response.status, await response.clone().text()).toBe(200)
  const prepared = authoredCasePackPrepareResponseSchema.parse(await response.json()).data
  expect(prepared.cases).toMatchObject([{ draftId: 'chest-a', case: { status: 'brief-ready' } }])
  expect((await prepare(admin)).status).toBe(200)
  const queue = async () => syntheticCaseRegistrationListSchema.parse(await get('/api/his/v1/registration/synthetic-cases'))
  const items = (await queue()).items
  expect(items).toMatchObject([{ caseId: prepared.cases[0]!.case!.caseId, suggestedVisitTypeId: 'visit-specialist-cad' }])
  const patient = items[0]!
  const catalog = async () => registrationCatalogSchema.parse(await get('/api/his/v1/catalogs/registration'))
  const choices = await catalog()
  expect(choices.visitTypes.map(item => item.id)).toEqual(['visit-general', 'visit-specialist-cad'])
  const register = (patient: typeof items[number]) => post('/api/his/v1/synthetic-cases/' + patient.caseId + '/actions/start-outpatient-visit', registrar, {
    activeBriefRevision: patient.activeBriefRevision, departmentId: choices.departments[0]!.id,
    expectedCaseRevision: patient.caseRevision, locationId: choices.locations[0]!.id,
    visitDate: choices.virtualDate, visitTypeId: patient.suggestedVisitTypeId,
  })
  const start = await register(patient)
  expect(start.status, await start.clone().text()).toBe(200)
  const receipt = commandResponseSchema(startSyntheticCaseResultSchema).parse(await start.json())
  const visit = receipt.data
  expect(receipt.effects
    .some(effect => effect.reference.startsWith('PatientPackBinding/'))).toBe(false)
  const complaint = changeSubject ? '上楼胸闷，三个月，休息后缓解' : '最近三个星期上坡或者走快了就胸口发紧，停下来两三分钟就好了。上个月体检说胆固醇偏高。'
  const triage = await post('/api/his/v1/encounters/' + visit.encounterId + '/actions/record-triage',
    await signIn(runtime, 'triage@demo.clinmesh.local'), {
      expectedVersions: { [`Encounter/${visit.encounterId}`]: '1', [`Task/${visit.queueTaskId}`]: '1' },
      input: { acuityCode: 'level-3', bloodPressure: { diastolicMmHg: 80, systolicMmHg: 122 },
        chiefComplaint: complaint, oxygenSaturationPct: 98, pulseBpm: 76, respirationBpm: 18, temperatureC: 36.7 },
    })
  expect(triage.status).toBe(200)
  const { doctorTaskId } = triageResponseSchema.parse(await triage.json()).data
  const entry = issueEntryResponseSchema.parse(await (await post('/api/his/v1/identity/patient-channel/entries', registrar, {
    input: { scopeKind: 'previsit', scopeId: visit.registrationId },
  })).json())
  const exchange = await post('/api/patient-channel/exchange', '', { entryToken: entry.entryToken })
  const headers = { origin: 'http://localhost', 'content-type': 'application/json', 'x-patient-page': entry.data.sessionId,
    cookie: exchange.headers.get('set-cookie')!.split(';')[0]! }
  const reply = async (body: unknown) => intakeViewSchema.parse(await (await runtime.app.request('/api/patient-channel/previsit', {
    method: 'POST', headers, body: JSON.stringify(body),
  })).json())
  let view = await reply({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  expect(view).toMatchObject({ roleCard: { openingStatement: expect.any(String), symptomExperience: expect.any(String) } })
  expect(JSON.stringify(view)).not.toMatch(/caseTruth|hiddenDiagnosis|answerPoints|personaRevision/i)
  for (const value of [complaint, '现在没有不舒服', '5']) {
    if (view.status !== 'active') throw new Error('未进入答题')
    view = await reply({ action: 'answer', revision: view.revision, cardId: view.card.id, version: view.card.version, value })
  }
  const updated = await reply(changeSubject
    ? { action: 'correct', revision: 4, correction: '不是我，是我爸' }
    : { action: 'correct', revision: 4, target: 'onset', correction: '是两周' })
  if (changeSubject) {
    expect.soft(updated).toMatchObject({ digest: expect.not.stringMatching(/上楼|胸闷|三个月|休息/), phrases: [] })
  } else expect(updated).toMatchObject({ digest: expect.stringContaining('两周') })
  expect(await reply({ action: 'submit', revision: 5, correction: '青霉素过敏' })).toMatchObject({ status: 'submitted' })
  const first = await post('/api/his/v1/encounters/' + visit.encounterId + '/actions/start-first-visit', doctor, {
    expectedVersions: { [`Encounter/${visit.encounterId}`]: '2', [`Task/${doctorTaskId}`]: '1' }, input: {},
  })
  expect(first.status).toBe(200)
  expect(await get('/api/his/v1/doctor/cases/' + visit.outpatientCaseId, doctor)).toMatchObject({ consultation: { mode: 'face-to-face', awaitingHuman: true } })
  if (changeSubject) {
    const base = '/api/sim/v1/synthetic-cases/golden-pack'
    expect((await runtime.app.request(base, { headers: { cookie: doctor } })).status).toBe(403)
    expect((await post(base + '/prepare', doctor, { input: { expectedEpoch: scenario.epoch } })).status).toBe(403)
    const clinicianRun = await prepare(doctor)
    expect(clinicianRun.status, await clinicianRun.clone().text()).toBe(200)
    const selected = authoredCasePackPrepareResponseSchema.parse(await clinicianRun.json()).data
    expect(selected.cases[0]!.case!.caseId).not.toBe(patient.caseId)
    expect((await get(base + '?' + new URLSearchParams(selection), doctor)).cases).toEqual(selected.cases)
    const path = '/api/his/v1/doctor/cases/' + visit.outpatientCaseId
    const { presentation } = await get(path, doctor)
    expect.soft(presentation.chiefComplaint).toContain('待核对')
    expect.soft(presentation.summary).not.toMatch(/胸闷|三个月|休息后缓解/)
    expect.soft(presentation.summary).toContain('青霉素过敏')
    const { sessions: [session] } = await get(path + '/previsit', doctor)
    expect.soft(session.summary).not.toMatch(/上楼|胸闷|三个月|休息后缓解/)
    expect(session.sources[0].quote).toBe(complaint)
    expect(session.sources[3].quote).toBe('不是我，是我爸')
    const prompts = clinicalPromptBundleSchema.parse(await get(path + '/clinical-prompts?timing=encounter-open', doctor))
    expect(prompts.chestPainAssessment).toBeUndefined()
    return
  }
  const started = await first.json()
  expect(started.effects).toContainEqual(expect.objectContaining({ reference: expect.stringMatching(/^PatientPackBinding\//) }))
  for (const query of ['timing=encounter-open&includeDismissed=true', 'timing=report-arrived']) {
    const prompts = await runtime.app.request('/api/his/v1/doctor/cases/' + visit.outpatientCaseId + '/clinical-prompts?' + query, { headers: { cookie: doctor } })
    expect(prompts.status, query).toBe(200)
    const bundle = clinicalPromptBundleSchema.parse(await prompts.json())
    expect(bundle.cards.some(card => card.packId === 'coronary-cad' && card.source.citation)).toBe(false)
    if (query.startsWith('timing=encounter-open')) {
      const history = bundle.adviceHistory
      expect(history).toMatchObject([{
        encounterId: visit.encounterId, packId: 'coronary-cad', revision: 1,
        guidance: { clause: '1.3.3.1', title: expect.any(String) },
      }])
      const again = clinicalPromptBundleSchema.parse(await get('/api/his/v1/doctor/cases/' + visit.outpatientCaseId + '/clinical-prompts?' + query, doctor))
      expect(again.adviceHistory).toEqual(history)
      expect(bundle.chestPainAssessment).toMatchObject({
        encounterId: visit.encounterId, packId: 'coronary-cad', packVersion: '2026-12-11.r1',
        complaint: { quote: complaint, turn: 1, facts: expect.arrayContaining([
          expect.objectContaining({ item: 'complaint', quote: '胸口发紧', turn: 1 }),
          expect.objectContaining({ item: 'trigger', quote: '上坡或者走快了', turn: 1 }),
          expect.objectContaining({ item: 'relief', quote: '停下来两三分钟就好了', turn: 1 }),
          expect.objectContaining({ item: 'onset', quote: '两周', turn: 4 }),
        ]) },
      })
    } else {
      expect(bundle.chestPainAssessment).toBeUndefined()
      const reviews = bundle.cards.filter(card => card.category === 'missing-fact')
      expect(reviews.length).toBeGreaterThan(32)
      const groupedIds = bundle.sideBySideGroups.flatMap(group => group.cardIds)
      for (const card of reviews) expect(groupedIds).toContain(card.cardId)
      for (const group of bundle.sideBySideGroups) {
        const grouped = reviews.filter(card => card.sideBySideGroupKey === group.groupKey)
        if (grouped.length) expect(new Set(grouped.map(card => card.basedOnFactVersions[0]!.factId)).size).toBe(1)
      }
    }
  }
  const packs = diseasePackRuntimeBundleSchema.parse(await get('/api/his/v1/outpatient/cases/' + visit.outpatientCaseId + '/disease-packs', doctor))
  expect(packs.packs.find(pack => pack.packId === 'coronary-cad')).toMatchObject({
    bindingStatus: 'adopted', bindingSource: 'specialist-visit',
  })
  expect((await prepare(admin)).status).toBe(200)
  expect((await queue()).total).toBe(0)
  const material = (registrationId: string) => runtime.caseVisits.getPatientMaterial({
    workspaceId: scenario.workspaceId, epoch: scenario.epoch, registrationId,
  })
  expect(material(visit.registrationId)?.finding).toContain('混合斑块')
  expect(material(randomUUID())).toBeUndefined()
  const patients = new Set([visit.patientId])
  for (const [draftId, finding] of [['chest-b', '未见明显狭窄'], ['chest-c', null], ['chest-a', '混合斑块']] as const) {
    const next = { ...selection, draftId, runId: randomUUID() }
    const prepared = authoredCasePackPrepareResponseSchema.parse(await (await prepare(admin, next)).json()).data
    const resumed = await get('/api/sim/v1/synthetic-cases/golden-pack?' + new URLSearchParams(next), admin)
    expect(resumed.cases).toEqual(prepared.cases)
    const [candidate] = (await queue()).items
    expect(candidate?.caseId).toBe(prepared.cases[0]!.case!.caseId)
    const current = commandResponseSchema(startSyntheticCaseResultSchema).parse(await (await register(candidate!)).json()).data
    expect(patients.has(current.patientId)).toBe(false)
    patients.add(current.patientId)
    expect(material(current.registrationId)?.finding).toEqual(finding === null ? null : expect.stringContaining(finding))
    expect(material(current.registrationId)?.stenosis).toBe(finding === null ? undefined : draftId === 'chest-b' ? 'none-significant' : 'moderate')
    expect(material(visit.registrationId)?.finding).toContain('混合斑块')
  }
  const ai = { ...selection, participation: 'ai', runId: randomUUID() }
  expect((await prepare(admin, ai)).status).toBe(200)
  const aiReceipt = await register((await queue()).items[0]!)
  expect(aiReceipt.status, await aiReceipt.clone().text()).toBe(200)
  const simulated = commandResponseSchema(startSyntheticCaseResultSchema).parse(await aiReceipt.json()).data
  const assigned = await post('/api/his/v1/encounters/' + simulated.encounterId + '/actions/record-triage',
    await signIn(runtime, 'triage@demo.clinmesh.local'), {
      expectedVersions: { [`Encounter/${simulated.encounterId}`]: '1', [`Task/${simulated.queueTaskId}`]: '1' },
      input: { acuityCode: 'level-3', bloodPressure: { diastolicMmHg: 80, systolicMmHg: 122 },
        chiefComplaint: complaint, oxygenSaturationPct: 98, pulseBpm: 76, respirationBpm: 18, temperatureC: 36.7 },
    })
  const task = triageResponseSchema.parse(await assigned.json()).data.doctorTaskId
  const consult = await post('/api/his/v1/encounters/' + simulated.encounterId + '/actions/start-first-visit', doctor, {
    expectedVersions: { [`Encounter/${simulated.encounterId}`]: '2', [`Task/${task}`]: '1' }, input: {},
  })
  expect(consult.status).toBe(200)
  const prompts = await get('/api/his/v1/doctor/cases/' + simulated.outpatientCaseId + '/clinical-prompts?timing=encounter-open', doctor)
  expect.soft(prompts.chestPainAssessment?.complaint.quote).toContain('快步走胸口老发闷')
  const intake = await get('/api/his/v1/doctor/cases/' + simulated.outpatientCaseId + '/previsit', doctor)
  expect(calls).toHaveLength(mode === 'offline' ? 0 : 1)
  if (mode === 'model') {
    expect(JSON.stringify(calls)).not.toMatch(/混合斑块|hidden|caseTruth|answerPoints|I25|E78|scenarioRunId|patientId/i)
    expect(intake.sessions[0].sources[1].quote).toContain('胸骨后压迫发紧约五分钟')
    expect(intake.sessions[0].sources[1].quote).toContain('阿托伐他汀')
    expect(intake.sessions[0].summary).not.toContain('不可用')
  } else expect(intake).toMatchObject({
    sessions: [{ roleplayMode: 'simulated-agent', rounds: 1, summary: expect.stringContaining('AI 预问诊不可用，仅展示合成人设开场原话') }],
  })
  expect((await post('/api/sim/v1/scenario-runs/' + scenario.scenarioRunId + '/actions/reset', admin, {})).status).toBe(200)
  expect((await catalog()).visitTypes.map(item => item.id)).toContain('visit-specialist-cad')
}, 60_000)
}
