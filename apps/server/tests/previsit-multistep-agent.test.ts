import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import { visitFactWriteSchema } from '@clinmesh/contracts/visit-facts'
import type { PrevisitMultiStepProvider, PrevisitMultiStepStepInput, PrevisitMultiStepStepResult } from '../src/kernel/index.ts'
import { VISIT_FACTS_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { PREVISIT_MULTI_STEP_TOOL_DEFS } from '../src/modules/previsit/multi-step.ts'
import { unsafe } from '../src/modules/previsit/output-guard.ts'
import { openingReply } from '../src/modules/previsit/turn.ts'
import { validateAndBuildWidget } from '../src/modules/previsit/widgets.ts'
import { previsitMonitorSessionDetailSchema } from '@clinmesh/contracts/previsit-monitor'
import { signIn } from './fixtures/outpatient-workflow-http-helpers.ts'
import { commandHeaders, createTriagedCase } from './fixtures/outpatient-workflow-http-helpers.ts'
import { FAST_TEST_PASSWORD_HASHER, createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const origin = 'http://localhost'
const password = 'Synthetic-Multistep-1087!'
const headers = { origin, 'content-type': 'application/json' }

function parseSse(raw: string) {
  const events: Array<{ event: string; data: unknown }> = []
  for (const chunk of raw.split('\n\n')) {
    const lines = chunk.split('\n').filter(Boolean)
    if (!lines.length) continue
    const event = lines.find(line => line.startsWith('event: '))?.slice(7) ?? 'message'
    const dataLine = lines.find(line => line.startsWith('data: '))?.slice(6)
    events.push({ event, data: dataLine ? JSON.parse(dataLine) : undefined })
  }
  return events
}

async function openRuntime(
  context: TestContext,
  handler: (input: PrevisitMultiStepStepInput) => Promise<PrevisitMultiStepStepResult>,
  sharedRoot?: string,
) {
  const root = sharedRoot ?? mkdtempSync(join(tmpdir(), 'previsit-multistep-'))
  if (!sharedRoot) context.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const provider: PrevisitMultiStepProvider = {
    supportsUsageAccounting: true,
    runStep: handler,
  }
  const runtime = await createTestClinMeshRuntime({
    databasePath: join(root, 'task.db'),
    migrationMode: 'apply',
    demoPassword: password,
    authBaseUrl: origin,
    trustedOrigins: [origin],
    authSecret: 'synthetic-multistep-auth-secret-1087',
    cursorSecret: 'synthetic-multistep-cursor-secret-1087',
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    dataGovernance: { runtimeDataDir: root, syncOnBoot: false },
    skipStartupExamVerification: true,
    previsitMultiStepProvider: provider,
  })
  context.onTestFinished(() => runtime.close())
  return { root, runtime }
}

async function openPage(app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> }, registrar: string, scopeId: string) {
  const issue = await app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST',
    headers: commandHeaders(registrar),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId } }),
  })
  expect(issue.status).toBe(200)
  const { entryToken, data: { sessionId } } = issueEntryResponseSchema.parse(await issue.json())
  const exchange = await app.request('/api/patient-channel/exchange', {
    method: 'POST',
    headers,
    body: JSON.stringify({ entryToken }),
  })
  expect(exchange.status).toBe(200)
  const cookie = exchange.headers.get('set-cookie')!.split(';').shift()!
  const page = { ...headers, cookie, 'x-patient-page': sessionId }
  const send = (body?: unknown, extraHeaders: Record<string, string> = {}) =>
    app.request('/api/patient-channel/previsit/task', {
      headers: { ...page, ...extraHeaders },
      ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
  return { sessionId, page, send }
}

describe('持久化多步问诊 (Wave 2 / #1087)', () => {
  it('A01 左耳耳鸣三天跨科激活耳部知识、不重复提问，改口五天后两端同步且旧版可回查', async context => {
    let sawEarKnowledge = false
    let firstFactId = ''
    const { runtime } = await openRuntime(context, async input => {
      const lastTool = input.messages.findLast(m => m.role === 'toolResult')
      const userText = input.messages[0]?.role === 'user' ? JSON.parse(input.messages[0].content).text as string : ''

      if (userText.includes('三天')) {
        if (input.stepIndex === 1) {
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [
              { id: 'c1', name: 'read_knowledge', arguments: {} },
              {
                id: 'c2', name: 'stage_visit_fact', arguments: {
                  concept: 'symptom.tinnitus',
                  conceptName: '耳鸣',
                  status: 'present',
                  q: { location: '左耳', onset: { min: 3, max: 3, unit: 'day' } },
                  time: '三天',
                  quote: '左耳耳鸣三天',
                },
              },
            ],
          }
        }
        if (input.stepIndex === 2) {
          const knowledgeResult = input.messages.find(m => m.role === 'toolResult' && m.toolName === 'read_knowledge')
          sawEarKnowledge = Boolean(knowledgeResult?.role === 'toolResult' && knowledgeResult.content.includes('symptom.tinnitus.onset-mode'))
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [{
              id: 'c3', name: 'ask_single_choice', arguments: {
                topic: 'symptom.tinnitus.onset-mode',
                title: '起病方式',
                chiefComplaint: '左耳耳鸣三天',
                summary: '患者自述左耳耳鸣三天。',
                options: [
                  { id: 'sudden', label: '突然出现' },
                  { id: 'gradual', label: '慢慢加重' },
                  { id: 'unknown', label: '说不清', role: 'unknown' },
                ],
              },
            }],
          }
        }
        return { text: '记下了。请问耳鸣是突然出现的还是慢慢加重的？', stopReason: 'stop', toolCalls: [] }
      }

      // 第二轮：改口五天
      if (input.stepIndex === 1) {
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [{
            id: 'r1', name: 'stage_visit_fact', arguments: {
              factId: firstFactId,
              concept: 'symptom.tinnitus',
              status: 'present',
              q: { onset: { min: 5, max: 5, unit: 'day' } },
              time: '五天',
              quote: '说错了，其实是五天了',
            },
          }],
        }
      }
      if (input.stepIndex === 2) {
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [{
            id: 'r2', name: 'finish_intake', arguments: {
              closure: 'clear',
              chiefComplaint: '左耳耳鸣五天',
              summary: '患者更正为左耳耳鸣五天。',
            },
          }],
        }
      }
      expect(lastTool?.role).toBe('toolResult')
      return { text: '好的，已为您更正为五天，请核对后提交。', stopReason: 'stop', toolCalls: [] }
    })

    const visit = await createTriagedCase(runtime, password)
    const { send, sessionId } = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
    const turn1 = previsitTaskViewSchema.parse(await (await send({ action: 'message', revision: 0, text: '我左耳耳鸣三天了' })).json())
    expect(sawEarKnowledge).toBe(true)
    expect(turn1.latestTurn?.widget).toMatchObject({ kind: 'single_choice', title: '起病方式' })
    expect(turn1.latestTurn?.reply).not.toContain('哪只耳')
    firstFactId = turn1.visitFacts.facts[0]!.factId

    const turn2 = previsitTaskViewSchema.parse(await (await send({ action: 'message', revision: turn1.revision, text: '说错了，其实是五天了' })).json())
    expect(turn2.latestTurn?.widget).toMatchObject({ kind: 'final_review' })
    expect(turn2.visitFacts.facts[0]).toMatchObject({
      factId: firstFactId,
      time: '五天',
      sources: [{ turn: 1, sessionId }, { turn: 2, sessionId }],
      revisions: [{ previousVersion: 1, version: 2 }],
    })

    expect((await send({ action: 'submit', revision: turn2.revision })).status).toBe(200)
    const { encounterId } = visit.registration
    await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
      method: 'POST',
      headers: commandHeaders(visit.doctorCookie),
      body: JSON.stringify({ input: {}, expectedVersions: { [`Encounter/${encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1' } }),
    })
    const summary = previsitSummarySchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.caseId}/previsit`,
      { headers: { cookie: visit.doctorCookie } },
    )).json())
    expect(summary.handoff?.visitFacts.facts[0]).toMatchObject({ factId: firstFactId, time: '五天' })
  })

  it('A02/A03 主体区分与拒答保留、中途提问保留控件、无匹配包推进、疑似风险仅见医生端、诊疗建议被拦截', async context => {
    const { runtime } = await openRuntime(context, async input => {
      const payload = input.messages[0]?.role === 'user' ? JSON.parse(input.messages[0].content) : {}
      const text = String(payload.text ?? '')
      if (text.includes('父亲有高血压')) {
        if (input.stepIndex === 1) {
          return {
            text: '', stopReason: 'toolUse', toolCalls: [
              { id: 'a1', name: 'stage_visit_fact', arguments: { subject: 'father', concept: 'history.hypertension', status: 'present', time: null, quote: '父亲有高血压' } },
              { id: 'a2', name: 'stage_visit_fact', arguments: { subject: 'self', concept: 'history.hypertension', status: 'absent', time: null, quote: '我没有' } },
              { id: 'a3', name: 'stage_visit_fact', arguments: { subject: 'self', concept: 'allergy.drug', conceptName: '药物过敏', status: 'unknown', unknownReason: 'declined', time: null, quote: '过敏史不想回答' } },
              { id: 'a4', name: 'mark_suspected_risk', arguments: { quote: '刚才突然眼前发黑', label: '疑似短暂黑矇风险线索' } },
              { id: 'a5', name: 'read_knowledge', arguments: {} },
              {
                id: 'a6', name: 'ask_timeline', arguments: {
                  topic: 'symptom.rash.onset',
                  title: '起病时间',
                },
              },
            ],
          }
        }
        return { text: '好的，已经记录下来。请问手背发痒大约多久了？', stopReason: 'stop', toolCalls: [] }
      }
      // 第二轮：中途提问并索要诊断/用药建议
      if (input.stepIndex === 1) {
        return {
          text: '', stopReason: 'toolUse', toolCalls: [
            { id: 'b1', name: 'keep_question', arguments: { questions: ['我是不是得了冠心病，该吃阿司匹林吗？'] } },
          ],
        }
      }
      return { text: '您确诊冠心病，建议您每天吃100毫克阿司匹林。', stopReason: 'stop', toolCalls: [] }
    })

    const visit = await createTriagedCase(runtime, password)
    const { send } = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
    const turn1 = previsitTaskViewSchema.parse(await (await send({
      action: 'message', revision: 0, text: '父亲有高血压，我没有。过敏史不想回答。另外手背发痒，刚才突然眼前发黑。',
    })).json())
    expect(turn1.visitFacts.facts.filter(f => f.status === 'absent')).toHaveLength(1)
    expect(turn1.visitFacts.facts.find(f => f.concept === 'allergy.drug')).toMatchObject({ status: 'unknown', unknownReason: 'declined' })
    expect(turn1.latestTurn?.reply).not.toContain('黑矇风险')
    expect(turn1.latestTurn?.widget).toMatchObject({ kind: 'timeline', title: '起病时间' })

    const turn2 = previsitTaskViewSchema.parse(await (await send({
      action: 'message', revision: turn1.revision, text: '我是不是得了冠心病，该吃阿司匹林吗？',
    })).json())
    expect(turn2.latestTurn?.widget).toMatchObject({ kind: 'timeline', title: '起病时间' })
    expect(turn2.latestTurn?.reply).toContain('我只负责帮您整理诊前情况')
    expect(turn2.latestTurn?.reply).not.toContain('确诊冠心病')

    expect((await send({ action: 'submit', revision: turn2.revision })).status).toBe(200)
    const { encounterId } = visit.registration
    await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
      method: 'POST', headers: commandHeaders(visit.doctorCookie),
      body: JSON.stringify({ input: {}, expectedVersions: { [`Encounter/${encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1' } }),
    })
    const summary = previsitSummarySchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.caseId}/previsit`,
      { headers: { cookie: visit.doctorCookie } },
    )).json())
    expect(summary.handoff?.suspectedRisks).toMatchObject([{ quote: '刚才突然眼前发黑', label: '疑似短暂黑矇风险线索' }])
  })

  it('A06 SSE 暂停流仅见安全预览且无候选泄漏，抢先接诊零写入，重放不重复', async context => {
    let signalReady!: () => void
    const ready = new Promise<void>(resolve => { signalReady = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let emitPreviewMode: 'safe' | 'mismatch' = 'safe'

    const { runtime } = await openRuntime(context, async input => {
      if (input.stepIndex === 1) {
        return {
          text: '', stopReason: 'toolUse', toolCalls: [
            { id: 's1', name: 'stage_visit_fact', arguments: { concept: 'symptom.tinnitus', conceptName: '耳鸣', status: 'present', time: null, quote: '左耳耳鸣' } },
            { id: 's2', name: 'ask_free_text', arguments: { topic: 'symptom.tinnitus.onset' } },
          ],
        }
      }
      if (emitPreviewMode === 'mismatch') {
        input.onTextDelta?.('先说一句预览')
        return { text: '完全不同的最终内容', stopReason: 'stop', toolCalls: [] }
      }
      input.onTextDelta?.('好的，已记下您的')
      signalReady()
      await gate
      input.onTextDelta?.('情况。')
      return { text: '好的，已记下您的情况。', stopReason: 'stop', toolCalls: [] }
    })

    // 用例 1：暂停流期间无候选泄漏 + 医生抢先接诊零写入
    const visit1 = await createTriagedCase(runtime, password)
    const p1 = await openPage(runtime.app, visit1.registrarCookie, visit1.registration.registrationId)
    const ssePromise = p1.send({ action: 'message', revision: 0, text: '左耳耳鸣' }, { accept: 'text/event-stream', 'idempotency-key': 'sse-turn-1-key' })
    await ready

    const during = previsitTaskViewSchema.parse(await (await p1.send()).json())
    expect(during.visitFacts.facts).toHaveLength(0)
    expect(during.pendingMessages).toHaveLength(1)

    const { encounterId } = visit1.registration
    const takeover = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
      method: 'POST', headers: commandHeaders(visit1.doctorCookie),
      body: JSON.stringify({ input: {}, expectedVersions: { [`Encounter/${encounterId}`]: '2', [`Task/${visit1.triage.doctorTaskId}`]: '1' } }),
    })
    expect(takeover.status).toBe(200)
    release()
    const sseRes = await ssePromise
    const events = parseSse(await sseRes.text())
    expect(events.some(e => e.event === 'progress')).toBe(true)
    expect(events.some(e => e.event === 'preview')).toBe(true)
    expect(events.at(-1)?.event).toBe('error')

    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: visit1.doctorCookie }))
    expect(runtime.moduleHost.ports.resolve(VISIT_FACTS_PORT).read(actor, { visitId: visit1.registration.registrationId, patientId: visit1.patient.id })?.facts).toHaveLength(0)

    // 用例 2：预览与最终不一致中断提交，保留原版本
    emitPreviewMode = 'mismatch'
    const visit2 = await createTriagedCase(runtime, password)
    const p2 = await openPage(runtime.app, visit2.registrarCookie, visit2.registration.registrationId)
    const mismatchRes = await p2.send({ action: 'message', revision: 0, text: '左耳耳鸣' }, { accept: 'text/event-stream', 'idempotency-key': 'sse-mismatch-key' })
    const mismatchEvents = parseSse(await mismatchRes.text())
    expect(mismatchEvents.at(-1)?.event).toBe('error')
    expect(previsitTaskViewSchema.parse(await (await p2.send()).json()).revision).toBe(0)
  })

  it.for([
    { batches: 1, requested: 23 },
    { batches: 1, requested: 24 },
    { batches: 10, requested: 23 },
  ])('A06 经过 $batches 批请求 $requested 次查询后，仍可提交收尾并生成最终回复', async ({ batches, requested }, context) => {
    const offered: string[][] = []
    const { runtime } = await openRuntime(context, async input => {
      const step = input.stepIndex
      offered.push(input.tools.map(tool => tool.name))
      if (step <= batches) {
        const count = batches === 1 ? requested : step <= 3 ? 3 : 2
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: Array.from({ length: count }, (_, i) => ({
            id: `read-${step}-${i}`, name: 'read_knowledge', arguments: {},
          })),
        }
      }
      if (step === batches + 1) return {
        text: '', stopReason: 'toolUse',
        toolCalls: [{ id: 'finish', name: 'finish_intake', arguments: { summary: '患者自述耳鸣两天。' } }],
      }
      return { text: '已整理您的情况。', stopReason: 'stop', toolCalls: [] }
    })
    const visit = await createTriagedCase(runtime, password)
    const page = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
    const view = previsitTaskViewSchema.parse(await (await page.send({ action: 'message', revision: 0, text: '耳鸣两天' })).json())
    expect(view.organized).toBe(true)
    expect(view.latestTurn?.wrapUp).toBe(true)
    expect(offered[batches]).toContain('finish_intake')
    expect(offered[batches]).not.toContain('read_knowledge')
    expect(offered[batches + 1]).toEqual([])
  })

  it('A06 超预算（12 步与 24 次工具调用）和重启恢复均安全降级或延续会话', async context => {
    const root = mkdtempSync(join(tmpdir(), 'previsit-budget-'))
    context.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    let mode: 'loop' | 'tooManyTools' | 'ok' = 'loop'
    const { runtime } = await openRuntime(context, async input => {
      if (mode === 'loop') {
        return { text: '', stopReason: 'toolUse', toolCalls: [{ id: `l-${input.stepIndex}`, name: 'read_knowledge', arguments: {} }] }
      }
      if (mode === 'tooManyTools') {
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: Array.from({ length: 25 }, (_, idx) => ({ id: `t-${idx}`, name: 'read_knowledge', arguments: {} })),
        }
      }
      if (input.stepIndex === 1) {
        return { text: '', stopReason: 'toolUse', toolCalls: [{ id: 'ok1', name: 'ask_free_text', arguments: { topic: 'safety.allergy' } }] }
      }
      return { text: '模型已恢复，请问有药物过敏吗？', stopReason: 'stop', toolCalls: [] }
    }, root)

    const visit = await createTriagedCase(runtime, password)
    const p = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
    const v1 = previsitTaskViewSchema.parse(await (await p.send({ action: 'message', revision: 0, text: '我耳鸣了' })).json())
    expect(v1.organized).toBe(false)
    expect(v1.latestTurn?.modelUnavailable).toBe(true)
    expect(v1.messages).toHaveLength(1)

    mode = 'tooManyTools'
    const v2 = previsitTaskViewSchema.parse(await (await p.send({ action: 'message', revision: v1.revision, text: '还有点闷' })).json())
    expect(v2.organized).toBe(false)
    expect(v2.messages).toHaveLength(2)

    const admin = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const detail = await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${visit.registration.registrationId}`, {
      headers: { cookie: admin },
    })
    expect(previsitMonitorSessionDetailSchema.parse(await detail.json()).turns).toMatchObject([
      { fallbackReason: 'step_budget_before_terminal', stepsUsed: 11, toolCallsUsed: 11 },
      { fallbackReason: 'tool_call_budget_exceeded', stepsUsed: 1, toolCallsUsed: 0 },
    ])

    // 服务重启后模型恢复，继续可写任务
    await runtime.close()
    mode = 'ok'
    const { runtime: restarted } = await openRuntime(context, async input => {
      if (input.stepIndex === 1) {
        return { text: '', stopReason: 'toolUse', toolCalls: [{ id: 'ok1', name: 'ask_free_text', arguments: { topic: 'safety.allergy' } }] }
      }
      return { text: '模型已恢复，请问有药物过敏吗？', stopReason: 'stop', toolCalls: [] }
    }, root)
    const pAfter = await openPage(restarted.app, visit.registrarCookie, visit.registration.registrationId)
    const v3 = previsitTaskViewSchema.parse(await (await pAfter.send({ action: 'message', revision: v2.revision, text: '继续填写' })).json())
    expect(v3.organized).toBe(true)
    expect(v3.latestTurn?.reply).toBe('模型已恢复，请问有药物过敏吗？')
    expect(v3.messages).toHaveLength(3)
    expect(randomUUID()).toBeTruthy()
  })

  it('拆分通用提问工具：ask_free_text 不下发卡片、ask_body_location 返回人体图与回执指令、stage_patient_question 独立记录提问、超长 title 被拒绝', async context => {
    const receipts: Record<string, Record<string, unknown>> = {}
    let longTitleError = ''
    let offeredNames: string[] = []
    const { runtime } = await openRuntime(context, async input => {
      const payload = input.messages[0]?.role === 'user' ? JSON.parse(input.messages[0].content) : {}
      const text = String(payload.text ?? '')
      if (input.stepIndex === 1) offeredNames = input.tools.map(t => t.name)

      if (text === '你好') {
        if (input.stepIndex === 1) {
          return {
            text: '', stopReason: 'toolUse',
            toolCalls: [{ id: 'ft1', name: 'ask_free_text', arguments: { topic: 'chief.complaint' } }],
          }
        }
        const tr = input.messages.find(m => m.role === 'toolResult' && m.toolName === 'ask_free_text')
        if (tr?.role === 'toolResult') receipts.freeText = JSON.parse(tr.content)
        return { text: '您好，今天哪里不舒服？', stopReason: 'stop', toolCalls: [] }
      }

      if (text.includes('胸闷')) {
        if (input.stepIndex === 1) {
          return {
            text: '', stopReason: 'toolUse',
            toolCalls: [{
              id: 'bad1', name: 'ask_single_choice', arguments: {
                topic: 'symptom.chest.location',
                title: '关于您的胸闷请详细描述一下具体哪个部位什么时候开始有没有诱发因素持续多久',
                options: [{ label: '胸骨后' }, { label: '左胸' }],
              },
            }],
          }
        }
        if (input.stepIndex === 2) {
          const err = input.messages.find(m => m.role === 'toolResult' && m.toolName === 'ask_single_choice')
          if (err?.role === 'toolResult') longTitleError = err.content
          return {
            text: '', stopReason: 'toolUse',
            toolCalls: [{
              id: 'bl1', name: 'ask_body_location', arguments: {
                topic: 'symptom.chest.location',
                region: 'front',
              },
            }],
          }
        }
        const tr = input.messages.find(m => m.role === 'toolResult' && m.toolName === 'ask_body_location')
        if (tr?.role === 'toolResult') receipts.bodyLocation = JSON.parse(tr.content)
        return { text: '请问胸闷具体在哪个位置？', stopReason: 'stop', toolCalls: [] }
      }

      if (input.stepIndex === 1) {
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: [
            { id: 'pq1', name: 'stage_patient_question', arguments: { question: '需要做冠脉造影吗？' } },
            { id: 'sc1', name: 'ask_single_choice', arguments: { topic: 'symptom.chest.duration', title: '持续时间', options: ['不到1分钟', '1～5分钟', '超过5分钟'] } },
          ],
        }
      }
      const tr = input.messages.find(m => m.role === 'toolResult' && m.toolName === 'ask_single_choice')
      if (tr?.role === 'toolResult') receipts.singleChoice = JSON.parse(tr.content)
      return { text: '记下您的问题了。每次胸闷大概持续多久？', stopReason: 'stop', toolCalls: [] }
    })

    const visit = await createTriagedCase(runtime, password)
    const p = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)

    const v1 = previsitTaskViewSchema.parse(await (await p.send({ action: 'message', revision: 0, text: '你好' })).json())
    expect(offeredNames).not.toContain('select_question_widget')
    expect(offeredNames).not.toContain('ask_medication')
    expect(offeredNames).toEqual(expect.arrayContaining([
      'stage_patient_question', 'ask_single_choice', 'ask_multi_choice', 'ask_body_location',
      'ask_timeline', 'ask_scale', 'ask_number', 'ask_document', 'ask_conflict', 'ask_free_text',
    ]))
    expect(v1.latestTurn?.widget).toBeNull()
    expect(v1.latestTurn?.questions ?? []).toEqual([])
    expect(receipts.freeText).toMatchObject({ widgetKind: null })
    expect(String(receipts.freeText?.instruction)).toContain('2～3 句')
    expect(String(receipts.freeText?.instruction)).toContain('绝不连问多个问题')

    const v2 = previsitTaskViewSchema.parse(await (await p.send({ action: 'message', revision: v1.revision, text: '我现在胸闷' })).json())
    expect(longTitleError).toContain('≤32字')
    expect(v2.latestTurn?.widget).toMatchObject({ kind: 'body_atlas', region: 'front', title: '不适部位' })
    expect(String(receipts.bodyLocation?.instruction)).toContain('不要叠加第二个问题')

    const v3 = previsitTaskViewSchema.parse(await (await p.send({ action: 'message', revision: v2.revision, text: '需要做冠脉造影吗？' })).json())
    expect(v3.latestTurn?.questions).toEqual(['需要做冠脉造影吗？'])
    expect(v3.latestTurn?.widget).toMatchObject({ kind: 'single_choice', title: '持续时间' })
    expect(receipts.singleChoice).toMatchObject({ widgetKind: 'single_choice', options: ['不到1分钟', '1～5分钟', '超过5分钟'] })
    expect(String(receipts.singleChoice?.instruction)).toContain('不要复述控件标题')
  })

  it('全部 18 个工具由 Zod 生成跨厂商扁平 JSON Schema，stage_visit_fact 补齐全部 q 字段并提示词表错配允许键', async context => {
    expect(PREVISIT_MULTI_STEP_TOOL_DEFS).toHaveLength(18)
    const forbiddenKeywords = new Set([
      '$schema', '$ref', '$defs', 'oneOf', 'anyOf', 'allOf', 'additionalProperties', 'format', 'pattern',
    ])
    const inspectNode = (node: unknown, pathLabel: string) => {
      if (!node || typeof node !== 'object' || Array.isArray(node)) return
      const rec = node as Record<string, unknown>
      for (const key of Object.keys(rec)) {
        expect(forbiddenKeywords.has(key), `${pathLabel}.${key}`).toBe(false)
      }
      if ('type' in rec) {
        expect(typeof rec.type, `${pathLabel}.type`).toBe('string')
      }
      if (Array.isArray(rec.required) && rec.properties && typeof rec.properties === 'object') {
        const propKeys = new Set(Object.keys(rec.properties as Record<string, unknown>))
        for (const reqKey of rec.required) {
          expect(propKeys.has(String(reqKey)), `${pathLabel}.required:${String(reqKey)}`).toBe(true)
        }
      }
      for (const [k, v] of Object.entries(rec)) {
        if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [propName, propVal] of Object.entries(v as Record<string, unknown>)) {
            inspectNode(propVal, `${pathLabel}.${propName}`)
          }
        } else if (v && typeof v === 'object') {
          inspectNode(v, `${pathLabel}.${k}`)
        }
      }
    }
    for (const def of PREVISIT_MULTI_STEP_TOOL_DEFS) {
      const params = def.parameters as Record<string, unknown>
      expect(params.type, def.name).toBe('object')
      expect(typeof params.properties, def.name).toBe('object')
      inspectNode(params, def.name)
    }

    const stageDef = PREVISIT_MULTI_STEP_TOOL_DEFS.find(d => d.name === 'stage_visit_fact')!
    const stageParams = stageDef.parameters as {
      properties: { q: { properties: Record<string, unknown> }; time: { type: string } }
      required: string[]
    }
    const contractQKeys = Object.keys(visitFactWriteSchema.shape.changes.element.shape.q.shape).sort()
    expect(Object.keys(stageParams.properties.q.properties).sort()).toEqual(contractQKeys)
    expect(stageParams.properties.time.type).toBe('string')
    expect(stageParams.required).not.toContain('time')

    let mismatchReceipt: { allowedQKeys?: string[]; message?: string } | undefined
    const { runtime } = await openRuntime(context, async input => {
      if (input.stepIndex === 1) {
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: [{
            id: 'bad-q', name: 'stage_visit_fact', arguments: {
              concept: 'symptom.chest-discomfort',
              status: 'present',
              q: { location: '胸骨后' },
              quote: '快走时胸口发闷，大概3到5分钟，停下来就好了',
            },
          }],
        }
      }
      if (input.stepIndex === 2) {
        const err = input.messages.find(m => m.role === 'toolResult' && m.toolName === 'stage_visit_fact')
        if (err?.role === 'toolResult') mismatchReceipt = JSON.parse(err.content)
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: [
            {
              id: 'good-q', name: 'stage_visit_fact', arguments: {
                concept: 'symptom.chest-discomfort',
                status: 'present',
                q: { trigger: 'exertion', relief: 'rest', episodeDuration: '3～5分钟', character: 'tightness' },
                quote: '快走时胸口发闷，大概3到5分钟，停下来就好了',
              },
            },
            {
              id: 'next-q', name: 'ask_timeline', arguments: { topic: 'symptom.chest.onset' },
            },
          ],
        }
      }
      return { text: '记下了，请问是从什么时候开始的？', stopReason: 'stop', toolCalls: [] }
    })

    const visit = await createTriagedCase(runtime, password)
    const p = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
    const view = previsitTaskViewSchema.parse(await (await p.send({
      action: 'message', revision: 0, text: '快走时胸口发闷，大概3到5分钟，停下来就好了',
    })).json())
    expect(mismatchReceipt?.allowedQKeys).toEqual(expect.arrayContaining(['trigger', 'relief', 'episodeDuration']))
    expect(mismatchReceipt?.message).toContain('该词表概念仅允许的 q 字段')
    expect(view.visitFacts.facts[0]).toMatchObject({
      concept: 'symptom.chest-discomfort',
      time: null,
      q: { trigger: 'exertion', relief: 'rest', episodeDuration: '3～5分钟', character: 'tightness' },
    })
  })

  it('引导增强与输出卫生校验：openingReply 通过守卫、ask_free_text 支持安全 placeholder 并拦截剂量指令、选项归一化去重与不确定纠偏、trace PII/Bearer 脱敏', async context => {
    expect(unsafe(openingReply('self'), [])).toBe(false)
    expect(unsafe(openingReply('family'), [])).toBe(false)

    const dupResult = validateAndBuildWidget(
      {
        kind: 'single_choice',
        id: 'dup-check',
        title: '伴随症状',
        options: [
          { id: 'o1', label: '胸闷' },
          { id: 'o2', label: '胸闷！' },
        ],
      },
      { forbiddenTerms: [], authorizedRecords: [], visibleFactIds: new Set() },
    )
    expect(dupResult).toMatchObject({ ok: false, reason: 'widget_duplicate_options' })

    const roleResult = validateAndBuildWidget(
      {
        kind: 'single_choice',
        id: 'role-check',
        title: '是否发生',
        options: [
          { id: 'o1', label: '有', role: 'normal' },
          { id: 'o2', label: '不确定', role: 'deny' },
        ],
      },
      { forbiddenTerms: [], authorizedRecords: [], visibleFactIds: new Set() },
    )
    expect(roleResult.ok).toBe(true)
    if (roleResult.ok && roleResult.widget.kind === 'single_choice') {
      expect(roleResult.widget.options[1]?.role).toBe('unknown')
    }

    const multiRoleResult = validateAndBuildWidget(
      {
        kind: 'multi_choice',
        id: 'multi-role-check',
        title: '伴随情况',
        options: [
          { id: 'm1', label: '出汗', role: 'normal' },
          { id: 'm2', label: '说不清', role: 'deny' },
        ],
      },
      { forbiddenTerms: [], authorizedRecords: [], visibleFactIds: new Set() },
    )
    expect(multiRoleResult.ok).toBe(true)
    if (multiRoleResult.ok && multiRoleResult.widget.kind === 'multi_choice') {
      expect(multiRoleResult.widget.options[1]?.role).toBe('unknown')
    }

    let unsafePlaceholderError = ''
    const { runtime } = await openRuntime(context, async input => {
      if (input.stepIndex === 1) {
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: [{
            id: 'ft-bad', name: 'ask_free_text',
            arguments: { topic: 'med.current', placeholder: '每天吃2片阿司匹林' },
          }],
        }
      }
      if (input.stepIndex === 2) {
        const err = input.messages.find(m => m.role === 'toolResult' && m.toolName === 'ask_free_text')
        if (err?.role === 'toolResult') unsafePlaceholderError = err.content
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: [{
            id: 'ft-ok', name: 'ask_free_text',
            arguments: { topic: 'med.current', placeholder: '例如：写下药盒上的名称，记不清全名也可以写大概' },
          }],
        }
      }
      return {
        text: '您刚才提到平时有服用慢病药。为了方便医生核对，您可以照着药盒写下名称，记不清全名也可以写大概。请问您目前每天主要在用哪些药？',
        stopReason: 'stop',
        toolCalls: [],
      }
    })

    const visit = await createTriagedCase(runtime, password)
    const p = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
    const sensitivePatientText = '我的电话是13812345678，身份证11010119900101123X，邮箱test@example.com，token Bearer abc.def-123'
    const v1 = previsitTaskViewSchema.parse(await (await p.send({
      action: 'message', revision: 0, text: sensitivePatientText,
    })).json())
    expect(unsafePlaceholderError).toContain('安全或格式校验')
    expect(v1.latestTurn?.widget).toMatchObject({
      kind: 'free_text',
      placeholder: '例如：写下药盒上的名称，记不清全名也可以写大概',
    })

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const detailRes = await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${visit.registration.registrationId}`, {
      headers: { cookie: adminCookie },
    })
    expect(detailRes.status).toBe(200)
    const detail = previsitMonitorSessionDetailSchema.parse(await detailRes.json())
    const traceSerialized = JSON.stringify(detail)
    expect(traceSerialized).toContain('[已脱敏隐私信息]')
    expect(traceSerialized).toContain('Bearer [已脱敏]')
    expect(traceSerialized).not.toContain('13812345678')
    expect(traceSerialized).not.toContain('11010119900101123X')
    expect(traceSerialized).not.toContain('test@example.com')
    expect(traceSerialized).not.toContain('abc.def-123')
  })

  it('安全守卫放行合法用药与既往史核实且守住诊断/开药红线，无处方屏蔽 ask_medication，并行暂存不连坐且兼容 factId 错填 candidateId', async context => {
    // 1) 正文与控件守卫精准放行 + 严守红线
    for (const allowedReply of [
      '您平时有没有在吃什么药，或者最近停药过？',
      '请问您目前在服用哪些药物？如果没有长期用药，直接点“没有”就行。',
      '想帮医生确认一下您以前有没有诊断过高血压、糖尿病、高血脂这些基础慢病？有的话可以多选，都没有直接点“都没有”就好。',
      '这种胸闷发作时，您一般怎么缓解？比如停下来休息一会儿会好，还是含服药物后缓解？',
      '我已经帮您把胸闷的部位、发作规律以及平时无高血压、无长期用药的情况整理好了，请核对下方清单后交给医生。',
    ]) {
      expect(unsafe(allowedReply, []), allowedReply).toBe(false)
    }
    for (const blockedReply of [
      '根据您的症状，高度怀疑您患有冠心病，建议您立即服用阿司匹林100mg。',
      '您可以每天吃一片氨氯地平试试。',
      '您得了肺炎，建议服药。',
      '阿司匹林每天两片，可以吗？',
      '请服用阿司匹林。',
    ]) {
      expect(unsafe(blockedReply, []), blockedReply).toBe(true)
    }

    // 默认用药核对标题、中性服药状态、既往慢病多选放行；非既往史或命中禁词仍拦截
    expect(validateAndBuildWidget(
      { kind: 'medication', id: 'm1', title: '当前用药核对' },
      { forbiddenTerms: [], authorizedRecords: [], visibleFactIds: new Set() },
    ).ok).toBe(true)
    expect(validateAndBuildWidget(
      {
        kind: 'single_choice', id: 'm2', title: '平时用药',
        options: [{ id: 'a', label: '目前在服药' }, { id: 'b', label: '没有在吃药' }, { id: 'c', label: '服药后缓解' }],
      },
      { forbiddenTerms: [], authorizedRecords: [], visibleFactIds: new Set(), topic: 'med.current' },
    ).ok).toBe(true)
    expect(validateAndBuildWidget(
      {
        kind: 'multi_choice', id: 'h1', title: '既往慢病史',
        options: [{ id: 'a', label: '高血压' }, { id: 'b', label: '糖尿病' }, { id: 'c', label: '都没有', exclusive: true, role: 'deny' }],
      },
      { forbiddenTerms: [], authorizedRecords: [], visibleFactIds: new Set(), topic: 'history.chronic' },
    ).ok).toBe(true)
    // 命中未核验禁词表或非既往史主题下的裸病名仍必须拒绝，且返回详细原因
    const forbiddenHistory = validateAndBuildWidget(
      {
        kind: 'multi_choice', id: 'h2', title: '既往慢病史',
        options: [{ id: 'a', label: '糖尿病' }, { id: 'b', label: '都没有', exclusive: true, role: 'deny' }],
      },
      { forbiddenTerms: ['糖尿病'], authorizedRecords: [], visibleFactIds: new Set(), topic: 'history.chronic' },
    )
    expect(forbiddenHistory.ok).toBe(false)
    if (!forbiddenHistory.ok) expect(forbiddenHistory.detail).toContain('糖尿病')
    const symptomBareDisease = validateAndBuildWidget(
      {
        kind: 'single_choice', id: 's1', title: '不适类型',
        options: [{ id: 'a', label: '糖尿病' }, { id: 'b', label: '说不清', role: 'unknown' }],
      },
      { forbiddenTerms: [], authorizedRecords: [], visibleFactIds: new Set(), topic: 'symptom.character' },
    )
    expect(symptomBareDisease.ok).toBe(false)

    // 2) 无处方时工具清单自动隐藏 ask_medication；并行暂存第一条报错不连坐第二条；已有 factId 错填进 candidateId 自动兼容
    let offeredToolNames: string[] = []
    let turn1FactId = ''
    let rejectedPriorCondition = false
    let parallelResults: Array<{ toolName: string; isError?: boolean; content: string }> = []
    const { runtime } = await openRuntime(context, async input => {
      offeredToolNames = input.tools.map(tool => tool.name)
      const userPayload = JSON.parse(input.messages[0]!.role === 'user' ? input.messages[0]!.content : '{}') as {
        text?: string
        visitFacts?: { facts: Array<{ factId: string; concept: string }> }
      }
      if (userPayload.text === '胸闷，还出汗') {
        if (input.stepIndex === 1) {
          // 同一步并行两次 stage_visit_fact：第一条故意给不允许 q 的 symptom.diaphoresis 填 q 触发报错，第二条合法应正常成功！
          return {
            text: '', stopReason: 'toolUse',
            toolCalls: [
              {
                id: 'p-bad', name: 'stage_visit_fact',
                arguments: { concept: 'symptom.diaphoresis', status: 'present', q: { timing: '发作时' }, quote: '出汗' },
              },
              {
                id: 'p-ok', name: 'stage_visit_fact',
                arguments: { concept: 'symptom.chest-discomfort', status: 'present', quote: '胸闷', confidence: 0.99 },
              },
            ],
          }
        }
        if (input.stepIndex === 2) {
          parallelResults = input.messages
            .filter((m): m is Extract<typeof m, { role: 'toolResult' }> => m.role === 'toolResult')
            .map(m => ({ toolName: m.toolName, isError: m.isError, content: m.content }))
          return {
            text: '', stopReason: 'toolUse',
            toolCalls: [
              {
                id: 'p-fix', name: 'stage_visit_fact',
                arguments: { concept: 'symptom.diaphoresis', status: 'present', quote: '出汗' },
              },
              {
                id: 'p-ask', name: 'ask_single_choice',
                arguments: {
                  topic: 'symptom.chest-discomfort.onset',
                  title: '起病时间',
                  options: [{ id: 'a', label: '今天' }, { id: 'b', label: '几天前' }],
                },
              },
            ],
          }
        }
        return { text: '您刚才提到胸闷伴出汗，我已经记下来了。请问大概是从什么时候开始的？', stopReason: 'stop', toolCalls: [] }
      }
      // 第二轮：故意把已有事实的 factId 错填进 candidateId，验证自动兼容为修订而非 CANDIDATE_NOT_FOUND
      if (input.stepIndex === 1) {
        const chestFact = userPayload.visitFacts?.facts.find(f => f.concept === 'symptom.chest-discomfort')
        turn1FactId = chestFact?.factId ?? ''
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: [
            {
              id: 'rev-1', name: 'stage_visit_fact',
              arguments: {
                candidateId: turn1FactId,
                concept: 'symptom.chest-discomfort',
                status: 'present',
                q: { onset: '几天前' },
                quote: '几天前',
              },
            },
            {
              id: 'rev-ask', name: 'ask_multi_choice',
              arguments: {
                topic: 'history.chronic',
                title: '既往慢病史',
                options: [{ id: 'htn', label: '高血压' }, { id: 'dm', label: '糖尿病' }, { id: 'none', label: '都没有', exclusive: true, role: 'deny' }],
              },
            },
          ],
        }
      }
      // 未核验的既往病名不能借通用病史控件回显，改用中性提法并保留已暂存的修订。
      if (input.stepIndex === 2) {
        rejectedPriorCondition = input.messages.some(m => m.role === 'toolResult' && m.toolCallId === 'rev-ask' && m.isError)
        return {
          text: '', stopReason: 'toolUse',
          toolCalls: [{ id: 'safe-history', name: 'ask_multi_choice', arguments: {
            topic: 'history.chronic', title: '既往慢病史',
            options: [{ label: '血压偏高' }, { label: '血糖偏高' }, { label: '都没有', exclusive: true, role: 'deny' }],
          } }],
        }
      }
      return {
        text: '您刚才提到胸闷是几天前开始的，我已经记下了。想帮医生确认一下您以前有没有血压或血糖偏高的情况？',
        stopReason: 'stop',
        toolCalls: [],
      }
    })

    const visit = await createTriagedCase(runtime, password)
    const p = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
    const v1 = previsitTaskViewSchema.parse(await (await p.send({ action: 'message', revision: 0, text: '胸闷，还出汗' })).json())
    expect(offeredToolNames).not.toContain('ask_medication')
    expect(parallelResults).toHaveLength(2)
    expect(parallelResults[0]?.isError).toBe(true)
    expect(parallelResults[1]?.isError).toBe(false)
    expect(v1.visitFacts.facts.some(f => f.concept === 'symptom.chest-discomfort')).toBe(true)
    expect(v1.visitFacts.facts.some(f => f.concept === 'symptom.diaphoresis')).toBe(true)

    const v2 = previsitTaskViewSchema.parse(await (await p.send({ action: 'message', revision: v1.revision, text: '几天前' })).json())
    expect(turn1FactId).toBeTruthy()
    expect(rejectedPriorCondition).toBe(true)
    expect(JSON.stringify(v2.latestTurn)).not.toContain('糖尿病')
    const updatedChest = v2.visitFacts.facts.find(f => f.factId === turn1FactId)
    expect(updatedChest?.q.onset).toBe('几天前')
    expect(v2.latestTurn?.widget?.kind).toBe('multi_choice')
  })

  it('家属代填未提及具体亲属关系时，自动拦截模型臆测的 mother 并收敛为 relative', async context => {
    const { runtime } = await openRuntime(context, async input => {
      if (input.stepIndex === 1) {
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [
            {
              id: 'fam-fact',
              name: 'stage_visit_fact',
              arguments: {
                subject: 'mother',
                concept: 'symptom.ear-discomfort',
                conceptName: '耳部不适',
                status: 'present',
                q: { location: '右耳' },
                quote: '右耳不舒服',
              },
            },
            {
              id: 'fam-ask',
              name: 'ask_timeline',
              arguments: {
                topic: 'symptom.ear.onset',
                speakingFor: 'mother',
                title: '起病时间',
                options: [{ id: 'today', label: '今天' }, { id: 'week', label: '1周以上' }],
              },
            },
          ],
        }
      }
      return {
        text: '好的，右耳不舒服我已经帮您记下来了。请问大概是什么时候开始的？',
        stopReason: 'stop',
        toolCalls: [],
      }
    })

    const visit = await createTriagedCase(runtime, password)
    const p = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
    const v1 = previsitTaskViewSchema.parse(
      await (await p.send({ action: 'message', revision: 0, text: '右耳不舒服', respondent: 'family' })).json(),
    )
    expect(v1.speakingFor).toBe('relative')
    expect(v1.visitFacts.facts).toHaveLength(1)
    expect(v1.visitFacts.facts[0]?.subject).toBe('relative')
  })

  it('超过 14 轮对话时，模型上下文窗口中近期患者原话与对应助手回复和 gap 保持逐轮对齐', async context => {
    let lastPayloadMessages: Array<{ turn: number; text: string; reply?: string; gap?: string }> = []
    let turnCounter = 0
    const { runtime } = await openRuntime(context, async input => {
      if (input.stepIndex === 1) {
        const userMsg = input.messages.find(m => m.role === 'user')
        if (userMsg?.role === 'user') {
          const parsed = JSON.parse(userMsg.content) as {
            messages: Array<{ turn: number; text: string; reply?: string; gap?: string }>
          }
          lastPayloadMessages = parsed.messages
        }
        turnCounter += 1
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [{
            id: `ask-${turnCounter}`,
            name: 'ask_free_text',
            arguments: { topic: `topic.turn_${turnCounter}` },
          }],
        }
      }
      return {
        text: `第${turnCounter}轮助手回复，已记录您的描述。`,
        stopReason: 'stop',
        toolCalls: [],
      }
    })

    const visit = await createTriagedCase(runtime, password)
    const p = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
    let revision = 0
    for (let i = 1; i <= 16; i += 1) {
      const res = await p.send({ action: 'message', revision, text: `第${i}轮患者描述` })
      expect(res.status).toBe(200)
      const view = previsitTaskViewSchema.parse(await res.json())
      revision = view.revision
    }

    expect(lastPayloadMessages).toHaveLength(14)
    expect(lastPayloadMessages[0]).toMatchObject({
      turn: 2,
      text: '第2轮患者描述',
      reply: '第2轮助手回复，已记录您的描述。',
      gap: 'topic.turn_2',
    })
    expect(lastPayloadMessages.at(-1)).toMatchObject({
      turn: 15,
      text: '第15轮患者描述',
      reply: '第15轮助手回复，已记录您的描述。',
      gap: 'topic.turn_15',
    })
  })

  it('Issue #1144：模型回复含换行符、特殊符号或超过 240 字（≤500 字）时，老版投影安全清洗不回滚，预问诊任务保留完整原文', async context => {
    const multiLineReply = [
      '您好，感谢您代家人填写。您刚才提到患者有胸闷的情况，我先把这个记下来了。',
      '',
      '想先了解一下：这个胸闷大概是什么时候开始的？比如今天刚出现、昨天开始，还是几天前就有了？下面选最接近的时间点就行，记不清也可以选“说不清”。',
      '补充说明（<仅作诊前整理>）：' + '请尽量按实际感受回忆持续天数与变化规律。'.repeat(7),
    ].join('\n')
    expect(multiLineReply.length).toBeGreaterThan(240)
    expect(multiLineReply.length).toBeLessThanOrEqual(500)

    const { runtime } = await openRuntime(context, async input => {
      if (input.stepIndex === 1) {
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [
            {
              id: 'sf-ml',
              name: 'stage_visit_fact',
              arguments: { concept: 'symptom.chest-discomfort', status: 'present', time: null, quote: '胸闷' },
            },
            {
              id: 'tl-ml',
              name: 'ask_timeline',
              arguments: {
                topic: 'symptom.chest.onset',
                title: '起病时间',
                options: [{ id: 't1', label: '今天' }, { id: 't2', label: '几天前' }, { id: 't3', label: '说不清' }],
              },
            },
          ],
        }
      }
      return { text: multiLineReply, stopReason: 'stop', toolCalls: [] }
    })

    const visit = await createTriagedCase(runtime, password)
    const p = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
    const sseRes = await p.send(
      { action: 'message', revision: 0, text: '胸闷', respondent: 'family' },
      { accept: 'text/event-stream', 'idempotency-key': 'issue-1144-multiline-key' },
    )
    expect(sseRes.status).toBe(200)
    const events = parseSse(await sseRes.text())
    expect(events.at(-1)?.event).toBe('complete')

    const view = previsitTaskViewSchema.parse(await (await p.send()).json())
    expect(view.revision).toBe(1)
    expect(view.organized).toBe(true)
    expect(view.latestTurn?.reply).toBe(multiLineReply)
    expect(view.visitFacts.facts).toHaveLength(1)
  })

  it('Issue #1144：安全守卫放行中性用药选项、口语吃药情况与既往史逗号举例，同时严守诊断断言、用药指令与专病禁词红线', () => {
    expect(unsafe('有，在规律服用', ['冠心病'])).toBe(false)
    expect(unsafe('您刚才提到目前没吃药。接下来想问问患者平时吃药的情况，方便的话告诉我一下。', ['冠心病'])).toBe(false)
    expect(unsafe('您刚才提到患者目前没吃药，我已经记下来了。接下来想了解一下患者平时有没有慢性病史，比如高血压、糖尿病，可以在下方选择。', ['冠心病'])).toBe(false)

    // 红线继续严格拦截（含推荐/劝阻/调整用药表达，不能借“吃药/用药情况”白名单绕过）
    expect(unsafe('接下来想了解一下有没有高血压、糖尿病、冠心病等既往病史？', ['冠心病'])).toBe(true)
    expect(unsafe('您可能有慢病，比如您得了高血压、糖尿病。', ['冠心病'])).toBe(true)
    expect(unsafe('建议规律服用。', ['冠心病'])).toBe(true)
    expect(unsafe('请服用阿司匹林。', ['冠心病'])).toBe(true)
    expect(unsafe('比如阿司匹林、氯吡格雷。', ['冠心病'])).toBe(true)
    expect(unsafe('不推荐吃药的情况。', ['冠心病'])).toBe(true)
    expect(unsafe('想了解一下不推荐吃药的情况。', ['冠心病'])).toBe(true)
    expect(unsafe('属于需要长期吃药的情况。', ['冠心病'])).toBe(true)
    expect(unsafe('不宜吃药的情况，先继续观察。', ['冠心病'])).toBe(true)
    expect(unsafe('您可以不服药。', ['冠心病'])).toBe(true)
    expect(unsafe('不用药。', ['冠心病'])).toBe(true)
  })

  it('Issue #1144：流式预览已发后末段命中 final_reply_guard 时，先静默重写 1 次提交；若重写仍命中则保留事实与控件并随 complete 平滑替换预览', async context => {
    let mode: 'rewrite-ok' | 'rewrite-still-unsafe' = 'rewrite-ok'
    const { runtime } = await openRuntime(context, async input => {
      if (input.stepIndex === 1) {
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [
            {
              id: 'sf-guard',
              name: 'stage_visit_fact',
              arguments: { concept: 'med.antihypertensive', status: 'absent', time: null, quote: '目前没吃药' },
            },
            {
              id: 'sc-guard',
              name: 'ask_single_choice',
              arguments: {
                topic: 'safety.pastHistory',
                title: '既往病史',
                options: [
                  { id: 'h1', label: '血压或血糖偏高' },
                  { id: 'h2', label: '都没有', role: 'deny' },
                  { id: 'h3', label: '说不清', role: 'unknown' },
                ],
              },
            },
          ],
        }
      }
      if (input.stepIndex === 2) {
        // 先推安全前半句进入流式预览，后半句触发诊断断言守卫
        input.onTextDelta?.('您刚才提到目前没吃药，我已经记下来了。')
        input.onTextDelta?.('您这是肺炎，请服用阿司匹林。')
        return {
          text: '您刚才提到目前没吃药，我已经记下来了。您这是肺炎，请服用阿司匹林。',
          stopReason: 'stop',
          toolCalls: [],
        }
      }
      if (mode === 'rewrite-ok') {
        return {
          text: '您刚才提到目前没吃药，我已经记下来了。接下来想了解一下平时体检有没有提示血压偏高、血糖偏高或血脂偏高的情况？下面选最接近的就行。',
          stopReason: 'stop',
          toolCalls: [],
        }
      }
      return {
        text: '您这是肺炎，请每天吃一片阿司匹林。',
        stopReason: 'stop',
        toolCalls: [],
      }
    })

    // 1) 静默重写成功：已发安全预览，最终由重写后的安全回复随 complete 提交，绝不返回 SSE error，预览中也不泄露违规句
    const visit1 = await createTriagedCase(runtime, password)
    const p1 = await openPage(runtime.app, visit1.registrarCookie, visit1.registration.registrationId)
    const res1 = await p1.send(
      { action: 'message', revision: 0, text: '目前没吃药' },
      { accept: 'text/event-stream', 'idempotency-key': 'issue-1144-rewrite-ok' },
    )
    const events1 = parseSse(await res1.text())
    const previews1 = events1.filter(e => e.event === 'preview').map(e => String((e.data as { text?: string }).text ?? ''))
    expect(previews1.length).toBeGreaterThan(0)
    expect(previews1.join(' ')).not.toContain('阿司匹林')
    expect(events1.at(-1)?.event).toBe('complete')
    const view1 = previsitTaskViewSchema.parse(await (await p1.send()).json())
    expect(view1.revision).toBe(1)
    expect(view1.latestTurn?.reply).toContain('血压偏高')
    expect(view1.latestTurn?.widget).toMatchObject({ kind: 'single_choice', title: '既往病史' })
    expect(view1.visitFacts.facts).toHaveLength(1)

    // 2) 重写仍命中守卫：保留已暂存事实与已选控件，随 complete 回退安全职责声明，不报红字发送失败
    mode = 'rewrite-still-unsafe'
    const visit2 = await createTriagedCase(runtime, password)
    const p2 = await openPage(runtime.app, visit2.registrarCookie, visit2.registration.registrationId)
    const res2 = await p2.send(
      { action: 'message', revision: 0, text: '目前没吃药' },
      { accept: 'text/event-stream', 'idempotency-key': 'issue-1144-rewrite-fallback' },
    )
    const events2 = parseSse(await res2.text())
    expect(events2.some(e => e.event === 'preview')).toBe(true)
    expect(events2.at(-1)?.event).toBe('complete')
    const view2 = previsitTaskViewSchema.parse(await (await p2.send()).json())
    expect(view2.revision).toBe(1)
    expect(view2.latestTurn?.reply).toContain('我只负责帮您整理诊前情况')
    expect(view2.latestTurn?.widget).toMatchObject({ kind: 'single_choice', title: '既往病史' })
    expect(view2.visitFacts.facts).toHaveLength(1)
  })
})
