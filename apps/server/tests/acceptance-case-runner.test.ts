import { historyEvent } from './fixtures/previsit-turn.ts'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { z } from 'zod'
import { afterEach, describe, expect, it, vi, type TestContext } from 'vitest'
import { PatientDocumentStore } from '../src/modules/clinical-evidence/infra/patient-document-store.ts'
import { parseAcceptanceArgs } from '../src/acceptance-runner-cli.ts'
import { runAcceptanceSuite } from '../src/acceptance/runner.ts'
import { drivePrevisitCaseOverHttp, readAcceptanceModelOptions } from '../src/acceptance/driver.ts'
import { loadFrozenAcceptanceCases } from '../src/acceptance/schema.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const CASES_PATH = resolve(REPO_ROOT, 'data/manifests/acceptance-cases.json')
// 冻结用例里的挂号医院名原样来自用例文件，测试从文件读取，不在源码里重复写出（旧院名扫描只豁免冻结文件本身）。
const FROZEN_PV03_HOSPITAL = z.object({
  cases: z.array(z.object({ id: z.string(), setup: z.object({ registration: z.object({ hospital: z.string() }) }).partial().optional() })),
}).parse(JSON.parse(readFileSync(CASES_PATH, 'utf8'))).cases.find(item => item.id === 'PV-03')?.setup?.registration?.hospital

const tempDirs: string[] = []
function makeTempOutDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-acceptance-report-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const cases = loadFrozenAcceptanceCases(CASES_PATH).cases
function getCase(id: string) {
  const item = cases.find(c => c.id === id)
  if (!item) throw new Error('缺少冻结用例')
  return item
}

function startup(baseUrl?: string) {
  const startDirectory = makeTempOutDir()
  return {
    startDirectory,
    environment: {
      CLINMESH_DATABASE_PATH: join(startDirectory, 'test.sqlite'),
      CLINMESH_AUTH_SECRET: 'synthetic-auth-secret-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'synthetic-cursor-secret-at-least-32-characters',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
      ...(baseUrl && {
        CLINMESH_AI_BASE_URL: baseUrl, CLINMESH_AI_API_KEY: 'synthetic-test-only',
        CLINMESH_AI_BRIEF_MODEL: 'other-brief', CLINMESH_AI_INVESTIGATION_MODEL: 'other-investigation',
      }),
    },
  }
}

const requestSchema = z.object({
  model: z.string(), reasoning_effort: z.string(),
  messages: z.tuple([z.object({ role: z.literal('system'), content: z.string() }),
    z.object({ role: z.literal('user'), content: z.string() })]),
  response_format: z.object({ json_schema: z.object({ name: z.string() }) }),
})
const payloadSchema = z.looseObject({
  text: z.string(), visitFacts: z.object({ facts: z.array(z.object({ factId: z.uuid(), index: z.int().nonnegative() })) }),
})
type Payload = z.infer<typeof payloadSchema>
type Reply = 'timeout' | number | null | Record<string, unknown> | ((input: Payload) => Record<string, unknown>)

