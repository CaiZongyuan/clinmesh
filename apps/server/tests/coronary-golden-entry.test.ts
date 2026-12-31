import { waitForAdvice } from './wait-for-advice.ts'
import { coronaryTurn } from './fixtures/previsit-turn.ts'
import { issueExaminationRequestResponseSchema, examinationRequestDraftResponseSchema, doctorCaseDetailSchema as clockDetailSchema } from '@clinmesh/contracts/his'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { payOutpatientInvestigation } from './fixtures/pay-outpatient-investigation.ts'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { intakeViewSchema } from '@clinmesh/contracts/patient-channel'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { commandResponseSchema, registrationQueueSchema, triageQueueSchema, registrationCatalogSchema, scenarioStateSchema, triageResponseSchema } from '@clinmesh/contracts/his'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { startSyntheticCaseResultSchema, syntheticCaseRegistrationListSchema } from '@clinmesh/contracts/scenario'
import { createStaffAccountResponseSchema } from '@clinmesh/contracts/staff-accounts'
import { expect, it } from 'vitest'
import { signIn } from './fixtures/imaging-scenario.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

for (const mode of ['restart', 'manual', 'offline', 'model', 'invalid', 'correction']) {
const changeSubject = mode === 'correction'
it(mode === 'restart' ? '管理员重新体验后挂号和分诊队列排除旧挂号，旧任务拒绝分诊' : mode === 'manual' ? 'DR-13 逐岗手动收费后回报不快进' : mode === 'invalid' ? 'AI 返回额外字段时仅保留有来源的合成开场' : mode === 'model' ? 'AI 患者只根据自知内容补答，模型不可读取报告或隐藏事实' : changeSubject ? '主体更正后接诊不沿用亲属的胸闷线索'
  : '管理员只准备冠心病门诊，登记员带出专病号，正式接诊才采用冠心病包', async context => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-coronary-entry-'))
  const calls: unknown[] = []
  let offline = false
  const runtime = await createTestClinMeshRuntime({
    previsitSimulationMode: 'dialogue',
    ...((mode === 'model' || mode === 'invalid') && { consultationModel: 'controlled-intake' }),
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          if (offline) throw new Error('模拟服务商不可用')
          if (input.schemaName === 'previsit_intake') return coronaryTurn(input, changeSubject)
          if (mode !== 'model' && mode !== 'invalid') throw new Error('仅预问诊可用')
          if (input.schemaName === 'doctor_recommendations') {
            return {
              model: input.model,
              content: JSON.stringify(mode === 'invalid'
                ? { invalid: true }
                : {
                    judgment: '活动时胸部不适，病程待核实', questions: ['症状如何变化'], missing: ['频率'],
                    candidateIds: [], keyEvidenceIds: [],
                    citedGuidelineIds: ['coronary-31-2019'],
                  }),
            }
          }
          if (input.schemaName === 'previsit_patient' && Object.hasOwn(input.userPayload as object, 'reply')) return { model: input.model, content: JSON.stringify({ verdict: 'supported' }) }
          if (input.schemaName !== 'previsit_patient') throw new Error('仅测试模拟患者或诊疗建议')
          calls.push(input.userPayload)
          return { model: input.model, content: JSON.stringify(mode === 'invalid' ? { answers: ['medicationMemory'], fabricated: '伪造回答' } : { reply: '胸骨中上段压迫发闷约五分钟，阿托伐他汀已经停了。' }) }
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
  const selection = { ...((mode === 'manual' || mode === 'restart') && { handoff: 'manual', previsitMode: 'human' }), draftId: 'chest-a', version: '2026-12-15.r1', runId: randomUUID(), participation: 'human' }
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
  const patient = items.find(item => item.caseId === prepared.cases.find(entry => entry.draftId === 'chest-a')?.case?.caseId)!
  const catalog = async () => registrationCatalogSchema.parse(await get('/api/his/v1/catalogs/registration'))
  const choices = await catalog()
  expect(choices.visitTypes.map(item => item.id)).toEqual(['visit-general', 'visit-specialist-cad'])
  const register = (patient: typeof items[number]) => post('/api/his/v1/synthetic-cases/' + patient.caseId + '/actions/start-outpatient-visit', registrar, {
    activeBriefRevision: patient.activeBriefRevision, departmentId: choices.departments.find(item => item.id === 'department-cardiology')!.id,
    expectedCaseRevision: patient.caseRevision, locationId: choices.locations.find(item => item.id === 'location-outpatient-cardiology-302')!.id,
    visitDate: choices.virtualDate, visitTypeId: patient.suggestedVisitTypeId,
  })
  const start = await register(patient)
  expect(start.status, await start.clone().text()).toBe(200)
  const receipt = commandResponseSchema(startSyntheticCaseResultSchema).parse(await start.json())
  const visit = receipt.data
  if (mode === 'restart') {
    const nurse = await signIn(runtime, 'triage@demo.clinmesh.local')
    const pending = async () => triageQueueSchema.parse(await get('/api/his/v1/triage/queue?status=pending', nurse))
    const registrations = async () => registrationQueueSchema.parse(await get('/api/his/v1/registrations'))
    expect(await pending()).toMatchObject({ total: 1, items: [{ caseId: visit.outpatientCaseId }] })
    expect(await registrations()).toMatchObject({ total: 1, items: [{ caseId: visit.outpatientCaseId }] })
    const restart = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', admin, {
      input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient',
        selection: { ...selection, runId: randomUUID() }, restart: true, confirmPending: true },
    })
    expect(restart.status, await restart.clone().text()).toBe(200)
    expect(await get('/api/sim/v1/synthetic-cases/golden-pack/archived', admin)).toMatchObject([
      { stage: 'ended', outpatientCaseId: visit.outpatientCaseId },
    ])
    expect.soft(await pending()).toMatchObject({ total: 0, items: [] })
    expect.soft(await registrations()).toMatchObject({ total: 0, items: [] })
    expect((await queue()).items).toHaveLength(1)
    const triage = await post('/api/his/v1/encounters/' + visit.encounterId + '/actions/record-triage',
      nurse, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: '1', [`Task/${visit.queueTaskId}`]: '1' },
        input: { acuityCode: 'level-3', bloodPressure: { diastolicMmHg: 80, systolicMmHg: 122 },
          chiefComplaint: '胸闷', oxygenSaturationPct: 98, pulseBpm: 76, respirationBpm: 18, temperatureC: 36.7 },
      })
    expect(triage.status).toBe(409)
    expect((await triage.json()).error.code).toBe('WORKFLOW_CONFLICT')
    return
  }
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
    expect.soft(updated).toMatchObject({ digest: [complaint, '现在没有不舒服', '5', '不是我，是我爸'].join('\n'), phrases: [] })
  } else expect(updated).toMatchObject({ digest: expect.stringContaining('两周') })
  expect(await reply({ action: 'submit', revision: 5, correction: '青霉素过敏' })).toMatchObject({ status: 'submitted' })
  const first = await post('/api/his/v1/encounters/' + visit.encounterId + '/actions/start-first-visit', doctor, {
    expectedVersions: { [`Encounter/${visit.encounterId}`]: '2', [`Task/${doctorTaskId}`]: '1' }, input: {},
  })
  expect(first.status).toBe(200)
  expect(await get('/api/his/v1/doctor/cases/' + visit.outpatientCaseId, doctor)).toMatchObject({ consultation: { mode: 'face-to-face', awaitingHuman: true } })
  if (mode === 'manual') {
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctor, visit.outpatientCaseId, { diagnosisCatalogItemId: 'diagnosis-coronary-heart-disease' })
    const path = '/api/his/v1/encounters/' + visit.encounterId + '/examination-request'
    const expectedVersions = { [`Encounter/${visit.encounterId}`]: gate.encounterVersion }
    const draft = await runtime.app.request(path + '/draft', {
      method: 'PUT', headers: { cookie: doctor, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ expectedVersions, input: { expectedDraftVersion: 0, indication: '胸闷排查心肌缺血', serviceId: 'examination-ecg-12-lead' } }),
    })
    const expectedDraftVersion = examinationRequestDraftResponseSchema.parse(await draft.json()).data.draftVersion
    const issued = await post(path + '/actions/issue', doctor, { expectedVersions, input: { expectedDraftVersion } })
    const request = issueExaminationRequestResponseSchema.parse(await issued.json()).data.request
    await payOutpatientInvestigation(runtime, { caseId: visit.outpatientCaseId, category: 'examination', chargeItemId: request.billing!.chargeItemId })
    await runtime.dispatchPending()
    const detail = clockDetailSchema.parse(await get('/api/his/v1/doctor/cases/' + visit.outpatientCaseId, doctor))
    expect(detail.examinationRequests?.requests.find(item => item.id === request.id)?.report?.issuedAt).toBe(scenario.virtualTime)
    expect(detail.timeAdvances).toEqual([])
    expect(scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin)).virtualTime).toBe(scenario.virtualTime)
    return
  }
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
    const bundle = await waitForAdvice(async () => prompts.bodyUsed
      ? get('/api/his/v1/doctor/cases/' + visit.outpatientCaseId + '/clinical-prompts?' + query, doctor)
      : prompts.json())
    expect(bundle.cards.some(card => card.packId === 'coronary-cad' && card.source.citation)).toBe(false)
    if (query.startsWith('timing=encounter-open')) {
      const history = bundle.adviceHistory
      if (mode !== 'model') {
        expect(history).toEqual([])
        expect(bundle.adviceRun).toMatchObject({ status: 'failed', failureReason: expect.any(String) })
      } else expect(history).toMatchObject([{
        encounterId: visit.encounterId, packId: 'coronary-cad', revision: 1,
        guidance: {
          title: expect.any(String),
          generationMode: 'llm',
          previousVersion: null,
          changeReason: expect.any(String),
          guidelineRefs: expect.arrayContaining([expect.objectContaining({ sourceId: expect.any(String), title: expect.any(String), version: expect.any(String) })]),
        },
      }])
      expect(JSON.stringify(history)).not.toContain('nice.org.uk')
      expect(JSON.stringify(history)).not.toMatch(/核实胸部不适的诱因与缓解方式/)
      const again = clinicalPromptBundleSchema.parse(await get('/api/his/v1/doctor/cases/' + visit.outpatientCaseId + '/clinical-prompts?' + query, doctor))
      expect(again.adviceHistory).toEqual(history)
      expect(again.llmInvocationCount).toBe(0)
      expect(bundle.chestPainAssessment).toMatchObject({
        encounterId: visit.encounterId, packId: 'coronary-cad', packVersion: '2026-12-11.r1',
        complaint: { quote: complaint, turn: 1, facts: expect.arrayContaining([
          expect.objectContaining({ item: 'complaint', quote: complaint, turn: 1 }),
          expect.objectContaining({ item: 'complaint', quote: '是两周', turn: 4 }),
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
  for (const [draftId, finding] of [['chest-b', '未见明显狭窄'], ['chest-a', '混合斑块']] as const) {
    const next = { ...selection, draftId, runId: randomUUID() }
    const prepared = authoredCasePackPrepareResponseSchema.parse(await (await prepare(admin, next)).json()).data
    const resumed = await get('/api/sim/v1/synthetic-cases/golden-pack?' + new URLSearchParams(next), admin)
    expect(resumed.cases).toEqual(prepared.cases)
    const expectedCaseId = prepared.cases.find(entry => entry.draftId === draftId)!.case!.caseId
    const candidate = (await queue()).items.find(item => item.caseId === expectedCaseId)
    expect(candidate?.caseId).toBe(expectedCaseId)
    const current = commandResponseSchema(startSyntheticCaseResultSchema).parse(await (await register(candidate!)).json()).data
    expect(patients.has(current.patientId)).toBe(false)
    patients.add(current.patientId)
    expect(material(current.registrationId)?.finding).toEqual(expect.stringContaining(finding))
    expect(material(current.registrationId)?.stenosis).toBe(draftId === 'chest-b' ? 'none-significant' : 'severe')
    expect(material(visit.registrationId)?.finding).toContain('混合斑块')
  }
  const ai = { ...selection, participation: 'ai', runId: randomUUID() }
  const aiResponse = await prepare(admin, ai)
  expect(aiResponse.status).toBe(200)
  const aiPack = authoredCasePackPrepareResponseSchema.parse(await aiResponse.json()).data
  const aiCaseId = aiPack.cases.find(entry => entry.draftId === ai.draftId)!.case!.caseId
  offline = mode === 'offline'
  const aiReceipt = await register((await queue()).items.find(item => item.caseId === aiCaseId)!)
  expect(aiReceipt.status, await aiReceipt.clone().text()).toBe(200)
  const simulated = commandResponseSchema(startSyntheticCaseResultSchema).parse(await aiReceipt.json()).data
  await runtime.caseSimulation.waitForPrevisit?.(aiCaseId)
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
  if (mode === 'offline') expect(prompts.chestPainAssessment).toBeUndefined()
  else expect.soft(prompts.chestPainAssessment?.complaint.quote).toContain('快步走')
  const intake = await get('/api/his/v1/doctor/cases/' + simulated.outpatientCaseId + '/previsit', doctor)
  expect(calls).toHaveLength(mode === 'offline' ? 0 : 1)
  if (mode === 'invalid') {
    expect(intake.handoff.simulation).toEqual([
      { turn: 1, source: 'preset', status: 'success' },
      { turn: 2, source: 'model', status: 'degraded' },
    ])
    expect(intake.handoff.messages).toHaveLength(1)
  }
  if (mode === 'offline') expect(intake.handoff.simulation).toEqual([{ turn: 1, source: 'preset', status: 'degraded' }])
  if (mode === 'model') {
    expect(JSON.stringify(calls)).not.toMatch(/混合斑块|重度狭窄|未见明显狭窄|hidden|caseTruth|answerPoints|I25|E78|scenarioRunId|patientId/i)
    expect(intake.sessions[0].sources[1].quote).toContain('胸骨中上段压迫发闷约五分钟')
    expect(intake.sessions[0].sources[1].quote).toContain('阿托伐他汀')
    expect(intake.sessions[0].summary).not.toContain('不可用')
  } else expect(intake).toMatchObject({
    sessions: [{ roleplayMode: 'simulated-agent', rounds: 1, sources: [{ quote: expect.stringContaining('快步走') }] }],
  })
  expect((await post('/api/sim/v1/scenario-runs/' + scenario.scenarioRunId + '/actions/reset', admin, {})).status).toBe(200)
  expect((await catalog()).visitTypes.map(item => item.id)).toContain('visit-specialist-cad')
}, 60_000)
}

it('两例冠心病黄金案例身份、病史、角色卡与外院 CTA 彼此独立，入口文案完全中性，支持亲自预问诊入口与多医生并发隔离', async context => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-coronary-two-cases-'))
  const previsitCalls: unknown[] = []
  const runtime = await createTestClinMeshRuntime({
    previsitSimulationMode: 'dialogue',
    consultationModel: 'controlled-intake',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        if (input.schemaName === 'previsit_intake') return coronaryTurn(input)
        if (input.schemaName === 'previsit_patient' && Object.hasOwn(input.userPayload as object, 'reply')) return { model: input.model, content: JSON.stringify({ verdict: 'supported' }) }
        if (input.schemaName === 'previsit_patient') {
          previsitCalls.push(input.userPayload)
          return { model: input.model, content: JSON.stringify({ reply: '活动的时候有点闷。', done: true }) }
        }
        return {
          model: input.model,
          content: JSON.stringify({
            title: '结合已核实资料评估',
            explanation: '仅按已核实资料生成建议。',
            limitation: '待进一步客观检查核实。',
            changeReason: '首版建议。',
            citedGuidelineIds: ['coronary-31-2019'],
          }),
        }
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
  const admin = await signIn(runtime)
  const doctorA = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const post = (path: string, cookie: string, body: unknown, key = randomUUID()) => runtime.app.request(path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'idempotency-key': key },
  })
  const get = async (path: string, cookie: string) =>
    (await runtime.app.request(path, { headers: { cookie } })).json()

  // Create a second independent outpatient doctor for concurrent isolation check
  const createdDoc = await post('/api/his/v1/identity/staff-accounts', admin, {
    input: {
      displayName: '合成门诊医生乙',
      email: 'doctor-b@demo.clinmesh.local',
      roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: 'organization-clinmesh' }],
    },
  })
  expect(createdDoc.status, await createdDoc.clone().text()).toBe(200)
  const { activationCode } = createStaffAccountResponseSchema.parse(await createdDoc.json()).data
  expect((await post('/api/auth/staff-activation/complete', '', {
    activationCode, password: 'Synthetic-Demo-Password-2026!',
  })).status).toBe(200)
  const doctorB = await signIn(runtime, 'doctor-b@demo.clinmesh.local')

  const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  const forbiddenLabels = /主例|对照|阳性|阴性|显著狭窄|重度狭窄|未见明显狭窄|确诊冠心病|排除冠心病/

  // 1) Prepare chest-a with previsitMode='human', participation='ai', handoff='automatic'
  const runA = {
    draftId: 'chest-a' as const,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: 'human' as const,
    participation: 'ai' as const,
    handoff: 'automatic' as const,
  }
  const respA = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorA, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: runA },
  }, runA.runId)
  expect(respA.status, await respA.clone().text()).toBe(200)
  expect(respA.headers.get('cache-control')).toContain('no-store')
  const preparedA = authoredCasePackPrepareResponseSchema.parse(await respA.json()).data
  expect(JSON.stringify({ name: preparedA.name, nameEn: preparedA.nameEn, cases: preparedA.cases.map(c => ({ title: c.title, titleEn: c.titleEn })) }))
    .not.toMatch(forbiddenLabels)
  // previsitMode='human' must NOT auto-run AI previsit even when participation='ai'
  expect(previsitCalls).toHaveLength(0)
  expect(preparedA.handoff?.patientEntryPath).toMatch(/^\/p\/previsit#[A-Za-z0-9_-]{43}$/)
  // GET /golden-pack must never re-expose one-time patientEntryPath
  const readA = await get('/api/sim/v1/synthetic-cases/golden-pack?' + new URLSearchParams(runA), doctorA)
  expect(readA.handoff?.patientEntryPath).toBeUndefined()

  // Exchange patientEntryPath token and inspect chest-a role card
  const tokenA = preparedA.handoff!.patientEntryPath!.split('#')[1]!
  const exchangeA = await post('/api/patient-channel/exchange', '', { entryToken: tokenA })
  expect(exchangeA.status).toBe(200)
  const pageA = exchangeA.headers.get('x-patient-page')!
  const previsitA = intakeViewSchema.parse(await (await runtime.app.request('/api/patient-channel/previsit', {
    method: 'POST',
    headers: {
      origin: 'http://localhost',
      'content-type': 'application/json',
      'x-patient-page': pageA,
      cookie: exchangeA.headers.get('set-cookie')!.split(';')[0]!,
    },
    body: JSON.stringify({ action: 'start', revision: 0, respondent: 'self', conversation: true }),
  })).json())
  expect(JSON.stringify(previsitA)).not.toMatch(/重度狭窄|混合斑块|caseTruth|hiddenDiagnosis|answerPoints/i)

  // 2) Prepare chest-b with previsitMode='human', participation='ai', handoff='automatic'
  const runB = {
    draftId: 'chest-b' as const,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: 'human' as const,
    participation: 'ai' as const,
    handoff: 'automatic' as const,
  }
  const respB = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorB, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: runB },
  }, runB.runId)
  expect(respB.status, await respB.clone().text()).toBe(200)
  const preparedB = authoredCasePackPrepareResponseSchema.parse(await respB.json()).data
  expect(JSON.stringify({ name: preparedB.name, nameEn: preparedB.nameEn, cases: preparedB.cases.map(c => ({ title: c.title, titleEn: c.titleEn })) }))
    .not.toMatch(forbiddenLabels)
  expect(preparedB.handoff?.patientEntryPath).toMatch(/^\/p\/previsit#[A-Za-z0-9_-]{43}$/)

  const tokenB = preparedB.handoff!.patientEntryPath!.split('#')[1]!
  const exchangeB = await post('/api/patient-channel/exchange', '', { entryToken: tokenB })
  expect(exchangeB.status).toBe(200)
  const pageB = exchangeB.headers.get('x-patient-page')!
  const previsitB = intakeViewSchema.parse(await (await runtime.app.request('/api/patient-channel/previsit', {
    method: 'POST',
    headers: {
      origin: 'http://localhost',
      'content-type': 'application/json',
      'x-patient-page': pageB,
      cookie: exchangeB.headers.get('set-cookie')!.split(';')[0]!,
    },
    body: JSON.stringify({ action: 'start', revision: 0, respondent: 'self', conversation: true }),
  })).json())
  expect(JSON.stringify(previsitB)).not.toMatch(/未见明显狭窄|caseTruth|hiddenDiagnosis|answerPoints/i)

  // Verify chest-a and chest-b are two completely independent patients (identity, gender, birthDate, role card, CTA)
  const detailA = await get('/api/his/v1/doctor/cases/' + preparedA.handoff!.outpatientCaseId, doctorA)
  const detailB = await get('/api/his/v1/doctor/cases/' + preparedB.handoff!.outpatientCaseId, doctorB)
  expect(detailA.patient.id).not.toBe(detailB.patient.id)
  expect(detailA.patient.name).not.toBe(detailB.patient.name)
  expect(detailA.patient.name).not.toBe('周明远')
  expect(detailB.patient.name).not.toBe('周明远')
  expect(detailA.patient.gender).not.toBe(detailB.patient.gender)
  expect(detailA.patient.birthDate).not.toBe(detailB.patient.birthDate)
  if (previsitA.status !== 'active' || previsitB.status !== 'active') {
    throw new Error('预问诊未进入答题态')
  }
  expect(previsitA.roleCard?.openingStatement).not.toBe(previsitB.roleCard?.openingStatement)
  expect(previsitA.roleCard?.symptomExperience).not.toBe(previsitB.roleCard?.symptomExperience)

  const matA = runtime.caseVisits.getPatientMaterial({
    workspaceId: scenario.workspaceId, epoch: scenario.epoch, registrationId: preparedA.handoff!.registrationId!,
  })
  const matB = runtime.caseVisits.getPatientMaterial({
    workspaceId: scenario.workspaceId, epoch: scenario.epoch, registrationId: preparedB.handoff!.registrationId!,
  })
  expect(matA?.institution).not.toBe(matB?.institution)
  expect([matA?.date, matB?.date]).toEqual(['2026-08-21', '2026-08-21'])
  expect(matA?.finding).toContain('重度狭窄')
  expect(matB?.finding).toContain('未见明显狭窄')

  // 3) Concurrent isolation: doctorB also starts chest-a simultaneously -> distinct patient/case/encounter from doctorA
  const runB2 = {
    draftId: 'chest-a' as const,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: 'ai' as const,
    participation: 'ai' as const,
    handoff: 'automatic' as const,
  }
  const respB2 = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorB, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: runB2 },
  }, runB2.runId)
  expect(respB2.status, await respB2.clone().text()).toBe(200)
  const preparedB2 = authoredCasePackPrepareResponseSchema.parse(await respB2.json()).data
  await runtime.caseSimulation.waitForPrevisit?.(preparedB2.cases[0]!.case!.caseId)
  // previsitMode='ai' runs simulated previsit and omits patientEntryPath
  expect(preparedB2.handoff?.patientEntryPath).toBeUndefined()
  expect(previsitCalls.length).toBeGreaterThanOrEqual(1)
  expect(preparedB2.cases[0]!.case!.caseId).not.toBe(preparedA.cases[0]!.case!.caseId)
  expect(preparedB2.handoff!.outpatientCaseId).not.toBe(preparedA.handoff!.outpatientCaseId)
  expect(preparedB2.handoff!.encounterId).not.toBe(preparedA.handoff!.encounterId)
  // Replay with same runId & idempotencyKey restores original Case Run
  const replayA = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorA, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: runA },
  }, runA.runId)
  expect(replayA.status).toBe(200)
  expect(authoredCasePackPrepareResponseSchema.parse(await replayA.json()).data.cases[0]!.case!.caseId)
    .toBe(preparedA.cases[0]!.case!.caseId)

  // 4) Encounter completion with unpaid prescription (`outpatient_case.status = 'awaiting-medication-payment'`, FHIR Encounter.status = 'completed')
  // must transition coronary_handoff to 'finished' so administrators can reset the scenario cleanly.
  const actorScope = { workspaceId: scenario.workspaceId, epoch: scenario.epoch }
  for (const handoff of [preparedA.handoff!, preparedB.handoff!, preparedB2.handoff!]) {
    const enc = runtime.fhir.read(actorScope, 'Encounter', handoff.encounterId!)
    runtime.fhir.update(actorScope, { ...enc, status: 'completed' }, enc.meta?.versionId ?? '1')
    runtime.database.driver.prepare(
      `UPDATE outpatient_case SET status = 'awaiting-medication-payment' WHERE workspace_id = ? AND epoch = ? AND case_id = ?`,
    ).run(scenario.workspaceId, scenario.epoch, handoff.outpatientCaseId!)
  }
  runtime.caseSimulation.advanceHandoffs?.()
  const scenarioAfterComplete = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  expect(scenarioAfterComplete.handoffs?.every(item => item.stage === 'finished' || item.stage === 'ended')).toBe(true)
  const resetAfterComplete = await post('/api/sim/v1/scenario-runs/' + scenario.scenarioRunId + '/actions/reset', admin, {})
  expect(resetAfterComplete.status, await resetAfterComplete.clone().text()).toBe(200)
}, 60_000)
