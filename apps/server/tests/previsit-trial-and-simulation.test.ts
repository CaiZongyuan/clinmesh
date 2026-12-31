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
import { KERNEL_MODEL_EXECUTION_PORT, type PrevisitMultiStepProvider } from '../src/kernel/index.ts'
import { CASE_SIMULATION_PORT } from '../src/modules/case-simulation/ports.ts'
import { PREVISIT_TASK_PORT } from '../src/modules/previsit/ports.ts'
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
          name: 'ask_single_choice',
          arguments: {
            topic: 'symptom.onset',
            title: '起病方式',
            chiefComplaint: '体验自述症状',
            summary: '患者在独立试诊中描述症状。',
            options: [
              { id: 'sudden', label: '突然出现' },
              { id: 'gradual', label: '慢慢加重' },
            ],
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

async function prepareGoldenVisit(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>, cookie: string, previsitMode: 'ai' | 'human',
) {
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
  const response = await runtime.app.request('/api/sim/v1/synthetic-cases/golden-pack/prepare', {
    method: 'POST', headers: commandHeaders(cookie),
    body: JSON.stringify({ input: { expectedEpoch: actor.epoch, journey: 'coronary-outpatient', restart: true, selection: {
      draftId: 'chest-a', version: '2026-12-15.r1', runId: randomUUID(), previsitMode, participation: 'ai', handoff: 'automatic',
    } } }),
  })
  const result = authoredCasePackPrepareResponseSchema.parse(await response.json())
  await runtime.moduleHost.ports.resolve(CASE_SIMULATION_PORT).waitForPrevisit?.(result.data.cases[0]!.case!.caseId)
  const queue = doctorQueueSchema.parse(await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting', { headers: { cookie } })).json())
  const visit = queue.items.find(item => item.caseId === result.data.handoff?.outpatientCaseId)!
  const scope = { visitId: result.data.handoff!.registrationId!, patientId: visit.patient.id }
  return { result, scope }
}

describe('黄金案例直接生成诊前反馈', () => {
  it('医生无需等待模型即可接诊，先交出可披露资料并拒绝迟到的改写', async context => {
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    let signal: AbortSignal | undefined
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-direct-race-'),
      previsitMultiStepProvider: {
        async runStep(input) {
          signal = input.signal
          await blocked
          return { stopReason: 'stop', toolCalls: [], text: '{"facts":[]}' }
        },
      },
    })
    context.onTestFinished(async () => { release(); await runtime.close() })
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
    const request = runtime.app.request('/api/sim/v1/synthetic-cases/golden-pack/prepare', {
      method: 'POST', headers: commandHeaders(cookie),
      body: JSON.stringify({ input: { expectedEpoch: actor.epoch, journey: 'coronary-outpatient', selection: {
        draftId: 'chest-a', version: '2026-12-15.r1', runId: randomUUID(),
        previsitMode: 'ai', participation: 'ai', handoff: 'automatic',
      } } }),
    })
    const response = await Promise.race([request, new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('病例入口阻塞于模型')), 5000).unref()
    })])
    const { data } = authoredCasePackPrepareResponseSchema.parse(await response.json())
    const queue = doctorQueueSchema.parse(await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting', { headers: { cookie } })).json())
    const visit = queue.items.find(item => item.caseId === data.handoff?.outpatientCaseId)!
    const start = await runtime.app.request(`/api/his/v1/encounters/${visit.encounterId}/actions/start-first-visit`, {
      method: 'POST', headers: commandHeaders(cookie),
      body: JSON.stringify({ input: {}, expectedVersions: {
        [`Encounter/${visit.encounterId}`]: visit.encounterVersion, [`Task/${visit.taskId}`]: visit.taskVersion,
      } }),
    })
    expect(start.status).toBe(200)
    expect(signal?.aborted).toBe(true)
    const tasks = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
    const scope = { visitId: data.handoff!.registrationId!, patientId: visit.patient.id }
    const before = tasks.handoff(actor, scope)
    expect(before).toMatchObject({ method: 'reception', reviewed: false,
      chiefComplaint: expect.stringContaining('胸口发紧'), summary: expect.stringContaining('高血压'),
      unorganizedMessages: [{ text: expect.stringContaining('阿托伐他汀') }] })
    release()
    await runtime.caseSimulation.waitForPrevisit?.(data.cases[0]!.case!.caseId)
    expect(tasks.handoff(actor, scope)).toEqual(before)
  }, 30_000)

  it('没有模型时依然交出可追溯自述，不伪造事实或继续对话', async context => {
    const runtime = await createTestClinMeshRuntime(baseOptions(context, 'previsit-source-only-'))
    context.onTestFinished(() => runtime.close())
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
    const { scope } = await prepareGoldenVisit(runtime, cookie, 'ai')
    const handoff = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT).handoff(actor, scope)
    expect(handoff).toMatchObject({
      organized: false, messages: [{ text: expect.stringContaining('高血压') }],
      visitFacts: { facts: [] }, simulation: [{ source: 'preset', status: 'degraded' }],
    })
  })


  it.for(['invalid', 'timeout'] as const)('单次整理失败保留自述且不重复请求：%s', async (mode, context) => {
    let calls = 0
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-once-fallback-'),
      previsitMultiStepProvider: {
        async runStep() {
          calls++
          if (mode === 'timeout') return new Promise<never>(() => {})
          return { stopReason: 'stop', toolCalls: [], text: 'invalid' }
        },
      },
    })
    context.onTestFinished(() => runtime.close())
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
    if (mode === 'timeout') {
      const port = runtime.moduleHost.ports.resolve(KERNEL_MODEL_EXECUTION_PORT)
      const timer = vi.spyOn(port, 'createGenerationSignal').mockImplementation(() => AbortSignal.timeout(25))
      context.onTestFinished(() => { timer.mockRestore() })
    }
    const { scope } = await prepareGoldenVisit(runtime, cookie, 'ai')
    const tasks = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
    expect(calls).toBe(1)
    expect(tasks.handoff(actor, scope)).toMatchObject({
      organized: false, summary: expect.stringContaining('高血压'), visitFacts: { facts: [] },
    })
    expect(tasks.turnDiagnostics(actor, scope).fallbacks.get(1)?.category).toBe(mode === 'timeout' ? 'timeout' : 'invalid-json')
  })

  it('一次调用整理可披露自述，交接事实逐条引用原文，不启动患者代理', async context => {
    const calls: string[] = []
    let payload = ''
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-summary-'),
      previsitMultiStepProvider: {
        async runStep(input) {
          calls.push(...input.tools.map(tool => tool.name))
          payload = JSON.stringify(input.messages)
          return {
            text: '', stopReason: 'stop',
            toolCalls: [{ id: 'summary', name: 'submit_previsit_summary', arguments: {
              facts: [
                { concept: 'symptom.chest-discomfort', status: 'present', quote: '胸口发紧', subject: 'self', extra: 'ignored' },
                { concept: 'history.hypertension', status: 'positive', quote: '有六年高血压史' },
                { concept: 'history.diabetes', status: 'present', quote: '高血压', subject: 'father' },
                { concept: 'secret.testfield', status: 'present', quote: '胸口发紧' },
              ],
            } }, { id: 'other', name: 'untrusted_tool', arguments: {} },
            { id: 'summary-2', name: 'submit_previsit_summary', arguments: {
              facts: [
                { concept: 'history.hypertension', status: 'present', quote: '有六年高血压史' },
                { concept: 'symptom.syncope', status: 'absent', quote: '没有大汗或晕厥' },
                { concept: 'history.diabetes', status: 'present', quote: '伪造病史' },
              ],
            } }],
          }
        },
      },
    })
    context.onTestFinished(() => runtime.close())
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
    const { result, scope } = await prepareGoldenVisit(runtime, cookie, 'ai')
    expect(result.previsitEntryPath).toBeUndefined()
    expect(calls).toEqual(['submit_previsit_summary'])
    expect(payload).toContain('有六年高血压史')
    expect(payload).toContain('external')
    expect(payload).not.toMatch(/recognitionJson|reportItems|stenosis|documentId/)
    expect(payload).toContain('阿托伐他汀')
    expect(payload).not.toMatch(/caseTruth|hiddenDiagnosis|answerPoints|混合斑块|重度狭窄|左前降支近段|patientId|sessionId|recordId/i)
    const tasks = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
    const handoff = tasks.handoff(actor, scope)!
    expect(handoff).toMatchObject({ organized: true, chiefComplaint: expect.stringContaining('胸口发紧'),
      summary: expect.stringContaining('胸骨中上段'), simulation: [{ source: 'preset', status: 'success' }] })
    expect(handoff.messages).toHaveLength(1)
    expect(handoff.visitFacts.facts.map(f => f.concept)).toEqual(['symptom.chest-discomfort', 'history.hypertension', 'symptom.syncope'])
    for (const fact of handoff.visitFacts.facts) expect(handoff.messages[0]!.text).toContain(fact.sources[0]!.quote)
    expect(tasks.simulationTurns(actor, scope)[0]).toMatchObject({ closure: 'clear', gap: null })
    const stats = tasks.turnDiagnostics(actor, scope).processing.get(1)
    expect(stats).toMatchObject({ candidates: 7, accepted: 3 })
    expect(stats?.rejected).toContain('quote')
    expect(stats?.schemaFailures?.flatMap(row => row.issues.map(issue => issue.path))).toEqual(expect.arrayContaining([
      ['facts', 1, 'status'], ['facts', 2, 'subject'], ['facts', 3, 'concept'],
    ]))
    expect(JSON.stringify(stats)).not.toMatch(/secret.testfield|伪造病史|untrusted_tool/)
  }, 30_000)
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
      previsitSimulationMode: 'dialogue',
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
    await runtime.caseSimulation.waitForPrevisit?.(aiData.data.cases[0]!.case!.caseId)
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

  it('自动问诊在预览中断后保留已受理原话，不提交候选事实或重复发问', async context => {
    let calls = 0
    const runtime = await createTestClinMeshRuntime({
      previsitSimulationMode: 'dialogue',
      ...baseOptions(context, 'previsit-interrupt-'),
      previsitMultiStepProvider: {
        async runStep(input) {
          calls++
          if (input.tools.length) return {
            text: '', stopReason: 'toolUse',
            toolCalls: [{ id: 'q', name: 'ask_free_text', arguments: { topic: 'history' } }],
          }
          input.onTextDelta?.('已经记录。')
          return { text: '', stopReason: 'error', toolCalls: [] }
        },
      },
    })
    context.onTestFinished(() => runtime.close())
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
    const { scope } = await prepareGoldenVisit(runtime, cookie, 'ai')
    const handoff = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT).handoff(actor, scope)
    expect(calls).toBe(2)
    expect(handoff).toMatchObject({
      organized: false, messages: [], visitFacts: { facts: [] },
      unorganizedMessages: [{ turn: 1, text: expect.stringContaining('三个星期') }],
      simulation: [{ turn: 1, source: 'preset', status: 'degraded' }],
    })
  })

  it('正式 H5 与 AI 患者共用完整提问、选项、任务提交和交接', async context => {
    const prompts: string[] = []
    const patientInputs: unknown[] = []
    const question = '关于既往病史，' + '请根据自己的情况作答。'.repeat(22) + '以前有血压偏高吗？'
    const answer = '我以前确诊过高血压。'
    const runtime = await createTestClinMeshRuntime({
      previsitSimulationMode: 'dialogue',
      ...baseOptions(context, 'previsit-shared-'),
      previsitMultiStepProvider: {
        async runStep(input) {
          const finish = input.messages[0]?.role === 'user' && JSON.parse(input.messages[0].content).text === answer
          if (!input.tools.length) return { text: finish ? '已记录。' : question, toolCalls: [], stopReason: 'stop' }
          prompts.push(input.instructions)
          const tool = finish ? { name: 'finish_intake', arguments: { summary: '已记录患者自述。' } }
            : { name: 'ask_single_choice', arguments: {
                title: '既往病史', topic: 'history.chronic', options: [{ label: '有' }, { label: '没有' }],
              } }
          const toolCalls = [{ id: randomUUID(), ...tool }]
          if (finish) return { text: '', stopReason: 'toolUse', toolCalls: [{
            id: randomUUID(), name: 'stage_visit_fact',
            arguments: { subject: 'self', concept: 'history.hypertension', status: 'present', time: null, quote: answer },
          }, ...toolCalls] }
          return { text: '', toolCalls, stopReason: 'toolUse' }
        },
      },
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          patientInputs.push(input.userPayload)
          const review = Object.hasOwn(input.userPayload as object, 'reply')
          return { model: input.model, content: JSON.stringify(review ? { verdict: 'supported' } : { reply: answer, done: false }) }
        },
      },
    })
    context.onTestFinished(() => runtime.close())
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
    const tasks = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
    const ai = await prepareGoldenVisit(runtime, cookie, 'ai')
    const handoff = tasks.handoff(actor, ai.scope)!
    expect(patientInputs[0]).toMatchObject({ question, widget: { kind: 'single_choice', title: '既往病史' } })
    expect(patientInputs).toHaveLength(2)
    expect(handoff.messages.map(m => m.text)).toEqual([expect.any(String), answer])
    const human = await prepareGoldenVisit(runtime, cookie, 'human')
    const exchange = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ entryToken: human.result.previsitEntryPath!.split('#')[1] }),
    })
    const headers = { ...jsonHeaders, cookie: cookiePair(exchange.headers.get('set-cookie')!), 'x-patient-page': exchange.headers.get('x-patient-page')! }
    const path = '/api/patient-channel/previsit/task'
    let view = previsitTaskViewSchema.parse(await (await runtime.app.request(path, { headers })).json())
    async function send(input: object) {
      const res = await runtime.app.request(path, { method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ ...input, revision: view.revision, expectedFactsVersion: view.visitFacts.version }) })
      view = previsitTaskViewSchema.parse(await res.json())
    }
    await send({ action: 'open' })
    await send({ action: 'message', text: handoff.messages[0]!.text })
    expect(patientInputs[0]).toMatchObject({ question: view.latestTurn!.reply, widget: view.latestTurn!.widget })
    await send({ action: 'message', text: answer })
    expect(view.latestTurn?.wrapUp).toBe(true)
    await send({ action: 'submit' })
    expect(prompts.slice(0, 2)).toEqual(prompts.slice(2))
    const manual = tasks.handoff(actor, human.scope)!
    expect(manual.messages.map(m => m.text)).toEqual(handoff.messages.map(m => m.text))
    for (const result of [handoff, manual]) {
      expect(result.visitFacts.facts).toMatchObject([{
        concept: 'history.hypertension', status: 'present', sources: [{ turn: 2, quote: answer }],
      }])
    }
    expect(manual).toMatchObject({ method: handoff.method, reviewed: handoff.reviewed, summary: handoff.summary })
  }, 30_000)

  it.for([
    { reason: '助手主动收尾', rounds: 2, closure: 'clear' },
    { reason: '助手主动收尾', rounds: 6, closure: 'clear' },
    { reason: '患者要求结束', rounds: 2, closure: 'declined' },
    { reason: '达到安全上限', rounds: 16, closure: 'low-yield' },
  ] as const)('自动预问诊按实际对话收尾：$reason，第 $rounds 轮', { timeout: 30_000 }, async ({ reason, rounds, closure }, context) => {
    let round = 0
    let answers = 0
    let finish = false
    const terminals: string[][] = []
    const runtime = await createTestClinMeshRuntime({
      previsitSimulationMode: 'dialogue',
      ...baseOptions(context, 'previsit-autoclose-'),
      previsitMultiStepProvider: {
        async runStep(input) {
          if (!input.tools.length) {
            return { text: finish ? '请再补充过敏史。' : '请问还有什么补充？', toolCalls: [], stopReason: 'stop' }
          }
          round++
          terminals.push(input.tools.filter(tool => tool.terminal).map(tool => tool.name))
          finish = (reason === '助手主动收尾' && round === rounds) || !input.tools.some(tool => tool.name === 'ask_free_text')
          const call = finish
            ? { name: 'finish_intake', arguments: { summary: '已整理最后一轮补充。' } }
            : { name: 'ask_free_text', arguments: { topic: 'history' } }
          return { text: '', toolCalls: [{ id: randomUUID(), ...call }], stopReason: 'toolUse' }
        },
      },
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          const review = Object.hasOwn(input.userPayload as object, 'reply')
          const output = review ? { verdict: 'supported' }
            : { reply: '第' + (++answers) + '次补充，具体情况记不清了。', done: reason === '患者要求结束' }
          return { model: input.model, content: JSON.stringify(output) }
        },
      },
    })
    context.onTestFinished(() => runtime.close())
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
    const response = await runtime.app.request('/api/sim/v1/synthetic-cases/golden-pack/prepare', {
      method: 'POST', headers: commandHeaders(cookie),
      body: JSON.stringify({ input: { expectedEpoch: actor.epoch, journey: 'coronary-outpatient', selection: {
        draftId: 'chest-a', version: '2026-12-15.r1', runId: randomUUID(),
        previsitMode: 'ai', participation: 'ai', handoff: 'automatic',
      } } }),
    })
    const { data } = authoredCasePackPrepareResponseSchema.parse(await response.json())
    await runtime.moduleHost.ports.resolve(CASE_SIMULATION_PORT).waitForPrevisit?.(data.cases[0]!.case!.caseId)
    const queue = doctorQueueSchema.parse(await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting', { headers: { cookie } })).json())
    const visit = queue.items.find(item => item.caseId === data.handoff?.outpatientCaseId)!
    expect(visit.previsitProgress).toEqual({ handedOff: true, rounds })
    expect(answers).toBe(rounds - 1)
    const scope = { visitId: data.handoff!.registrationId!, patientId: visit.patient.id }
    const tasks = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
    expect(tasks.handoff(actor, scope)).toMatchObject({ organized: true, summary: '已整理最后一轮补充。' })
    const last = tasks.simulationTurns(actor, scope).at(-1)!
    expect(last).toMatchObject({ closure, gap: null, widget: null, card: null, guides: [] })
    expect(last.reply).not.toMatch(/[?？]|请再补充/)
    if (reason === '助手主动收尾') expect(terminals.at(-1)).toContain('ask_free_text')
    else expect(terminals.at(-1)).toEqual(['finish_intake'])
  })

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
          toolCalls: [{ id: `sel-${stepCalls}`, name: 'ask_free_text', arguments: { topic: 'symptom.duration' } }],
          stopReason: 'toolUse',
        }
      },
    }

    const runtime = await createTestClinMeshRuntime({
      previsitSimulationMode: 'dialogue',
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