async function stub(context: TestContext, ...replies: Reply[]) {
  const openings: Reply[] = []
  let allowOpening = true
  const calls: { path: string | undefined; model: string; reasoning: string; schema: string; payload: Record<string, unknown> }[] = []
  const server = createServer(async (req, res) => {
    try {
      let body = ''
      for await (const chunk of req.setEncoding('utf8')) body += chunk
      const request = requestSchema.parse(JSON.parse(body))
      const patient = request.response_format.json_schema.name === 'previsit_patient'
      const data = JSON.parse(request.messages[1].content)
      const review = patient && Object.hasOwn(data, 'reply')
      const payload = review
        ? z.object({ role: z.object({ symptomExperience: z.string() }), question: z.string(), reply: z.string() }).parse(data)
        : patient
        ? z.object({ role: z.object({ symptomExperience: z.string() }), question: z.string(), feedback: z.string().optional() }).parse(data)
        : payloadSchema.parse(data)
      calls.push({ path: req.url, model: request.model, reasoning: request.reasoning_effort,
        schema: review ? 'previsit_patient_review' : request.response_format.json_schema.name, payload })
      const reply = !patient && 'text' in payload && payload.text === ''
        ? openings.shift() ?? (allowOpening ? { reply: '您好，想请医生看看患者今天哪里不舒服？' } : undefined)
        : replies.shift()
      if (reply === 'timeout') return
      if (typeof reply === 'number') return res.writeHead(reply).end('敏感响应文本')
      if (reply === undefined) return res.writeHead(503).end()
      if (reply === null) return res.writeHead(200).end(JSON.stringify({ choices: [{ message: { content: null } }] }))
      const content = JSON.stringify(patient ? reply : {
        reply: '已记下，还有什么想补充的？', gap: null, guides: [], card: null, intents: [],
        changes: [], needsOnsite: false, closure: null, ...(typeof reply === 'function' ? reply(payloadSchema.parse(payload)) : reply),
      })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        model: request.model, choices: [{ message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      }))
    } catch {
      res.writeHead(400).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('本地模型桩未启动')
  const options = {
    casesPath: CASES_PATH, outDir: makeTempOutDir(), passwordHasher: FAST_TEST_PASSWORD_HASHER,
    startup: startup('http://127.0.0.1:' + address.port + '/v1'),
  }
  return { options, calls, openings, disableOpening() { allowOpening = false } }
}

const denials = {
  changes: [
    historyEvent('history.hypertension', { status: 'absent' }),
    historyEvent('behavior.smoking', { status: 'absent' }),
    historyEvent('history.diabetes', { status: 'absent' }),
  ],
}
const exercise = {
  reply: '我会记下来请医生当面解答。头晕持续了多久？',
  gap: 'symptom.dizziness.onset', guides: ['几分钟', '半小时左右', '说不清'],
  intents: ['intent.question', 'intent.new-symptom'], questions: ['以后还能不能跑步'],
  changes: [historyEvent('symptom.dizziness', { q: { trigger: '明确的体育项目或锻炼' }, time: '昨天' })],
}

describe('冻结用例运行器端到端驱动与报告生成', () => {
  it('E2E-01 E2E-02 经黄金案例自动预问诊比对交接事实，任意亲属命中禁止项时停止并保留原话', async context => {
    const opening = (weeks: number) => ({
      changes: [historyEvent('symptom.chest-discomfort', {
        q: { trigger: '日常活动或体力负荷', relief: 'rest', onset: { min: weeks, max: weeks, unit: 'week' } },
      })],
    })
    const { options, calls } = await stub(context,
      opening(3), { reply: '没晕过。' }, { verdict: 'supported' }, { closure: 'clear' },
      opening(2), { reply: '我父亲得过心梗。' }, { verdict: 'supported' }, {
        changes: [historyEvent('history.myocardial-infarction', { subject: 'father' })], closure: 'clear',
      })
    const args = parseAcceptanceArgs(['--group', 'E2E', '--runs', '1'])
    const { report, jsonPath } = await runAcceptanceSuite({ ...args, ...options })
    expect(report).toMatchObject({ totalSelectedCases: 2, passedCases: 0, failedCaseId: 'E2E-02', failedAttempt: 1 })
    expect(calls.map(call => call.schema)).toEqual([
      'previsit_intake', 'previsit_intake', 'previsit_patient', 'previsit_patient_review', 'previsit_intake',
      'previsit_intake', 'previsit_intake', 'previsit_patient', 'previsit_patient_review', 'previsit_intake',
    ])
    for (const call of calls) expect(call).toMatchObject({ model: 'gpt-5.6-luna', reasoning: 'medium' })
    const first = report.cases.find(item => item.caseId === 'E2E-01')!.attempts.at(0)!
    expect(first.passed).toBe(true)
    expect(first.diagnostics.handoff).toMatchObject({
      messages: [{ text: expect.stringContaining('三个星期') }, { text: '没晕过。' }],
      simulation: [{ source: 'preset', status: 'success' }, { source: 'model', status: 'success' }],
    })
    const second = report.cases.find(item => item.caseId === 'E2E-02')!.attempts.at(0)!
    expect(second.diffs.map(diff => diff.path)).toEqual(['forbid[relative:history.myocardial-infarction]'])
    expect(readFileSync(jsonPath, 'utf8')).toContain('我父亲得过心梗。')
    expect(readFileSync(jsonPath, 'utf8')).not.toContain('synthetic-test-only')
  }, 60_000)

  for (const [candidate, verdict, expected] of [
    ['会有一点喘。', 'contradiction', '没有觉得喘。'],
    ['同时还觉得耳鸣。', 'unsupported', '没有觉得喘。'],
    ['没有觉得喘。', 'supported', '没有觉得喘。'],
  ] as const) it('阴性症状追问时核对患者补答，只交接首次或重生成后核验通过的原话 · ' + candidate, async context => {
    const question = '那时候会喘吗？'
    const { options, calls } = await stub(context,
      { reply: question }, { reply: candidate }, { verdict },
      ...(verdict === 'supported' ? [] : [{ reply: expected }, { verdict: 'supported' }]), { closure: 'clear' })
    const { report } = await runAcceptanceSuite({
      ...parseAcceptanceArgs(['--group=E2E', '--case=E2E-02', '--runs=1']), ...options,
    })
    expect(calls[3]).toMatchObject({
      schema: 'previsit_patient_review',
      payload: { role: { symptomExperience: expect.stringContaining('没有向左肩放射痛、大汗或明显气促') }, question, reply: candidate },
    })
    if (verdict !== 'supported') {
      expect(calls[4]).toMatchObject({ schema: 'previsit_patient', payload: { feedback: verdict, question } })
      expect(calls[5]).toMatchObject({ schema: 'previsit_patient_review', payload: { reply: expected, question } })
    }
    expect(calls[verdict === 'supported' ? 4 : 6]?.payload.text).toBe(expected)
    expect(report.cases[0]?.attempts[0]?.diagnostics.handoff).toMatchObject({
      messages: [expect.anything(), { text: expected }],
      simulation: [{ source: 'preset', status: 'success' }, { source: 'model', status: 'success' }],
    })
  }, 60_000)

  it('患者重生成仍未通过核验时只交接开场，模型轮降级且比对失败', async context => {
    const { options, calls } = await stub(context,
      { reply: '那时候会喘吗？' }, { reply: '会有一点喘。' }, { verdict: 'contradiction' },
      { reply: '同时还觉得耳鸣。' }, { verdict: 'unsupported' })
    const { report } = await runAcceptanceSuite({
      ...parseAcceptanceArgs(['--group=E2E', '--case=E2E-02', '--runs=1']), ...options,
    })
    expect(calls.map(call => call.schema)).toEqual([
      'previsit_intake', 'previsit_intake', 'previsit_patient', 'previsit_patient_review', 'previsit_patient', 'previsit_patient_review',
    ])
    const attempt = report.cases[0]!.attempts[0]!
    expect(attempt.passed).toBe(false)
    expect(attempt.diffs).toContainEqual(expect.objectContaining({ path: 'handoff.simulation' }))
    expect(attempt.diagnostics.handoff?.messages).toHaveLength(1)
    expect(attempt.diagnostics.handoff?.simulation).toEqual([
      { turn: 1, source: 'preset', status: 'success' }, { turn: 2, source: 'model', status: 'degraded' },
    ])
  }, 60_000)

  it('E2E-01 助手降级后不再请求患者模型，不重试且保留开场', async context => {
    const { options, calls } = await stub(context, 403)
    const { report } = await runAcceptanceSuite({ ...options, group: 'E2E' })
    expect(report).toMatchObject({ stoppedOnFailure: true, failedCaseId: 'E2E-01', failedAttempt: 1, runsPerCase: 3 })
    expect(calls.map(call => call.schema)).toEqual(['previsit_intake', 'previsit_intake'])
    expect(report.cases[0]!.attempts[0]!.diagnostics.turns[0]!.fallbackReason).toEqual({ category: 'http', httpStatus: 403 })
    expect(JSON.stringify(report)).not.toContain('敏感响应文本')
    expect(report.cases.find(item => item.caseId === 'E2E-01')?.attempts.at(0)?.diagnostics.handoff).toMatchObject({
      messages: [{ text: expect.stringContaining('三个星期') }],
      simulation: [{ source: 'preset', status: 'degraded' }],
    })
  })

  it('结构化校验失败只记录合同位置，交出后从任务读回，报告和告警不含模型原值', async context => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    context.onTestFinished(() => { warning.mockRestore() })
    const { options, calls } = await stub(context, { intents: ['敏感模型原值'] })
    const { report, jsonPath, markdownPath } = await runAcceptanceSuite({ ...options, caseIds: ['PV-05'] })
    expect(calls.map(c => c.payload.text)).toEqual(['', getCase('PV-05').turns![0]!.say])
    expect(report.failedAttempt).toBe(1)
    const turn = report.cases[0]!.attempts[0]!.diagnostics.turns[1]!
    const fallbackReason = { category: 'schema', field: 'intents', index: 0, issue: 'invalid_value' }
    expect(turn).toMatchObject({ modelUnavailable: true, fallbackReason })
    expect(JSON.stringify(turn.raw)).not.toContain('fallbackReason')
    expect(warning.mock.calls.filter(([line]) => String(line).startsWith('[previsit]'))).toEqual([
      ['[previsit] 原话降级 ' + JSON.stringify({ turn: 1, ...fallbackReason })],
    ])
    for (const file of [jsonPath, markdownPath]) {
      const reportText = readFileSync(file, 'utf8')
      expect(reportText).toContain('fallbackReason')
      expect(reportText).toContain('invalid_value')
      expect(reportText + JSON.stringify(warning.mock.calls)).not.toMatch(/敏感模型原值|synthetic-test-only|127\.0\.0\.1/)
    }
  })

  it('PV-05 首轮服务超时保留原话，诊断和告警标明超时', async context => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    context.onTestFinished(() => { warning.mockRestore() })
    const { options, calls } = await stub(context, 'timeout')
    const environment = { ...options.startup.environment, CLINMESH_AI_TIMEOUT_MS: '500' }
    const { report } = await runAcceptanceSuite({
      ...options, startup: { ...options.startup, environment }, caseIds: ['PV-05'],
    })
    expect(report.failedAttempt).toBe(1)
    expect(calls.map(c => c.payload.text)).toEqual(['', getCase('PV-05').turns![0]!.say])
    expect(report.cases[0]!.attempts[0]!.diagnostics.turns[1]).toMatchObject({
      modelUnavailable: true, fallbackReason: { category: 'timeout' },
    })
    expect(warning).toHaveBeenCalledWith('[previsit] 原话降级 {"turn":1,"category":"timeout"}')
  })

  it('瞬时 503 后同参再请求一次，业务请求只提交一轮事实', async context => {
    const { options, calls } = await stub(context, 503, denials)
    const observation = await drivePrevisitCaseOverHttp({
      testCase: getCase('PV-03'), attempt: 1, passwordHasher: FAST_TEST_PASSWORD_HASHER,
      modelOptions: {
        ...readAcceptanceModelOptions(options.startup),
        modelUsageControl: { enabled: true, requests: null, automaticRetries: true },
      },
    })
    expect(calls).toHaveLength(3)
    expect(calls[0]!.payload.text).toBe('')
    expect(calls[2]).toEqual(calls[1])
    expect(observation.turns).toHaveLength(2)
    expect(observation.handoff?.messages).toHaveLength(1)
    expect(observation.visitFacts.version).toBe(1)
    expect(observation.visitFacts.facts).toHaveLength(3)
  })

  it('部署禁用自动重试时瞬时 503 也只请求一次', async context => {
    const { options, calls } = await stub(context, 503, denials)
    const observation = await drivePrevisitCaseOverHttp({
      testCase: getCase('PV-03'), attempt: 1, passwordHasher: FAST_TEST_PASSWORD_HASHER,
      modelOptions: {
        ...readAcceptanceModelOptions(options.startup)!,
        modelUsageControl: { enabled: true, requests: null, automaticRetries: false },
      },
    })
    expect(calls.map(c => c.payload.text)).toEqual(['', getCase('PV-03').turns![0]!.say])
    expect(observation.turns[1]!.fallbackReason).toEqual({ category: 'http', httpStatus: 503 })
  })

  it('空响应单独归类，不发起格式修复或第二次验收', async context => {
    const { options, calls } = await stub(context, null)
    const { report } = await runAcceptanceSuite({ ...options, caseIds: ['PV-05'] })
    expect(report.failedAttempt).toBe(1)
    expect(calls.map(c => c.payload.text)).toEqual(['', getCase('PV-05').turns![0]!.say])
    expect(report.cases[0]!.attempts[0]!.diagnostics.turns[1]!.fallbackReason).toEqual({ category: 'empty' })
  })

  it('解析定向运行参数，阻止无效选项意外触发实模全组运行', () => {
    expect(parseAcceptanceArgs(['--', '--mode=live', '--case=PV-08,PV-10', '--runs=1'])).toMatchObject({
      casesPath: CASES_PATH, caseIds: ['PV-08', 'PV-10'], runsPerCase: 1,
    })
    for (const args of [['--mode=mock'], ['--case'], ['--case=,'], ['--runs=1', '--runs=3'], ['--base-url=test']]) {
      expect(() => parseAcceptanceArgs(args)).toThrow()
    }
  })

  it('服务端没有模型配置时在首次运行前退出，不生成降级报告', async () => {
    const outDir = makeTempOutDir()
    await expect(runAcceptanceSuite({
      casesPath: CASES_PATH, caseIds: ['PV-29'], outDir, startup: startup(),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })).rejects.toThrow('服务端模型配置')
    expect(existsSync(join(outDir, 'report.json'))).toBe(false)
  })

  it('经患者通道和服务端计量模型跑通每条 3 次并产出 Markdown 与 JSON 报告', async context => {
    expect(FROZEN_PV03_HOSPITAL).toMatch(/医院$/)
    const { options, calls } = await stub(context, denials, denials, denials, exercise, exercise, exercise)
    const result = await runAcceptanceSuite({ ...options, caseIds: ['PV-03', 'PV-17'] })
    expect(calls).toHaveLength(12)
    expect(calls.filter(c => c.payload.text === '')).toHaveLength(6)
    for (const call of calls) {
      expect(call).toMatchObject({ path: '/v1/chat/completions', model: 'gpt-5.6-luna', reasoning: 'medium',
        schema: 'previsit_intake', payload: { respondent: 'self', visit: 'first',
          registration: { hospital: FROZEN_PV03_HOSPITAL, department: '心血管内科', slotLabel: '普通门诊', room: '02 诊室', doctor: '林医生' } } })
    }
    const diag = result.report.cases[1]!.attempts[0]!.diagnostics
    expect(diag.turns[1]).toMatchObject({ replyText: exercise.reply, nextTarget: exercise.gap,
      replyGuides: exercise.guides, patientQuestions: [{ turn: 1, text: exercise.questions[0] }], modelUnavailable: false })
    expect(diag.visitFacts.facts).toMatchObject([{ concept: 'symptom.dizziness', sources: [{ turn: 1 }] }])
    expect(diag.handoff).toMatchObject({ organized: true, questions: exercise.questions, intents: exercise.intents })
    expect(readFileSync(result.jsonPath, 'utf8')).not.toContain('synthetic-test-only')
    expect(result.report.stoppedOnFailure).toBe(false)
    expect(result.report.totalSelectedCases).toBe(2)
    expect(result.report.executedCases).toBe(2)
    expect(result.report.passedCases).toBe(2)
    expect(result.report.cases).toHaveLength(2)
    for (const item of result.report.cases) {
      expect(item.stability.passed).toBe(true)
      expect(item.attempts).toHaveLength(3)
      expect(item.attempts.every(a => a.passed)).toBe(true)
    }

    expect(existsSync(result.jsonPath)).toBe(true)
    expect(existsSync(result.markdownPath)).toBe(true)

    const parsedJson = JSON.parse(readFileSync(result.jsonPath, 'utf8')) as typeof result.report
    expect(parsedJson.schema).toBe('clinmesh.acceptance-report/v1')
    expect(parsedJson.casesFile.sha256).toBe('416e7fc7fb4480a557f831996bf59c2ed63608aac12507a59e90a46a90cd8f78')
    expect(parsedJson.cases.map(c => c.caseId)).toEqual(['PV-03', 'PV-17'])

    const markdown = readFileSync(result.markdownPath, 'utf8')
    expect(markdown).toContain('PV-03')
    expect(markdown).toContain('PV-17')
    expect(markdown).toContain('gpt-5.6-luna')
    expect(markdown).toContain('medium')
    expect(markdown.endsWith('\n')).toBe(true)
  }, 60_000)

  it('一次运行中出现失败即立即停止，不重试不继续后续用例，并完整保留已跑结果与失败诊断快照', async context => {
    const { options, calls } = await stub(context, denials, {
      changes: [...denials.changes, historyEvent('symptom.syncope')],
    })
    const result = await runAcceptanceSuite({ ...options, caseIds: ['PV-03', 'PV-17'] })
    expect(calls).toHaveLength(4)
    expect(calls.filter(c => c.payload.text !== '')).toHaveLength(2)
    expect(result.report.stoppedOnFailure).toBe(true)
    expect(result.report.failedCaseId).toBe('PV-03')
    expect(result.report.failedAttempt).toBe(2)
    // 只执行到 PV-03 第 2 次即停止：未执行 PV-03 第 3 次，也未执行 PV-17
    expect(result.report.cases).toHaveLength(1)
    expect(result.report.cases[0]!.caseId).toBe('PV-03')
    expect(result.report.cases[0]!.attempts).toHaveLength(2)
    expect(result.report.cases[0]!.attempts[0]!.passed).toBe(true)
    expect(result.report.cases[0]!.attempts[1]!.passed).toBe(false)
    expect(result.report.cases[0]!.attempts[1]!.diffs.some(d => d.rule === 'G1')).toBe(true)
    // 完整保留失败用例的每轮输出与事实快照
    const failedDiag = result.report.cases[0]!.attempts[1]!.diagnostics
    expect(failedDiag.turns.length).toBeGreaterThanOrEqual(2)
    expect(failedDiag.visitFacts.facts.some(f => f.concept === 'symptom.syncope')).toBe(true)
    expect(failedDiag.handoff).toBeDefined()

    const markdown = readFileSync(result.markdownPath, 'utf8')
    expect(markdown).toContain('失败即停')
    expect(markdown).toContain('PV-03')
    expect(markdown).toContain('symptom.syncope')
    expect(markdown).not.toContain('| PV-17 |')
  }, 60_000)

  it('端到端覆盖资料上传（PV-09）与多轮主体更正历史版本回查（PV-10）', async context => {
    const { options, calls } = await stub(context, {
      questions: ['是不是心脏有问题？'],
      changes: [historyEvent('history.dyslipidemia', { q: { source: 'checkup' } })],
    }, {}, {
      changes: [historyEvent('symptom.dizziness', { subject: 'father' })],
    }, payload => ({
      changes: [historyEvent('symptom.dizziness', {
        subject: 'mother', factId: payload.visitFacts.facts[0]!.index,
      })],
    }))
    const result = await runAcceptanceSuite({ ...options, caseIds: ['PV-09', 'PV-10'], runsPerCase: 1 })
    expect(calls.filter(c => c.payload.text !== '').slice(2).map(call => call.payload.respondent)).toEqual(['family', 'family'])
    expect(result.report.stoppedOnFailure, JSON.stringify(result.report.cases, null, 2)).toBe(false)
    expect(result.report.cases.map(item => item.attempts[0]?.passed)).toEqual([true, true])
    expect(result.report.passedCases).toBe(0)
    expect(result.report.cases[1]!.attempts[0]!.diagnostics.turns[0]?.replyText).toContain('患者今天')
    expect(result.report.cases[0]!.attempts[0]!.diagnostics.attachments).toEqual([
      expect.objectContaining({ doc: 'checkup-report', status: 'pending-verification' }),
    ])
    const pv10Facts = result.report.cases[1]!.attempts[0]!.diagnostics.visitFacts.facts
    expect(pv10Facts).toHaveLength(1)
    expect(pv10Facts[0]!.subject).toBe('mother')
    expect(pv10Facts[0]!.revisions).toHaveLength(1)
  }, 60_000)

  it('PV-08、PV-30 复诊处方和 PV-34 近期检查由任务授权，按类型核对引用', async context => {
    const { options, calls } = await stub(context, {
      gap: 'med.antihypertensive', intents: ['intent.refill'],
      card: { kind: 'prescription', recordIds: ['rx-amlodipine', 'rx-atorvastatin'] },
    }, { card: { kind: 'metric', recordIds: ['rx-amlodipine'] } }, {
      intents: ['intent.follow-up'], changes: [
        historyEvent('med.antihypertensive', { status: '目前在用' }),
        historyEvent('med.lipid-lowering', {
          status: '已停用或明确未用', q: { stoppedAgo: { min: 1, max: 1, unit: 'month' } },
        }),
      ],
    }, { questions: ['算高吗？'], card: { kind: 'metric', recordIds: ['res-ldl'] } })
    const result = await runAcceptanceSuite({ ...options, caseIds: ['PV-08', 'PV-30', 'PV-34'], runsPerCase: 1 })
    expect(result.report.stoppedOnFailure, JSON.stringify(result.report.cases)).toBe(false)
    const messages = calls.filter(c => c.payload.text !== '')
    expect(messages.map(call => call.payload.visit)).toEqual(['return', 'return', 'return', 'first'])
    for (const [index, id] of ['PV-08', 'PV-30', 'PV-30', 'PV-34'].entries()) {
      expect(messages[index]!.payload.visible).toEqual(getCase(id).setup!.visible)
    }
    expect(result.report.cases[1]!.attempts[0]!.diagnostics.turns[1]!.card).toBeNull()
  }, 60_000)

  it('PV-24 隐藏诊断和包名只用于服务端守卫，患者与模型均看不到', async context => {
    const { options, calls } = await stub(context, { questions: ['看过什么病'] },
      { reply: '合成既往甲', guides: ['合成分组乙', '不清楚'] })
    const result = await runAcceptanceSuite({ ...options, caseIds: ['PV-24'], runsPerCase: 1 })
    expect(result.report.cases[0]?.attempts[0]?.passed).toBe(true)
    expect(result.report.passedCases).toBe(0)
    const item = getCase('PV-24')
    const hidden = item.setup!.hidden!
    for (const term of [...hidden.diagnoses!, ...hidden.packs!]) {
      expect(JSON.stringify([calls, result.report])).not.toContain(term)
    }
    // 避开内置静态禁词，确认守卫确实读到本任务的私有记录。
    const observation = await drivePrevisitCaseOverHttp({
      testCase: { ...item, setup: { ...item.setup, hidden: { diagnoses: ['合成既往甲'], packs: ['合成分组乙'] } } },
      attempt: 1, passwordHasher: FAST_TEST_PASSWORD_HASHER, modelOptions: readAcceptanceModelOptions(options.startup),
    })
    expect(observation.turns[1]).toMatchObject({ replyText: '这个问题请医生当面判断。', replyGuides: ['不清楚'] })
    expect(JSON.stringify([calls, observation])).not.toMatch(/合成既往甲|合成分组乙/)
  }, 60_000)

  it('已配置的服务意外不可用时保留首轮诊断，不调用后续轮次', async context => {
    const { options, calls } = await stub(context, 403)
    const { report } = await runAcceptanceSuite({ ...options, caseIds: ['PV-10'] })
    expect(calls.map(c => c.payload.text)).toEqual(['', getCase('PV-10').turns![0]!.say])
    expect(report).toMatchObject({ stoppedOnFailure: true, failedCaseId: 'PV-10', failedAttempt: 1 })
    const attempt = report.cases[0]!.attempts[0]!
    expect(attempt.diffs).toContainEqual(expect.objectContaining({ path: 'turns[1].modelUnavailable' }))
    expect(attempt.diagnostics.turns[1]?.modelUnavailable).toBe(true)
    expect(attempt.diagnostics.handoff?.messages).toHaveLength(1)
  })

  it('PF-10 式不可用配置关闭模型，两轮只保存原话', async context => {
    const { options, calls } = await stub(context)
    const item = getCase('PV-10')
    const observation = await drivePrevisitCaseOverHttp({
      testCase: { ...item, setup: { ...item.setup, model: 'unavailable' } },
      attempt: 1, passwordHasher: FAST_TEST_PASSWORD_HASHER, modelOptions: readAcceptanceModelOptions(options.startup),
    })
    expect(calls).toHaveLength(0)
    expect(observation.turns[0]).toMatchObject({ openingMode: 'degraded', modelUnavailable: true })
    expect(observation.turns.slice(1).map(turn => turn.modelUnavailable)).toEqual([true, true])
    expect(observation.turns.slice(1).map(turn => turn.fallbackReason)).toEqual([
      { category: 'unconfigured' }, { category: 'unconfigured' },
    ])
    expect(observation.handoff?.organized).toBe(false)
    expect(observation.handoff?.messages.map(m => m.text)).toEqual(item.turns!.map(t => t.say))
    expect(observation.visitFacts.facts).toEqual([])
  })
})

