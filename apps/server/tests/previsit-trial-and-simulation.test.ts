import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  doctorQueueSchema,
  scenarioStateSchema,
} from '@clinmesh/contracts/his'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import {
  DEFAULT_PREVISIT_TRIAL_MAX_SLOTS,
  documentReceiptSchema,
  patientDocumentsSchema,
  previsitTrialIssueResponseSchema,
} from '@clinmesh/contracts/patient-channel'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import { describe, expect, it, vi, type TestContext } from 'vitest'
import {
  beginChatCompletionUsage,
  settleChatCompletionUsage,
} from '../src/infrastructure/ai/openai-chat-completions.ts'
import type { PrevisitMultiStepProvider } from '../src/kernel/index.ts'
import { PATIENT_CHANNEL_PORT } from '../src/modules/identity/ports.ts'
import { PREVISIT_TRIAL_MONITOR_PORT } from '../src/modules/previsit/infra/ephemeral-tasks.ts'
import { signIn } from './fixtures/imaging-scenario.ts'
import {
  commandHeaders,
  createTriagedCase,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { FAST_TEST_PASSWORD_HASHER, createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const origin = 'http://localhost'
const password = 'Synthetic-Demo-Password-2026!'
const jsonHeaders = { origin, 'content-type': 'application/json' }

function baseOptions(context: TestContext, prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  context.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return {
    databasePath: join(root, 'trial.sqlite'),
    migrationMode: 'apply' as const,
    demoPassword: password,
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    authBaseUrl: origin,
    trustedOrigins: [origin],
    authSecret: 'synthetic-trial-auth-secret-at-least-32-chars',
    cursorSecret: 'synthetic-trial-cursor-secret-at-least-32-chars',
    dataGovernance: { runtimeDataDir: root, syncOnBoot: false },
    skipStartupExamVerification: true,
  }
}

function createControlledMultiStepProvider(options: {
  readonly onStep?: (input: Parameters<PrevisitMultiStepProvider['runStep']>[0]) => Promise<void> | void
  readonly reply?: string
  readonly stageSymptom?: { readonly concept: string; readonly conceptName: string; readonly quote: string }
}): PrevisitMultiStepProvider {
  return {
    supportsUsageAccounting: false,
    async runStep(input) {
      await options.onStep?.(input)
      const hasToolResult = input.messages.some(msg => msg.role === 'toolResult')
      if (!hasToolResult) {
        const toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = []
        if (options.stageSymptom) {
          toolCalls.push({
            id: `call-stage-${randomUUID()}`,
            name: 'stage_visit_fact',
            arguments: {
              concept: options.stageSymptom.concept,
              conceptName: options.stageSymptom.conceptName,
              status: 'present',
              time: null,
              quote: options.stageSymptom.quote,
            },
          })
        }
        toolCalls.push({
          id: `call-select-${randomUUID()}`,
          name: 'select_question_widget',
          arguments: {
            topic: 'symptom.onset',
            chiefComplaint: '体验自述症状',
            summary: '患者在独立试诊中描述症状。',
            widget: {
              kind: 'single_choice',
              id: 'onset_choice',
              title: '起病方式',
              options: [
                { id: 'sudden', label: '突然出现' },
                { id: 'gradual', label: '慢慢加重' },
              ],
            },
          },
        })
        return {
          model: 'synthetic-multistep',
          provider: 'synthetic',
          text: '',
          toolCalls,
          stopReason: 'toolUse',
        }
      }
      const replyText = options.reply ?? '好的，请问这个症状是突然出现还是慢慢加重的？'
      input.onTextDelta?.(replyText)
      return {
        model: 'synthetic-multistep',
        provider: 'synthetic',
        text: replyText,
        toolCalls: [],
        stopReason: 'stop',
      }
    },
  }
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0]!.trim()
}

function tableCounts(runtime: { database: { driver: { prepare: (sql: string) => { get: () => unknown } } } }) {
  const tables = [
    'previsit_task',
    'previsit_task_utterance',
    'previsit_task_supplement',
    'previsit_intake_session',
    'visit_fact_snapshot',
    'patient_channel_session',
    'patient_document',
    'outpatient_case',
    'registration',
    'clinical_document_draft',
    'signed_clinical_document',
  ] as const
  return Object.fromEntries(
    tables.map(table => {
      const row = runtime.database.driver.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }
      return [table, row.count]
    }),
  )
}

