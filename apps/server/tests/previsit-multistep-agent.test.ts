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

  it('A06 超预算（>6 步与 >12 工具）和重启恢复均安全降级或延续会话', async context => {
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
          toolCalls: Array.from({ length: 13 }, (_, idx) => ({ id: `t-${idx}`, name: 'read_knowledge', arguments: {} })),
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
    expect(offeredNames).toEqual(expect.arrayContaining([
      'stage_patient_question', 'ask_single_choice', 'ask_multi_choice', 'ask_body_location',
      'ask_timeline', 'ask_scale', 'ask_number', 'ask_medication', 'ask_document', 'ask_conflict', 'ask_free_text',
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
    expect(dupResult).toEqual({ ok: false, reason: 'widget_duplicate_options' })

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
})