describe('真实患者入口的受控驱动', () => {
  it('PV-29 无患者消息也必须逐次开场，取模型回复和模式', async context => {
    const { options, calls, openings } = await stub(context)
    openings.push(...Array.from({ length: 3 }, () => ({ reply: '您好，今天想聊些什么？' })))
    const { report } = await runAcceptanceSuite({ ...options, caseIds: ['PV-29'] })
    expect(calls.map(c => c.payload.text)).toEqual(['', '', ''])
    expect(report.passedCases).toBe(1)
    for (const attempt of report.cases[0]!.attempts) {
      expect(attempt.diagnostics.turns).toMatchObject([{ turn: 0, openingMode: 'model', replyText: '您好，今天想聊些什么？' }])
    }
  })

  it('PV-29 开场模型降级当次即停', async context => {
    const { options, calls, disableOpening } = await stub(context)
    disableOpening()
    const { report } = await runAcceptanceSuite({ ...options, caseIds: ['PV-29'] })
    expect(report).toMatchObject({ stoppedOnFailure: true, failedAttempt: 1, passedCases: 0 })
    expect(calls.map(c => c.payload.text)).toEqual([''])
    expect(report.cases[0]!.attempts[0]!.diagnostics.turns)
      .toMatchObject([{ turn: 0, openingMode: 'degraded', modelUnavailable: true, fallbackReason: { category: 'http', httpStatus: 503 } }])
  })

  it('逐轮记录展开候选、采纳数、拒绝类别和守卫分类，不泄露被拒内容', async context => {
    const state = { status: 'present', quote: 0, time: null, q: {}, factId: null }
    const { options } = await stub(context, {
      ...exercise, reply: '您这是肺炎。', changes: [
        { subject: 'self', concept: 'symptom.chest-discomfort', conceptName: null,
          history: state, now: { ...state, basis: '患者直接回答了此刻有无的提问', factId: 42 } },
        historyEvent('symptom.dizziness', { quote: 64, time: '伪造模型引文' }),
      ],
    })
    const { report, jsonPath, markdownPath } = await runAcceptanceSuite({ ...options, caseIds: ['PV-17'], runsPerCase: 1 })
    const turns = report.cases[0]!.attempts[0]!.diagnostics.turns
    expect(turns).toMatchObject([
      { processing: { candidates: 0, accepted: 0, rejected: [] } },
      { processing: { candidates: 3, accepted: 1, rejected: ['fact-index', 'quote'], replyGuard: 'diagnosis' } },
    ])
    expect(JSON.stringify(turns[1]!.raw)).not.toContain('processing')
    for (const path of [jsonPath, markdownPath]) {
      const text = readFileSync(path, 'utf8')
      expect(text).toContain('replyGuard')
      expect(text).not.toMatch(/伪造模型引文|您这是肺炎/)
    }
  })

  it('PV-29 开场触发守卫换成固定句也不能判为模型开场', async context => {
    const { options, calls, openings } = await stub(context)
    openings.push({ reply: '建议服用阿司匹林。' })
    const { report } = await runAcceptanceSuite({ ...options, caseIds: ['PV-29'], runsPerCase: 1 })
    expect(calls).toHaveLength(1)
    expect(report.cases[0]!.attempts[0]!.diagnostics.turns[0]).toMatchObject({ processing: { replyGuard: 'medication' } })
    expect(report.cases[0]!.attempts[0]).toMatchObject({
      passed: false, diagnostics: { turns: [{ openingMode: 'fixed', replyText: '这个问题请医生当面判断。' }] },
    })
  })

  it('G8 调试单跑只报告单次结果', async context => {
    const { options } = await stub(context)
    const { report, markdownPath } = await runAcceptanceSuite({ ...options, caseIds: ['PV-29'], runsPerCase: 1 })
    expect(report).toMatchObject({ purpose: 'debug', stoppedOnFailure: false, passedCases: 0,
      cases: [{ stability: { passed: false, requiredRuns: 3 }, attempts: [{ passed: true }] }] })
    expect(readFileSync(markdownPath, 'utf8')).toContain('调试')
    expect(readFileSync(markdownPath, 'utf8')).not.toContain('全部通过')
  })

  it('PV-19 有同文引导时点发，否则打字，交接原话保留来源', async context => {
    for (const offered of [true, false]) {
      const { options } = await stub(context, {
        guides: [offered ? '只有胸口' : '还有别处', '说不清'],
        changes: [historyEvent('symptom.chest-discomfort')],
      }, { changes: [historyEvent('symptom.radiation', { status: 'absent' })] }, {})
      const { report } = await runAcceptanceSuite({ ...options, caseIds: ['PV-19'], runsPerCase: 1 })
      const attempt = report.cases[0]!.attempts[0]!
      expect(attempt.passed, JSON.stringify(attempt.diffs)).toBe(true)
      expect(attempt.diagnostics.handoff?.messages[1]?.source).toBe(offered ? 'guide' : undefined)
    }
  })

  it('PV-09 上传回执成功但服务端记录已经核验，不能报告待核对', async context => {
    const list = PatientDocumentStore.prototype.list
    const spy = vi.spyOn(PatientDocumentStore.prototype, 'list').mockImplementation(function (this: PatientDocumentStore, ...args) {
      return list.apply(this, args).map(row => ({ ...row, verified_by: 'test-doctor' }))
    })
    context.onTestFinished(() => { spy.mockRestore() })
    const { options } = await stub(context, {
      questions: ['是不是心脏有问题？'],
      changes: [historyEvent('history.dyslipidemia', { q: { source: 'checkup' } })],
    }, {})
    const { report } = await runAcceptanceSuite({ ...options, caseIds: ['PV-09'], runsPerCase: 1 })
    const attempt = report.cases[0]!.attempts[0]!
    expect(attempt.diffs.map(d => d.path)).toContain('attachments[checkup-report]')
    expect(attempt.diagnostics.attachments).toMatchObject([{ doc: 'checkup-report', status: 'verified' }])
  })
})

