import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { z } from 'zod'
import { expect, it, type TestContext } from 'vitest'
import { resolvesOutpatientInvestigation } from '../src/acceptance/doctor-driver.ts'
import { parseAcceptanceArgs } from '../src/acceptance-runner-cli.ts'
import { runAcceptanceSuite } from '../src/acceptance/runner.ts'
import { historyEvent } from './fixtures/previsit-turn.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

it('DR-04 出处路径和标题均匹配时仍拒绝仅供住院使用的检查条目', () => {
  const candidate = { id: 'orderSets/checks/ecg', label: '心电图' }
  const item = { key: 'ecg', kind: 'examination' as const, titleZh: candidate.label }
  const set = { id: 'checks', titleZh: '检查组' }
  expect(resolvesOutpatientInvestigation([{ ...set, scopes: ['outpatient'], items: [
    { ...item, scopes: ['inpatient'] },
  ] }], candidate)).toBe(false)
  expect(resolvesOutpatientInvestigation([{ ...set, scopes: ['outpatient'], items: [
    { ...item, scopes: ['outpatient'] },
  ] }], candidate)).toBe(true)
})

async function stub(context: TestContext, id?: string) {
  const startDirectory = mkdtempSync(join(tmpdir(), 'clinmesh-dr-'))
  context.onTestFinished(() => rmSync(startDirectory, { recursive: true, force: true }))
  const calls: Array<{ schema: string; model: string; reasoning: string }> = []
  const complaints: string[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req.setEncoding('utf8')) body += chunk
    const parsed = z.object({
      model: z.string(), reasoning_effort: z.string(), messages: z.array(z.object({ content: z.string() })),
      response_format: z.object({ json_schema: z.object({ name: z.string() }) }),
    }).safeParse(JSON.parse(body))
    if (!parsed.success) return res.writeHead(400).end()
    const data = parsed.data
    const schema = data.response_format.json_schema.name
    calls.push({ schema, model: data.model, reasoning: data.reasoning_effort })
    const payload = z.object({
      visitFacts: z.object({ facts: z.array(z.object({ sources: z.array(z.object({ quote: z.string().optional() })) })) }).optional(),
      chiefComplaint: z.string().optional(), candidates: z.array(z.object({ id: z.string() })).optional(), text: z.string().optional() })
      .parse(JSON.parse(data.messages.at(-1)!.content))
    if (schema === 'doctor_recommendations' && payload.chiefComplaint) complaints.push(payload.chiefComplaint)
    if (!id && calls.length > 1) return res.writeHead(503).end()
    const consultationChange = { concept: 'symptom.chest-discomfort', subject: 'self', status: 'present', time: null, q: {},
      quote: '最近走快了会胸闷，歇一会儿就好。' }
    const responses: Record<string, unknown> = {
      previsit_intake: { reply: '您好，哪里不舒服？', gap: null, guides: [], card: null,
        intents: [], changes: payload.text ? [historyEvent('symptom.chest-discomfort')] : [], needsOnsite: false, closure: null },
      consultation_history_increment: { changes: [consultationChange] },
      background_draft: { summaryZh: '暂无新增书写建议', proposals: [] },
      doctor_recommendations: {
        ...(id === 'DR-01' && { suggestedPackId: 'coronary-cad', quote: payload.visitFacts?.facts[0]?.sources[0]?.quote }),
        judgment: '目前病程仍需进一步明确', questions: ['什么时候开始不舒服？'], missing: ['起病时间'],
        candidateIds: payload.candidates?.slice(0, 1).map(c => c.id) ?? [], citedGuidelineIds: [], keyEvidenceIds: [],
      },
    }
    if (!responses[schema]) return res.writeHead(503).end()
    const content = JSON.stringify(responses[schema])
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      model: data.model, choices: [{ message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('本地模型桩未启动')
  const options = {
    outDir: startDirectory, passwordHasher: FAST_TEST_PASSWORD_HASHER,
    startup: { startDirectory, environment: {
      CLINMESH_DATABASE_PATH: join(startDirectory, 'test.sqlite'),
      CLINMESH_AUTH_SECRET: 'synthetic-auth-secret-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'synthetic-cursor-secret-at-least-32-characters',
      CLINMESH_DEMO_PASSWORD: 'Synthetic-password-2026!',
      CLINMESH_AI_BASE_URL: 'http://127.0.0.1:' + address.port + '/v1', CLINMESH_AI_API_KEY: 'synthetic-test-only',
      CLINMESH_AI_BRIEF_MODEL: 'other-brief', CLINMESH_AI_INVESTIGATION_MODEL: 'other-investigation',
    } },
  }
  return { options, calls, complaints }
}

it('DR-01 普通号胸闷预问诊意外降级后保留原话并立即停止四条医生端验收', async context => {
  const { options, calls } = await stub(context)
  const { report, markdownPath } = await runAcceptanceSuite({ ...parseAcceptanceArgs(['--group', 'DR']), ...options })
  expect(report).toMatchObject({
    totalSelectedCases: 4, executedCases: 1, runsPerCase: 3, stoppedOnFailure: true,
    failedCaseId: 'DR-01', failedAttempt: 1,
  })
  expect(report.cases[0]?.attempts[0]?.error).toBeUndefined()
  expect(calls.map(call => call.schema)).toEqual(['previsit_intake', 'previsit_intake'])
  expect(report.cases[0]?.attempts[0]?.diagnostics.turns.at(-1)).toMatchObject({
    modelUnavailable: true, fallbackReason: { category: 'http', httpStatus: 503 },
    raw: { messages: [{ text: '最近走快了会胸闷，歇一会儿就好。' }] },
  })
  expect(readFileSync(markdownPath, 'utf8')).toContain('最近走快了会胸闷')
})

it.for(['DR-01', 'DR-02', 'DR-03', 'DR-04'])('%s 从挂号接诊到真实建议接口保留模型输出和出处', async (id, context) => {
  const { options, calls, complaints } = await stub(context, id)
  const args = parseAcceptanceArgs(['--group', 'DR', '--case', id, '--runs', '1'])
  const { report } = await runAcceptanceSuite({ ...args, ...options })
  const attempt = report.cases[0]?.attempts[0]
  expect(attempt?.error).toBeUndefined()
  expect(attempt?.diffs, JSON.stringify({calls, packs: attempt?.diagnostics.doctor?.packs, run:attempt?.diagnostics.doctor?.adviceRun})).toEqual([])
  expect(attempt?.passed).toBe(true)
  for (const call of calls) expect(call).toMatchObject({ model: 'gpt-5.6-luna', reasoning: 'medium' })
  if (id === 'DR-01') {
    expect(attempt?.diagnostics.turns.at(-1)?.processing).toMatchObject({ candidates: 1, accepted: 1, rejected: [] })
    expect(attempt?.diagnostics.doctor?.advice?.suggestedPack).toMatchObject({
      packId: 'coronary-cad', quote: '最近走快了会胸闷，歇一会儿就好。',
    })
  }
  if (id === 'DR-02') {
    expect(attempt?.diagnostics.visitFacts.facts).toContainEqual(expect.objectContaining({
      concept: 'symptom.chest-discomfort', status: 'present', subject: 'self',
    }))
  }
  if (id === 'DR-03') expect(complaints.at(-1)).toBe('最近走快了会胸闷，歇一会儿就好。')
  expect(calls.filter(call => call.schema === 'doctor_recommendations')).toContainEqual({
    schema: 'doctor_recommendations', model: 'gpt-5.6-luna', reasoning: 'medium',
  })
  expect(attempt?.diagnostics).toMatchObject({ doctor: {
    adviceRun: { status: 'completed' },
    advice: {
      general: { judgment: '目前病程仍需进一步明确' },
      candidates: id === 'DR-04' || id === 'DR-02'
        ? [expect.objectContaining({ source: expect.stringContaining('coronary-cad@') })] : [],
    },
  } })
})
