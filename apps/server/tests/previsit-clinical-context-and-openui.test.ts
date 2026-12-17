import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, type TestContext } from 'vitest'
import { cardSchema, intakeViewSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { OPENUI_LIBRARY_VERSION } from '@clinmesh/contracts/openui'
import { buildControlledPrevisitOpenUi } from '../src/modules/outpatient/application/previsit-openui.ts'
import { remainingQuestions } from '../src/modules/outpatient/domain/previsit-plan.ts'
import { PREVISIT_CLINICAL_CONTEXT_PORT } from '../src/modules/outpatient/ports.ts'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { commandHeaders, createTriagedCase } from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

async function setupPrevisitWithContext(
  context: TestContext,
  options: {
    provider?: JsonChatCompletionsProvider
    priorConditions?: Array<{ code: string; display: string }>
    priorMedications?: string[]
    priorAllergies?: string[]
    departmentId?: string
    worldMode?: 'sandbox' | 'live'
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'previsit-1011-'))
  const password = 'Synthetic-Intake-1011!'
  const origin = 'http://localhost'
  const runtime = await createTestClinMeshRuntime({
    databasePath: join(root, 'db.sqlite'),
    migrationMode: 'apply',
    ...(options.provider && { chatCompletionsProvider: options.provider, consultationModel: 'controlled-intake' }),
    demoPassword: password,
    authBaseUrl: origin,
    trustedOrigins: [origin],
    authSecret: 'synthetic-previsit-auth-secret-1011',
    cursorSecret: 'synthetic-previsit-cursor-secret-1011',
  })
  context.onTestFinished(async () => {
    await runtime.close()
    rmSync(root, { recursive: true, force: true })
  })

  const visit = await createTriagedCase(runtime, password)
  const { actor: doctorActor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: visit.doctorCookie }))

  for (const [idx, cond] of (options.priorConditions ?? []).entries()) {
    runtime.fhir.create(doctorActor, {
      resourceType: 'Condition',
      id: `prior-cond-${idx}-${randomUUID().slice(0, 8)}`,
      clinicalStatus: { coding: [{ code: 'active' }] },
      verificationStatus: { coding: [{ code: 'confirmed' }] },
      code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: cond.code, display: cond.display }], text: cond.display },
      subject: { reference: `Patient/${visit.patient.id}` },
    })
  }
  for (const [idx, med] of (options.priorMedications ?? []).entries()) {
    runtime.fhir.create(doctorActor, {
      resourceType: 'MedicationRequest',
      id: `prior-med-${idx}-${randomUUID().slice(0, 8)}`,
      status: 'active',
      intent: 'order',
      medication: { concept: { text: med } },
      subject: { reference: `Patient/${visit.patient.id}` },
    })
  }
  for (const [idx, allergy] of (options.priorAllergies ?? []).entries()) {
    runtime.fhir.create(doctorActor, {
      resourceType: 'AllergyIntolerance',
      id: `prior-allergy-${idx}-${randomUUID().slice(0, 8)}`,
      clinicalStatus: { coding: [{ code: 'active' }] },
      code: { text: allergy },
      patient: { reference: `Patient/${visit.patient.id}` },
    })
  }

  const issue = () => runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST',
    headers: commandHeaders(visit.registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
  })
  const entry = issueEntryResponseSchema.parse(await (await issue()).json())
  const headers = { origin, 'content-type': 'application/json' }
  const exchange = await runtime.app.request('/api/patient-channel/exchange', {
    method: 'POST',
    headers,
    body: JSON.stringify({ entryToken: entry.entryToken }),
  })
  const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!
  const request = (body?: unknown) => runtime.app.request('/api/patient-channel/previsit', {
    headers: { ...headers, cookie, 'x-patient-page': entry.data.sessionId },
    ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
  })
  const startVisit = () => runtime.app.request(`/api/his/v1/encounters/${visit.registration.encounterId}/actions/start-first-visit`, {
    method: 'POST',
    headers: commandHeaders(visit.doctorCookie),
    body: JSON.stringify({
      input: {},
      expectedVersions: {
        [`Encounter/${visit.registration.encounterId}`]: '2',
        [`Task/${visit.triage.doctorTaskId}`]: '1',
      },
    }),
  })
  const readSummary = () => runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/previsit`, {
    headers: { cookie: visit.doctorCookie },
  })

  return { runtime, visit, doctorActor, request, startVisit, readSummary, password }
}

it('PrevisitClinicalContextPort 动态读取获准专病采集项与可见既往记录，并严格屏蔽未核验手机端既往 PHI 与专病包名', async context => {
  const seenPayloads: unknown[] = []
  let callIndex = 0
  const { runtime, visit, doctorActor, request } = await setupPrevisitWithContext(context, {
    priorConditions: [
      { code: 'I10', display: '原发性高血压' },
      { code: 'I25.1', display: '冠状动脉粥样硬化性心脏病' },
    ],
    priorMedications: ['阿托伐他汀钙片'],
    priorAllergies: ['磺胺类药物'],
    provider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        seenPayloads.push(input.userPayload)
        callIndex += 1
        if (callIndex === 1) {
          // Attempt to leak historical diagnosis in question text -> MUST be blocked & degraded
          return {
            model: input.model,
            content: JSON.stringify({
              observations: [{ item: 'complaint', quote: '最近走路胸口发紧', presence: 'present' }],
              next: 'duration',
              question: '您之前确诊过冠状动脉粥样硬化性心脏病和原发性高血压，这次胸紧持续多久？',
              hints: ['两三分钟'],
            }),
          }
        }
        // Attempt to leak matched disease pack name in OpenUI program ONLY -> OpenUI stripped, safe text question preserved
        return {
          model: input.model,
          content: JSON.stringify({
            observations: [{ item: 'duration', quote: '大概五分钟', presence: 'present' }],
            next: 'severity',
            question: '明白，发作最明显时大概几分难受呢？',
            hints: [],
            openuiProgram: [
              'root = Col([t, s])',
              't = Text("冠心病与冠脉介入专病包评估：请打分")',
              's = ScaleSlider("发作时难受程度", 0, 10, "分")',
            ].join('\n'),
          }),
        }
      },
    },
  })

  // Direct verification of PrevisitClinicalContextPort registered by clinical-evidence
  const port = runtime.moduleHost.ports.tryResolve(PREVISIT_CLINICAL_CONTEXT_PORT)
  expect(port).toBeDefined()
  const snapshot = port!.resolveContext({
    context: doctorActor,
    patientId: visit.patient.id,
    departmentId: 'department-general-medicine',
    departmentCode: 'GM',
    chiefComplaintText: '走路胸闷三周',
  })
  expect(snapshot.visiblePriorConditions).toEqual(expect.arrayContaining(['原发性高血压', '冠状动脉粥样硬化性心脏病']))
  expect(snapshot.visiblePriorMedications).toContain('阿托伐他汀钙片')
  expect(snapshot.visibleAllergies).toContain('磺胺类药物')
  expect(snapshot.matchedPacks.length).toBeGreaterThan(0)
  expect(snapshot.matchedPacks.some(pack => pack.questionHints.length > 0)).toBe(true)

  // Initial identity view exposes real registration & queue context and ZERO prior PHI / pack names
  const identityView = intakeViewSchema.parse(await (await request()).json())
  expect(identityView.status).toBe('identity')
  if (identityView.status !== 'identity') throw new Error('expected identity')
  expect(identityView.registration).toMatchObject({
    hospital: expect.any(String),
    department: expect.any(String),
    visitDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
  })
  expect(identityView.queue).toMatchObject({
    aheadCount: expect.any(Number),
    statusLabel: expect.any(String),
  })
  const identityRaw = JSON.stringify(identityView)
  expect(identityRaw).not.toMatch(/原发性高血压|冠状动脉粥样硬化性心脏病|阿托伐他汀|磺胺|专病包|coronary-cad|matchedPacks|visiblePrior/)

  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })

  // Turn 1: model leaks historical diagnosis -> deterministically blocked and safely degraded
  const turn1 = intakeViewSchema.parse(await (await request({
    action: 'answer',
    revision: 1,
    cardId: 'complaint',
    version: 1,
    value: '最近走路胸口发紧，现在没有不舒服',
  })).json())
  expect(turn1.status).toBe('active')
  if (turn1.status !== 'active') throw new Error('expected active')
  expect(turn1.guidance).toBe('controlled')
  const turn1Raw = JSON.stringify(turn1)
  expect(turn1Raw).not.toMatch(/冠状动脉粥样硬化性心脏病|原发性高血压|冠心病|专病包|coronary-cad/)
  expect(seenPayloads).toHaveLength(1)

  // Turn 2: model leaks matched pack name in OpenUI program ONLY -> OpenUI dropped, safe text kept
  const turn2 = intakeViewSchema.parse(await (await request({
    action: 'answer',
    revision: turn1.revision,
    cardId: turn1.card.id,
    version: turn1.card.version,
    value: '大概五分钟',
  })).json())
  expect(turn2.status).toBe('active')
  if (turn2.status !== 'active') throw new Error('expected active')
  expect(turn2.guidance).toBe('model')
  expect(turn2.card.question).toBe('明白，发作最明显时大概几分难受呢？')
  expect(turn2.openuiProgram).toBeUndefined()
  expect(JSON.stringify(turn2)).not.toMatch(/专病包|冠心病/)
})

it('支持多就诊意图与安全回应提问，绝不把患者问句误抽为主诉，且 OpenUI 校验通过下发、异常无缝降级纯文本', async context => {
  let step = 0
  const { request, startVisit, readSummary } = await setupPrevisitWithContext(context, {
    provider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        step += 1
        if (step === 1) {
          // Patient asked a question while visiting for follow-up & refill
          return {
            model: input.model,
            content: JSON.stringify({
              observations: [],
              next: 'site',
              question: '是否需要空腹抽血要由接诊医生结合检查项目决定。除了复查和续方，您最近有哪里不太舒服吗？可以直接在图上点选。',
              hints: [],
              openuiProgram: [
                'root = Col([atlas])',
                'atlas = BodyAtlas("请点选最不舒服的位置", true)',
              ].join('\n'),
            }),
          }
        }
        // Step 2: invalid staff-only OpenUI Chart -> should seamlessly degrade to plain text question
        return {
          model: input.model,
          content: JSON.stringify({
            observations: [{ item: 'site', quote: '上腹 / 剑突下', presence: 'present' }],
            next: 'medication',
            question: '好的，已经记录部位。您这次需要续方的是哪几种药呢？',
            hints: ['记不清药名'],
            openuiProgram: 'root = Col([c])\nc = Chart("趋势", "line", ["D1"], [{name: "BP", values: [120]}])',
          }),
        }
      },
    },
  })

  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })

  // Turn 1: pure patient question + refill/recheck intent
  const r1 = intakeViewSchema.parse(await (await request({
    action: 'answer',
    revision: 1,
    cardId: 'complaint',
    version: 1,
    value: '医生我今天来复查顺便续方，需要空腹抽血吗？这是不是心脏有问题呀？',
  })).json())
  expect(r1.status).toBe('active')
  if (r1.status !== 'active') throw new Error('expected active')
  expect(r1.guidance).toBe('model')
  expect(r1.openuiProgram).toContain('BodyAtlas')
  expect(r1.openuiLibraryVersion).toBe(OPENUI_LIBRARY_VERSION)
  // Reload via GET preserves validated OpenUI widget across refresh
  const reloaded = intakeViewSchema.parse(await (await request()).json())
  expect(reloaded.status).toBe('active')
  if (reloaded.status === 'active') {
    expect(reloaded.openuiProgram).toContain('BodyAtlas')
    expect(reloaded.openuiLibraryVersion).toBe(OPENUI_LIBRARY_VERSION)
  }

  // Turn 2: Patient selects BodyAtlas site -> model returns forbidden Chart OpenUI -> degrades cleanly to text
  const r2 = intakeViewSchema.parse(await (await request({
    action: 'answer',
    revision: r1.revision,
    cardId: r1.card.id,
    version: r1.card.version,
    value: '上腹 / 剑突下',
  })).json())
  expect(r2.status).toBe('active')
  if (r2.status !== 'active') throw new Error('expected active')
  expect(r2.guidance).toBe('model')
  expect(r2.card.question).toBe('好的，已经记录部位。您这次需要续方的是哪几种药呢？')
  expect(r2.openuiProgram).toBeUndefined()

  await request({ action: 'submit', revision: r2.revision })
  expect((await startVisit()).status).toBe(200)
  const summary = await (await readSummary()).json() as { sessions: Array<{ summary: string }> }
  // Chief complaint MUST NOT be the patient's question sentence
  expect(summary.sessions[0]!.summary).not.toMatch(/主诉\s+.*(?:需要空腹抽血吗|是不是心脏有问题)/)
  expect(summary.sessions[0]!.summary).toMatch(/复查|续方/)
})

it('患者纯提问首述不误抽为主诉', async context => {
  const { request, startVisit, readSummary } = await setupPrevisitWithContext(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  await request({
    action: 'answer',
    revision: 1,
    cardId: 'complaint',
    version: 1,
    value: '大夫，这种情况是不是冠心病呀？严重吗？',
  })
  await request({ action: 'submit', revision: 2 })
  expect((await startVisit()).status).toBe(200)
  const summary = await (await readSummary()).json() as { sessions: Array<{ summary: string }> }
  expect(summary.sessions[0]!.summary).not.toContain('主诉 大夫')
  expect(summary.sessions[0]!.summary).not.toMatch(/主诉\s+.*严重吗/)
})

it('所有预问诊候选题均通过卡片合同校验，risk-factors 改名后不新增固定 trigger 卡或改写危险因素标签', () => {
  const chestTurn = [{
    answerId: 'a-1',
    card: {
      id: 'complaint',
      item: 'complaint',
      version: 1,
      question: '您这次主要哪里不舒服？',
      kind: 'text' as const,
      allowText: true,
      groups: [],
      options: [],
    },
    answer: {
      action: 'answer' as const,
      revision: 1,
      cardId: 'complaint',
      version: 1,
      value: '我的胸口有点痛',
    },
    extracted: [{ code: 'complaint', label: '主诉', presence: 'present' as const, quote: '我的胸口有点痛' }],
    at: '2026-10-20T09:00:00+08:00',
  }]
  const candidates = remainingQuestions('self', ['conversation'], chestTurn)
  expect(candidates.length).toBeGreaterThan(0)
  for (const card of candidates) {
    expect(() => cardSchema.parse(card)).not.toThrow()
  }
  const ids = candidates.map(card => card.id)
  expect(ids).toContain('risk-factors')
  expect(ids).not.toContain('riskFactors')
  expect(ids).not.toContain('trigger')

  const riskCard = candidates.find(card => card.id === 'risk-factors')!
  const riskOpenUi = buildControlledPrevisitOpenUi(riskCard, chestTurn)
  expect(riskOpenUi?.openuiProgram).toContain('ChoiceCards')
  expect(riskOpenUi?.openuiProgram).toContain('高血压')
  expect(riskOpenUi?.openuiProgram).toContain('糖尿病')
  expect(buildControlledPrevisitOpenUi({ ...riskCard, id: 'trigger', item: 'trigger' }, chestTurn)).toBeUndefined()
})

it('连续十轮对话落到 risk-factors 卡片时 HTTP 返回 200 不再报 500，且主诉不做口语正则改写', async context => {
  const { request, startVisit, readSummary } = await setupPrevisitWithContext(context)

  const started = intakeViewSchema.parse(await (await request({
    action: 'start',
    revision: 0,
    respondent: 'self',
    conversation: true,
  })).json())
  expect(started.status).toBe('active')
  if (started.status !== 'active') throw new Error('expected active')

  // 依次回答前序卡片直到自然推进到 risk-factors（复现审计 C-card.ts 的第十张卡 500）
  const scriptedAnswers: Record<string, string> = {
    complaint: '我的胸口有点痛',
    now: '现在没有不舒服',
    onset: '大约一周前',
    duration: '三五分钟',
    severity: '5分',
    medication: '没有长期吃药',
    allergy: '没有药物过敏',
    site: '胸口正中',
    associated: '没有其他不适',
    radiation: '没有牵扯到其他位置',
    frequency: '每周2次',
  }

  let current = started
  const seenCardIds: string[] = [current.card.id]
  for (let step = 0; step < 12; step += 1) {
    if (current.card.id === 'risk-factors') break
    const answer = scriptedAnswers[current.card.id] ?? '记不清'
    const res = await request({
      action: 'answer',
      revision: current.revision,
      cardId: current.card.id,
      version: current.card.version,
      value: answer,
    })
    expect(res.status, `turn ${step + 1} (${current.card.id}): ${await res.clone().text()}`).toBe(200)
    const next = intakeViewSchema.parse(await res.json())
    expect(next.status).toBe('active')
    if (next.status !== 'active') throw new Error('expected active')
    current = next
    seenCardIds.push(current.card.id)
  }

  expect(current.card.id).toBe('risk-factors')
  expect(current.card.item).toBe('risk-factors')
  expect(current.openuiProgram).toContain('ChoiceCards')
  expect(seenCardIds).not.toContain('trigger')

  await request({ action: 'submit', revision: current.revision })
  expect((await startVisit()).status).toBe(200)
  const summary = await (await readSummary()).json() as {
    sessions: Array<{ summary: string; chiefComplaint?: string; sources: Array<{ quote: string }> }>
  }
  expect(summary.sessions[0]!.chiefComplaint).toBe('我的胸口有点痛')
  expect(summary.sessions[0]!.sources.some(source => source.quote.includes('我的胸口有点痛'))).toBe(true)
})