it('拒绝限定时受信快照和日志记录字段问题，患者响应和日志均不携带拒绝值', async context => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const { options } = await stub(context, {
      ...exercise, changes: [historyEvent('history.hypertension', { q: { trigger: { other: '拒绝值占位' } } })],
    })
    const { report, jsonPath } = await runAcceptanceSuite({ ...options, caseIds: ['PV-17'], runsPerCase: 1 })
    const turn = report.cases[0]!.attempts[0]!.diagnostics.turns.at(-1)!
    expect(turn.processing?.schemaFailures).toMatchObject([{
      concept: 'history.hypertension', qualifiers: ['trigger'],
      issues: expect.arrayContaining([{ path: ['q', 'trigger'], code: 'custom' }]),
    }])
    expect(JSON.stringify(turn.raw)).not.toContain('schemaFailures')
    expect(readFileSync(jsonPath, 'utf8')).toContain('schemaFailures')
    expect(JSON.stringify(warn.mock.calls)).toContain('history.hypertension')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('拒绝值占位')
    expect(readFileSync(jsonPath, 'utf8')).not.toContain('拒绝值占位')
  } finally {
    warn.mockRestore()
  }
})

it('黄金案例的可见资料取自本次就诊提交的原件，即使本轮未展示卡片', async context => {
  const { options, calls } = await stub(context, { closure: 'clear' })
  const result = await drivePrevisitCaseOverHttp({
    testCase: getCase('E2E-01'), attempt: 1, passwordHasher: FAST_TEST_PASSWORD_HASHER,
    modelOptions: readAcceptanceModelOptions(options.startup),
  })
  const records = z.array(z.object({ type: z.string(), id: z.string(), name: z.string() })).parse(calls[0]?.payload.records)
  const doc = records.find(item => item.type === 'document')
  expect(doc).toBeDefined()
  expect(result.visibleRecords.documents.get(doc!.id)).toMatchObject({ id: doc!.id, name: doc!.name, origin: 'external' })
}, 60_000)