function parseSseEvents(raw: string): Array<{ event: string; data: unknown }> {
  const out: Array<{ event: string; data: unknown }> = []
  for (const block of raw.split('\n\n')) {
    const trimmed = block.trim()
    if (!trimmed) continue
    let event = 'message'
    const dataLines: string[] = []
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
    if (dataLines.length > 0) {
      out.push({ event, data: JSON.parse(dataLines.join('\n')) })
    }
  }
  return out
}

async function issueTrial(app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> }, profile?: string) {
  const res = await app.request('/api/patient-channel/previsit/trial', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify(profile ? { profile } : {}),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const data = previsitTrialIssueResponseSchema.parse(await res.json())
  const setCookie = res.headers.get('set-cookie') ?? ''
  const pair = cookiePair(setCookie)
  const pageHeader = res.headers.get('x-patient-page')
  expect(pageHeader).toBe(data.sessionId)
  expect(pair).toMatch(new RegExp(`^cm_patient_t_${data.slotNumber}=`))
  return { data, cookiePair: pair, setCookie }
}

describe('A08 独立试诊池、多标签页隔离与零正式库写入', () => {
  it('默认关闭试诊入口时明确拒绝且不签发凭据', async context => {
    const runtime = await createTestClinMeshRuntime(baseOptions(context, 'previsit-trial-disabled-'))
    context.onTestFinished(() => runtime.close())
    const channel = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)

    const res = await runtime.app.request('/api/patient-channel/previsit/trial', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(403)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(channel.listTrialSessions()).toEqual([])
  }, 30_000)

  it('试诊支持多步 SSE、临时附件与提交，且对正式 SQLite 表零写入', async context => {
    const provider = createControlledMultiStepProvider({
      stageSymptom: { concept: 'symptom.tinnitus', conceptName: '耳鸣', quote: '左耳耳鸣三天' },
    })
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-trial-sse-'),
      trialEntryEnabled: true,
      previsitMultiStepProvider: provider,
    })
    context.onTestFinished(() => runtime.close())
    const monitor = runtime.moduleHost.ports.resolve(PREVISIT_TRIAL_MONITOR_PORT)
    const beforeCounts = tableCounts(runtime)

    const trial = await issueTrial(runtime.app, 'ent')
    expect(trial.data.maxSlots).toBe(DEFAULT_PREVISIT_TRIAL_MAX_SLOTS)
    const pageHeaders = {
      ...jsonHeaders,
      cookie: trial.cookiePair,
      'x-patient-page': trial.data.sessionId,
    }

    const initialRes = await runtime.app.request('/api/patient-channel/previsit/task', { headers: pageHeaders })
    expect(initialRes.status).toBe(200)
    const initial = previsitTaskViewSchema.parse(await initialRes.json())
    expect(initial.revision).toBe(0)
    expect(initial.registration?.department).toBe('耳科')

    // SSE 多步问诊轮次
    const sseRes = await runtime.app.request('/api/patient-channel/previsit/task', {
      method: 'POST',
      headers: {
        ...pageHeaders,
        accept: 'text/event-stream, application/json',
        'idempotency-key': 'trial-sse-turn-1',
      },
      body: JSON.stringify({
        action: 'message',
        revision: 0,
        expectedFactsVersion: 0,
        text: '左耳耳鸣三天',
      }),
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    const events = parseSseEvents(await sseRes.text())
    expect(events.some(item => item.event === 'progress')).toBe(true)
    expect(events.some(item => item.event === 'preview')).toBe(true)
    const completeEvent = events.find(item => item.event === 'complete')
    expect(completeEvent).toBeTruthy()
    const afterTurn = previsitTaskViewSchema.parse(completeEvent!.data)
    expect(afterTurn.revision).toBe(1)
    expect(afterTurn.visitFacts.version).toBe(1)
    expect(afterTurn.visitFacts.facts).toHaveLength(1)
    expect(afterTurn.latestTurn?.widget?.kind).toBe('single_choice')

    // 临时附件上传 / 列表 / 撤回
    const uploadKey = randomUUID()
    const uploadRes = await runtime.app.request('/api/patient-channel/documents', {
      method: 'POST',
      headers: {
        origin,
        cookie: trial.cookiePair,
        'x-patient-page': trial.data.sessionId,
        'content-type': 'application/pdf',
        'idempotency-key': uploadKey,
      },
      body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    })
    expect(uploadRes.status, await uploadRes.clone().text()).toBe(200)
    const uploaded = documentReceiptSchema.parse(await uploadRes.json())
    expect(uploaded.version).toBe(1)

    const listRes = await runtime.app.request('/api/patient-channel/documents', {
      headers: { cookie: trial.cookiePair, 'x-patient-page': trial.data.sessionId },
    })
    expect(listRes.status).toBe(200)
    expect(patientDocumentsSchema.parse(await listRes.json()).documents).toHaveLength(1)
    expect(monitor.listAttachments(trial.data.sessionId)).toHaveLength(1)

    const withdrawRes = await runtime.app.request(`/api/patient-channel/documents/${uploaded.documentId}/withdraw`, {
      method: 'POST',
      headers: { origin, cookie: trial.cookiePair, 'x-patient-page': trial.data.sessionId },
    })
    expect(withdrawRes.status).toBe(200)
    expect(documentReceiptSchema.parse(await withdrawRes.json()).version).toBe(2)

    // 试诊提交
    const submitRes = await runtime.app.request('/api/patient-channel/previsit/task', {
      method: 'POST',
      headers: { ...pageHeaders, 'idempotency-key': 'trial-submit-1' },
      body: JSON.stringify({ action: 'submit', revision: afterTurn.revision, expectedFactsVersion: 1 }),
    })
    expect(submitRes.status).toBe(200)
    const submitted = previsitTaskViewSchema.parse(await submitRes.json())
    expect(submitted.receipt?.method).toBe('patient')
    expect(monitor.getMonitorSnapshot(trial.data.sessionId)).toMatchObject({
      status: 'submitted',
      rounds: 1,
      factCount: 1,
      factsVersion: 1,
    })

    // 严格核对正式 SQLite 表零新增记录
    expect(tableCounts(runtime)).toEqual(beforeCounts)
  })

  it('双标签页共享 cookie jar 互不串答，跨页凭证失效，且与正式会话共存', async context => {
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-trial-tabs-'),
      trialEntryEnabled: true,
    })
    context.onTestFinished(() => runtime.close())

    const visit = await createTriagedCase(runtime, password)
    const issueRes = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: commandHeaders(visit.registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
    })
    const { entryToken, data: { sessionId: formalPageId } } = issueEntryResponseSchema.parse(await issueRes.json())
    const exchangeRes = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ entryToken }),
    })
    const formalCookie = cookiePair(exchangeRes.headers.get('set-cookie')!)

    const tab1 = await issueTrial(runtime.app, 'ent')
    const tab2 = await issueTrial(runtime.app, 'cardiology')
    const sharedJar = `${formalCookie}; ${tab1.cookiePair}; ${tab2.cookiePair}`

    const sendMsg = (pageId: string, text: string, cookie = sharedJar) =>
      runtime.app.request('/api/patient-channel/previsit/task', {
        method: 'POST',
        headers: { ...jsonHeaders, cookie, 'x-patient-page': pageId, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ action: 'message', revision: 0, text }),
      })

    expect((await sendMsg(tab1.data.sessionId, '标签页一：左耳耳鸣')).status).toBe(200)
    expect((await sendMsg(tab2.data.sessionId, '标签页二：上坡胸闷')).status).toBe(200)
    expect((await sendMsg(formalPageId, '正式患者：头晕三天')).status).toBe(200)

    const readTask = async (pageId: string, cookie = sharedJar) =>
      previsitTaskViewSchema.parse(await (await runtime.app.request('/api/patient-channel/previsit/task', {
        headers: { cookie, 'x-patient-page': pageId },
      })).json())

    expect((await readTask(tab1.data.sessionId)).messages.map(m => m.text)).toEqual(['标签页一：左耳耳鸣'])
    expect((await readTask(tab2.data.sessionId)).messages.map(m => m.text)).toEqual(['标签页二：上坡胸闷'])
    expect((await readTask(formalPageId)).messages.map(m => m.text)).toEqual(['正式患者：头晕三天'])

    // 错配 cookie / page 必须被拒绝
    const mismatch = await runtime.app.request('/api/patient-channel/previsit/task', {
      headers: { cookie: tab1.cookiePair, 'x-patient-page': tab2.data.sessionId },
    })
    expect(mismatch.status).toBe(401)
  })

  it('默认 15 槽位 LRU 回收第 16 个会话并彻底清理附件、任务、监控快照与旧凭据', async context => {
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-trial-lru-15-'),
      trialEntryEnabled: true,
    })
    context.onTestFinished(() => runtime.close())
    const channel = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)
    const monitor = runtime.moduleHost.ports.resolve(PREVISIT_TRIAL_MONITOR_PORT)
    const evicted: string[] = []
    channel.onTrialSessionEvicted(id => evicted.push(id))

    const sessions: Array<Awaited<ReturnType<typeof issueTrial>>> = []
    for (let i = 0; i < 15; i += 1) {
      const issued = await issueTrial(runtime.app, 'ent')
      expect(issued.data.slotNumber).toBe(i + 1)
      expect(issued.data.activeCount).toBe(i + 1)
      expect(issued.data.maxSlots).toBe(15)
      sessions.push(issued)
    }

    const s1 = sessions[0]!
    const s2 = sessions[1]!
    // 为 S2 写入消息与附件
    expect((await runtime.app.request('/api/patient-channel/previsit/task', {
      method: 'POST',
      headers: { ...jsonHeaders, cookie: s2.cookiePair, 'x-patient-page': s2.data.sessionId, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ action: 'message', revision: 0, text: 'S2 试诊原话' }),
    })).status).toBe(200)
    expect((await runtime.app.request('/api/patient-channel/documents', {
      method: 'POST',
      headers: {
        origin,
        cookie: s2.cookiePair,
        'x-patient-page': s2.data.sessionId,
        'content-type': 'image/png',
        'idempotency-key': randomUUID(),
      },
      body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    })).status).toBe(200)
    expect(monitor.getMonitorSnapshot(s2.data.sessionId)?.attachmentCount).toBe(1)

    // 活跃访问 S1 以及 S3..S15，使 S2 成为最久未用槽位
    expect((await runtime.app.request('/api/patient-channel/previsit/task', {
      headers: { cookie: s1.cookiePair, 'x-patient-page': s1.data.sessionId },
    })).status).toBe(200)
    for (let i = 2; i < 15; i += 1) {
      const target = sessions[i]!
      expect((await runtime.app.request('/api/patient-channel/previsit/task', {
        headers: { cookie: target.cookiePair, 'x-patient-page': target.data.sessionId },
      })).status).toBe(200)
    }

    // 签发第 16 个会话 -> LRU 回收 S2 并复用槽位 2
    const s16 = await issueTrial(runtime.app, 'general')
    expect(s16.data.slotNumber).toBe(2)
    expect(s16.data.activeCount).toBe(15)
    expect(s16.data.maxSlots).toBe(15)
    expect(evicted).toEqual([s2.data.sessionId])

    // S1 仍有效，S2 旧凭据及监控读取全部失效
    expect((await runtime.app.request('/api/patient-channel/previsit/task', {
      headers: { cookie: s1.cookiePair, 'x-patient-page': s1.data.sessionId },
    })).status).toBe(200)
    expect((await runtime.app.request('/api/patient-channel/previsit/task', {
      headers: { cookie: s2.cookiePair, 'x-patient-page': s2.data.sessionId },
    })).status).toBe(401)
    expect((await runtime.app.request('/api/patient-channel/previsit/task', {
      method: 'POST',
      headers: { ...jsonHeaders, cookie: s2.cookiePair, 'x-patient-page': s2.data.sessionId, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ action: 'message', revision: 1, text: '失效写入' }),
    })).status).toBe(401)
    expect((await runtime.app.request('/api/patient-channel/documents', {
      headers: { cookie: s2.cookiePair, 'x-patient-page': s2.data.sessionId },
    })).status).toBe(401)
    expect((await runtime.app.request('/api/patient-channel/documents', {
      method: 'POST',
      headers: {
        origin,
        cookie: s2.cookiePair,
        'x-patient-page': s2.data.sessionId,
        'content-type': 'image/png',
        'idempotency-key': randomUUID(),
      },
      body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    })).status).toBe(401)
    // S16 复用 slot 2 cookie 也不能读取 S2
    expect((await runtime.app.request('/api/patient-channel/previsit/task', {
      headers: { cookie: s16.cookiePair, 'x-patient-page': s2.data.sessionId },
    })).status).toBe(401)
    expect(monitor.getMonitorSnapshot(s2.data.sessionId)).toBeUndefined()
    expect(monitor.listAttachments(s2.data.sessionId)).toEqual([])
    expect(monitor.hasSession(s2.data.sessionId)).toBe(false)
    expect(channel.listTrialSessions().some(item => item.sessionId === s2.data.sessionId)).toBe(false)
    expect(channel.listTrialSessions()).toHaveLength(15)
  })

  it('自定义 trialMaxSlots=3 时第 4 个会话回收槽位 1', async context => {
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-trial-lru-3-'),
      trialEntryEnabled: true,
      trialMaxSlots: 3,
    })
    context.onTestFinished(() => runtime.close())
    const channel = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)

    const s1 = await issueTrial(runtime.app)
    const s2 = await issueTrial(runtime.app)
    const s3 = await issueTrial(runtime.app)
    expect([s1.data.slotNumber, s2.data.slotNumber, s3.data.slotNumber]).toEqual([1, 2, 3])
    expect(s3.data.maxSlots).toBe(3)

    const s4 = await issueTrial(runtime.app)
    expect(s4.data.slotNumber).toBe(1)
    expect(s4.data.activeCount).toBe(3)
    expect(channel.isTrialSession(s1.data.sessionId)).toBe(false)
    expect(channel.listTrialSessions().map(item => item.sessionId)).toEqual([
      s4.data.sessionId,
      s2.data.sessionId,
      s3.data.sessionId,
    ])
  })

  it('启用试诊时，正式入口无效、被取代或完诊均绝不静默降级为试诊', async context => {
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-no-downgrade-'),
      trialEntryEnabled: true,
    })
    context.onTestFinished(() => runtime.close())
    const channel = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)

    const badExchange = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ entryToken: 'non-existent-formal-token' }),
    })
    expect(badExchange.status).toBe(401)
    expect(channel.listTrialSessions()).toEqual([])

    const visit = await createTriagedCase(runtime, password)
    const issue1 = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: commandHeaders(visit.registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
    })
    const first = issueEntryResponseSchema.parse(await issue1.json())
    const ex1 = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ entryToken: first.entryToken }),
    })
    const cookie1 = cookiePair(ex1.headers.get('set-cookie')!)

    // 重签使旧正式会话失效
    const issue2 = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: commandHeaders(visit.registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
    })
    const second = issueEntryResponseSchema.parse(await issue2.json())
    const ex2 = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ entryToken: second.entryToken }),
    })
    const cookie2 = cookiePair(ex2.headers.get('set-cookie')!)

    const replacedRes = await runtime.app.request('/api/patient-channel/previsit/task', {
      headers: { cookie: cookie1, 'x-patient-page': first.data.sessionId },
    })
    expect(replacedRes.status).toBe(401)
    expect(await replacedRes.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_ENTRY_REPLACED' } })

    // 完诊后正式会话报 VISIT_ENDED，绝不产生试诊槽位
    runtime.database.driver.prepare('UPDATE registration SET status=? WHERE registration_id=?').run('completed', visit.registration.registrationId)
    runtime.database.driver.prepare('UPDATE outpatient_case SET status=? WHERE case_id=?').run('completed', visit.caseId)
    const endedRes = await runtime.app.request('/api/patient-channel/previsit/task', {
      headers: { cookie: cookie2, 'x-patient-page': second.data.sessionId },
    })
    expect(endedRes.status).toBe(401)
    expect(await endedRes.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_VISIT_ENDED' } })
    expect(channel.listTrialSessions()).toEqual([])
  })
})

describe('A09 黄金案例双模式统一入口、多步模拟与零 Case Truth 泄漏', () => {
  it('仅配置 previsitMultiStepProvider 也可推进 AI 模拟并支持 human / ai 双模式完成问诊与重开', async context => {
    const multiStepPayloads: string[] = []
    const multiStepProvider = createControlledMultiStepProvider({
      onStep(input) {
        multiStepPayloads.push(JSON.stringify(input.messages))
      },
      reply: '已记录您的情况，请问还有什么补充？',
    })
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-sim-multistep-only-'),
      previsitMultiStepProvider: multiStepProvider,
    })
    context.onTestFinished(() => runtime.close())

    const admin = await signIn(runtime)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const scenario = scenarioStateSchema.parse(
      await (await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: admin } })).json(),
    )

    // AI 模式（无 consultationModel，仅多步 provider）
    const aiSelection = {
      draftId: 'chest-a' as const,
      version: '2026-12-15.r1' as const,
      runId: randomUUID(),
      previsitMode: 'ai' as const,
      participation: 'ai' as const,
      handoff: 'automatic' as const,
    }
    const aiPrep = await runtime.app.request('/api/sim/v1/synthetic-cases/golden-pack/prepare', {
      method: 'POST',
      headers: commandHeaders(doctor),
      body: JSON.stringify({ input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: aiSelection } }),
    })
    expect(aiPrep.status, await aiPrep.clone().text()).toBe(200)
    const aiData = authoredCasePackPrepareResponseSchema.parse(await aiPrep.json())
    expect(aiData.previsitEntryPath).toBeUndefined()
    expect(multiStepPayloads.length).toBeGreaterThanOrEqual(1)
    expect(multiStepPayloads.join('\n')).not.toMatch(/caseTruth|hiddenDiagnosis|answerPoints|混合斑块|重度狭窄|左前降支近段/i)

    const aiQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting', { headers: { cookie: doctor } })).json(),
    )
    const aiVisit = aiQueue.items.find(item => item.caseId === aiData.data.handoff?.outpatientCaseId)!
    expect(aiVisit.previsitProgress).toEqual({ handedOff: true, rounds: 1 })
    const startAi = await runtime.app.request(`/api/his/v1/encounters/${aiVisit.encounterId}/actions/start-first-visit`, {
      method: 'POST',
      headers: commandHeaders(doctor),
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${aiVisit.encounterId}`]: aiVisit.encounterVersion, [`Task/${aiVisit.taskId}`]: aiVisit.taskVersion },
        input: {},
      }),
    })
    expect(startAi.status).toBe(200)

    // 重开为 human 模式并返回患者入口链接
    const humanSelection = {
      draftId: 'chest-a' as const,
      version: '2026-12-15.r1' as const,
      runId: randomUUID(),
      previsitMode: 'human' as const,
      participation: 'human' as const,
      handoff: 'automatic' as const,
    }
    const humanPrep = await runtime.app.request('/api/sim/v1/synthetic-cases/golden-pack/prepare', {
      method: 'POST',
      headers: commandHeaders(doctor),
      body: JSON.stringify({
        input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: humanSelection, restart: true },
      }),
    })
    expect(humanPrep.status, await humanPrep.clone().text()).toBe(200)
    const humanData = authoredCasePackPrepareResponseSchema.parse(await humanPrep.json())
    expect(humanData.previsitEntryPath).toMatch(/^\/p\/previsit#/)
  }, 30_000)

  it('医生提前接诊立即中止在途多步 AI 模拟并锁定未核对交接，且模拟患者与模型绝不接触 Case Truth', async context => {
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    let releaseBlocked!: () => void
    let blockedSignal: AbortSignal | undefined
    const patientInputs: unknown[] = []
    const multiStepInputs: string[] = []
    let stepCalls = 0

    const multiStepProvider: PrevisitMultiStepProvider = {
      supportsUsageAccounting: false,
      async runStep(input) {
        stepCalls += 1
        multiStepInputs.push(JSON.stringify(input.messages))
        if (stepCalls >= 3) {
          blockedSignal = input.signal
          markStarted()
          await new Promise<void>((resolve, reject) => {
            releaseBlocked = resolve
            input.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
          })
        }
        if (input.messages.some(msg => msg.role === 'toolResult')) {
          return { model: 'synthetic-ms', provider: 'synthetic', text: '请问持续多久了？', toolCalls: [], stopReason: 'stop' }
        }
        return {
          model: 'synthetic-ms',
          provider: 'synthetic',
          text: '',
          toolCalls: [{ id: `sel-${stepCalls}`, name: 'select_question_widget', arguments: { topic: 'symptom.duration' } }],
          stopReason: 'toolUse',
        }
      },
    }

    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-sim-abort-'),
      previsitMultiStepProvider: multiStepProvider,
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          const isReview = input.schemaName === 'previsit_patient' && Object.hasOwn(input.userPayload as object, 'reply')
          if (!isReview) {
            patientInputs.push(input.userPayload)
            const attempt = beginChatCompletionUsage(input, {
              provider: 'synthetic',
              model: input.model,
              outputLimit: null,
              kind: 'initial',
              reservationBoundary: {
                adapter: 'openai-chat',
                version: 'openai-chat-v1',
                inputTokens: null,
                outputTokens: null,
                reason: 'output-limit-unbounded',
              },
            })
            settleChatCompletionUsage(input, attempt, {
              status: 'succeeded',
              actualModel: input.model,
              usage: { inputTokens: 2, outputTokens: 1, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 3, mapping: 'openai-v1' },
            })
            return { model: input.model, content: JSON.stringify({ reply: '大概五分钟左右，停下来休息就能好。', done: false }) }
          }
          return { model: input.model, content: JSON.stringify({ verdict: 'supported' }) }
        },
      },
    })
    context.onTestFinished(() => {
      releaseBlocked?.()
      return runtime.close()
    })

    const admin = await signIn(runtime)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const scenario = scenarioStateSchema.parse(
      await (await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: admin } })).json(),
    )

    const prepareSql = vi.spyOn(runtime.database.driver, 'prepare')
    const prepPromise = runtime.app.request('/api/sim/v1/synthetic-cases/golden-pack/prepare', {
      method: 'POST',
      headers: commandHeaders(doctor),
      body: JSON.stringify({
        input: {
          expectedEpoch: scenario.epoch,
          journey: 'coronary-outpatient',
          selection: {
            draftId: 'chest-a',
            version: '2026-12-15.r1',
            runId: randomUUID(),
            previsitMode: 'ai',
            participation: 'ai',
            handoff: 'automatic',
          },
        },
      }),
    })
    await started
    const sqlStatements = prepareSql.mock.calls.map(([sql]) => sql)
    prepareSql.mockRestore()
    expect(sqlStatements.filter(sql => !/^\s*INSERT INTO synthetic_case_truth/i.test(sql))
      .filter(sql => /synthetic_case_truth|hidden_resources?_.*json|answer_points|hidden_diagnosis/i.test(sql))).toEqual([])

    const queue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting', { headers: { cookie: doctor } })).json(),
    )
    const visit = queue.items[0]!
    const startRes = await runtime.app.request(`/api/his/v1/encounters/${visit.encounterId}/actions/start-first-visit`, {
      method: 'POST',
      headers: commandHeaders(doctor),
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${visit.encounterId}`]: visit.encounterVersion, [`Task/${visit.taskId}`]: visit.taskVersion },
        input: {},
      }),
    })
    expect(startRes.status).toBe(200)
    expect(blockedSignal?.aborted).toBe(true)

    const prepRes = await prepPromise
    expect(prepRes.status).toBe(200)
    const summary = previsitSummarySchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/previsit`, { headers: { cookie: doctor } })).json(),
    )
    expect(summary.handoff).toMatchObject({
      method: 'reception',
      reviewed: false,
      version: 1,
    })
    expect(patientInputs.length).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(patientInputs)).not.toMatch(/caseTruth|hiddenDiagnosis|answerPoints|混合斑块|重度狭窄|左前降支近段/i)
    expect(multiStepInputs.join('\n')).not.toMatch(/caseTruth|hiddenDiagnosis|answerPoints|混合斑块|重度狭窄|左前降支近段/i)
  }, 30_000)
})
