import { waitForAdvice } from './wait-for-advice.ts'
import { randomUUID } from 'node:crypto'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { encounterReviewResponseSchema } from '@clinmesh/contracts/encounter-review'
import { modelUsageListSchema } from '@clinmesh/contracts/model-usage'
import { visitFactsSchema } from '@clinmesh/contracts/visit-facts'
import { z } from 'zod'
import { expect, it } from 'vitest'
import { OpenAIChatCompletionsClient } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { persona, signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

it('DR-02 无预问诊时，诊中回答写入本次就诊事实，交接与起草读取同一版', async ({ onTestFinished }) => {
  const origin = 'http://localhost'
  const quote = '走快了胸口像压了块石头。'
  const fact = { concept: 'symptom.chest-discomfort', subject: 'self', status: 'present', time: null, q: { character: 'pressure' } }
  const correction = '刚才没说清，是父亲活动后胸口受压。'
  const payload = z.object({ visitFacts: visitFactsSchema })
  const extracts: string[] = []
  const adviceVersions: number[] = []
  const drafts: unknown[] = []
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: origin, trustedOrigins: [origin], migrationMode: 'apply', databasePath: ':memory:',
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    demoPassword: 'Synthetic-Demo-Password-2026!',
    consultationModel: 'controlled-consultation', patientPersonaModel: 'controlled-persona',
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        const respond = (output: unknown) => ({ model: input.model, content: JSON.stringify(output) })
        if (input.schemaName === 'patient_persona') return respond(persona)
        if (input.schemaName === 'consultation_history_increment') {
          const { text, visitFacts } = payload.extend({ text: z.string() }).parse(input.userPayload)
          extracts.push(text)
          return respond({ changes: [text === correction
            ? { ...fact, quote: correction, factId: visitFacts.facts[0]!.factId, subject: 'father' }
            : { ...fact, quote }] })
        }
        if (input.schemaName === 'doctor_recommendations') {
          const { visitFacts } = z.object({ visitFacts: z.object({ version: z.int().nonnegative() }) }).parse(input.userPayload)
          adviceVersions.push(visitFacts.version)
          return respond({
            judgment: ['待补充病史', '活动后胸部受压', '父亲有活动后胸部受压'][visitFacts.version],
            questions: ['有无伴随不适'], missing: ['发作频率'],
            candidateIds: [], citedGuidelineIds: [], keyEvidenceIds: [],
          })
        }
        if (input.schemaName === 'background_draft') {
          drafts.push(input.userPayload)
          return respond({ summaryZh: '暂无新增书写建议', proposals: [] })
        }
        throw new Error('未配置的模型请求 ' + input.schemaName)
      },
    },
  })
  onTestFinished(() => runtime.close())
  const { encounterId, outpatientCaseId: caseId, encounterVersion, doctorTaskId } = await startConsultationCase(runtime)
  const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const get = async (path: string) => {
    const response = await runtime.app.request(path, { headers: { cookie } })
    expect(response.status).toBe(200)
    return response.json()
  }
  const read = async () => doctorCaseDetailSchema.parse(await get('/api/his/v1/doctor/cases/' + caseId))
  const facts = async () => visitFactsSchema.parse(await get('/api/clinical-evidence/cases/' + caseId + '/visit-facts'))
  const post = async (path: string, body: unknown) => {
    const response = await runtime.app.request('/api/his/v1/' + path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { origin, cookie, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    })
    expect(response.status).toBe(200)
  }
  const actions = 'encounters/' + encounterId + '/actions/'
  const path = 'doctor/consultation-participation'
  const participation = { caseId, encounterId, mode: 'face-to-face', confirmed: true }
  const idle = () => runtime.agentRuntime.ambientTrigger!.waitForIdle({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, caseId)
  await post(actions + 'start-first-visit', {
    expectedVersions: { ['Encounter/' + encounterId]: encounterVersion, ['Task/' + doctorTaskId]: '1' }, input: {},
  })
  await idle()
  expect(await facts()).toMatchObject({ version: 0, facts: [] })
  await post(path, { input: { ...participation, expectedConsultationVersion: 2 } })
  async function exchange(question: string, message: string) {
    const current = await read()
    await post(actions + 'ask-consultation-question', {
      expectedVersions: { ['Encounter/' + encounterId]: current.encounter.versionId, ['Task/' + current.taskId]: current.taskVersion },
      input: { message: question, expectedConsultationVersion: current.consultation!.version },
    })
    const pending = (await read()).consultation!
    await post(path, { input: { ...participation, expectedConsultationVersion: pending.version,
      answer: { doctorTurnId: pending.turns.at(-1)!.id, message } } })
    await idle()
    return (await read()).consultation!.turns.at(-1)!.sequence
  }
  const turn = await exchange('能具体讲讲活动时的感受吗？', quote)
  const first = await facts()
  expect(first).toMatchObject({ version: 1, facts: [{ ...fact, sources: [{ kind: 'patient', sessionId: caseId, turn, quote }] }] })
  expect(drafts.at(-1)).toMatchObject({ visitFacts: first })
  const amendedTurn = await exchange('您说的是自己吗？', correction)
  const amended = await facts()
  const source = { kind: 'patient', sessionId: caseId, turn: amendedTurn, quote: correction }
  expect(amended).toMatchObject({ version: 2, facts: [{
    ...fact, subject: 'father', factId: first.facts[0]!.factId, version: 2, sources: [source],
    revisions: [{ previousVersion: 1, version: 2, source }],
  }] })
  expect(await get('/api/clinical-evidence/cases/' + caseId + '/visit-facts?version=1')).toEqual(first)
  expect(drafts.at(-1)).toMatchObject({ visitFacts: amended })
  await exchange('还有别的不适吗？', '没有要补充的了。')
  expect(extracts).toEqual([quote, correction, '没有要补充的了。'])
  expect(await facts()).toEqual(amended)
  expect(adviceVersions).toEqual([0, 1, 2])
  const prompts = await waitForAdvice(() => get('/api/his/v1/doctor/cases/' + caseId + '/clinical-prompts?timing=encounter-open'))
  expect(prompts.adviceHistory?.[0]).toMatchObject({
    factVersion: 2, updatedSections: expect.arrayContaining(['judgment']), general: { judgment: '父亲有活动后胸部受压' },
  })
})

async function runFactIdValidationScenario(
  onTestFinished: (fn: () => Promise<void> | void) => void,
  correctionResponses: (firstFactId: string, correction: string) => unknown[],
) {
  const origin = 'http://localhost'
  const quote = '走快了胸口像压了块石头。'
  const correction = '刚才没说清，是父亲活动后胸口受压。'
  const fact = { concept: 'symptom.chest-discomfort', subject: 'self', status: 'present', time: null, q: { character: 'pressure' } }
  const chatRequestBodySchema = z.object({
    model: z.string(),
    response_format: z.object({ json_schema: z.object({ name: z.string().optional() }).optional() }).optional(),
    tools: z.array(z.object({ function: z.object({ name: z.string().optional() }).optional() })).optional(),
    messages: z.array(z.object({ content: z.string() })).min(1),
  })
  const extractionBodies: Array<{
    text: string
    factsBeforeRepair: number
  }> = []
  const draftVersions: number[] = []
  let firstFactId = ''
  let correctionAttempt = 0
  let readFactsVersion: (() => Promise<number>) | undefined

  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: origin, trustedOrigins: [origin], migrationMode: 'apply', databasePath: ':memory:',
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    demoPassword: 'Synthetic-Demo-Password-2026!',
    consultationModel: 'controlled-consultation', patientPersonaModel: 'controlled-persona',
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: new OpenAIChatCompletionsClient({
      apiKey: 'synthetic-only',
      baseUrl: 'https://synthetic.invalid/v1',
      fetch: async (_url, init) => {
        const body = chatRequestBodySchema.parse(JSON.parse(String(init?.body)))
        const schemaName = body.response_format?.json_schema?.name ?? body.tools?.[0]?.function?.name ?? 'unknown'
        const payloadText = body.messages.at(-1)?.content ?? '{}'
        const respond = (output: unknown) => Response.json({
          model: body.model,
          choices: [{ message: { content: JSON.stringify(output) } }],
        })
        if (schemaName === 'patient_persona') return respond(persona)
        if (schemaName === 'consultation_history_increment') {
          const parsed = z.object({ text: z.string(), visitFacts: visitFactsSchema }).parse(JSON.parse(payloadText))
          const factsBeforeRepair = readFactsVersion ? await readFactsVersion() : -1
          extractionBodies.push({
            text: parsed.text,
            factsBeforeRepair,
          })
          if (parsed.text === quote) {
            return respond({ changes: [{ ...fact, factId: null, conceptName: null, quote }] })
          }
          const planned = correctionResponses(firstFactId, correction)
          const reply = planned[Math.min(correctionAttempt, planned.length - 1)]!
          correctionAttempt += 1
          return respond(reply)
        }
        if (schemaName === 'doctor_recommendations') {
          return respond({
            judgment: '活动后胸部受压', questions: [], missing: [],
            candidateIds: [], citedGuidelineIds: [], keyEvidenceIds: [],
          })
        }
        if (schemaName === 'background_draft') {
          const parsed = z.object({ visitFacts: visitFactsSchema }).parse(JSON.parse(payloadText))
          draftVersions.push(parsed.visitFacts.version)
          return respond({ summaryZh: '暂无新增书写建议', proposals: [] })
        }
        throw new Error('未配置的模型请求 ' + schemaName)
      },
    }),
  })
  onTestFinished(() => runtime.close())

  const { encounterId, outpatientCaseId: caseId, encounterVersion, doctorTaskId } = await startConsultationCase(runtime)
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const admin = await signIn(runtime, 'admin@demo.clinmesh.local')
  const get = async (path: string, cookie = doctor) => {
    const response = await runtime.app.request(path, { headers: { cookie } })
    expect(response.status).toBe(200)
    return response.json()
  }
  const read = async () => doctorCaseDetailSchema.parse(await get('/api/his/v1/doctor/cases/' + caseId))
  const facts = async () => visitFactsSchema.parse(await get('/api/clinical-evidence/cases/' + caseId + '/visit-facts'))
  readFactsVersion = async () => (await facts()).version
  const post = async (path: string, body: unknown) => {
    const response = await runtime.app.request('/api/his/v1/' + path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { origin, cookie: doctor, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    })
    expect(response.status).toBe(200)
  }
  const actions = 'encounters/' + encounterId + '/actions/'
  const path = 'doctor/consultation-participation'
  const participation = { caseId, encounterId, mode: 'face-to-face', confirmed: true }
  const idle = () => runtime.agentRuntime.ambientTrigger!.waitForIdle({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, caseId)

  await post(actions + 'start-first-visit', {
    expectedVersions: { ['Encounter/' + encounterId]: encounterVersion, ['Task/' + doctorTaskId]: '1' }, input: {},
  })
  await idle()
  await post(path, { input: { ...participation, expectedConsultationVersion: 2 } })

  async function exchange(question: string, message: string) {
    const current = await read()
    await post(actions + 'ask-consultation-question', {
      expectedVersions: { ['Encounter/' + encounterId]: current.encounter.versionId, ['Task/' + current.taskId]: current.taskVersion },
      input: { message: question, expectedConsultationVersion: current.consultation!.version },
    })
    const pending = (await read()).consultation!
    await post(path, { input: { ...participation, expectedConsultationVersion: pending.version,
      answer: { doctorTurnId: pending.turns.at(-1)!.id, message } } })
    await idle()
    return (await read()).consultation!.turns.at(-1)!.sequence
  }

  await exchange('能具体讲讲活动时的感受吗？', quote)
  const first = await facts()
  expect(first.version).toBe(1)
  firstFactId = first.facts[0]!.factId

  const amendedTurn = await exchange('您说的是自己吗？', correction)
  const finalFacts = await facts()
  const review = encounterReviewResponseSchema.parse(await get('/api/his/v1/doctor/cases/' + caseId + '/encounter-review'))
  const usage = modelUsageListSchema.parse(await get('/api/model-usage/requests', admin))
  return {
    first,
    firstFactId,
    finalFacts,
    amendedTurn,
    correction,
    fact,
    extractionBodies: extractionBodies.filter(item => item.text === correction),
    draftVersions,
    latestRun: review.agentWorkLog[0]!,
    factExtractionUsage: usage.items.filter(item => item.feature === 'consultation_history_increment'),
  }
}

it('问诊事实抽取首次引用不存在的 factId 时不写入并触发格式修复，修复后正常写入', async ({ onTestFinished }) => {
  const missingFactId = '00000000-0000-4000-8000-000000000099'
  const fact = { concept: 'symptom.chest-discomfort', subject: 'self', status: 'present', time: null, q: { character: 'pressure' } }
  const result = await runFactIdValidationScenario(onTestFinished, (firstFactId, correction) => [
    { changes: [{ ...fact, factId: missingFactId, conceptName: null, subject: 'father', quote: correction }] },
    { changes: [{ ...fact, factId: firstFactId, conceptName: null, subject: 'father', quote: correction }] },
  ])

  expect(result.extractionBodies).toEqual([
    { text: result.correction, factsBeforeRepair: 1 },
    { text: result.correction, factsBeforeRepair: 1 },
  ])
  expect(result.factExtractionUsage.map(item => item.kind)).toContain('format-repair')
  const source = { kind: 'patient', sessionId: expect.any(String), turn: result.amendedTurn, quote: result.correction }
  expect(result.finalFacts).toMatchObject({
    version: 2,
    facts: [{
      ...result.fact,
      subject: 'father',
      factId: result.firstFactId,
      version: 2,
      sources: [source],
      revisions: [{ previousVersion: 1, version: 2, source }],
    }],
  })
  expect(result.draftVersions.at(-1)).toBe(2)
  expect(result.latestRun.status).toBe('completed')
})

it('问诊事实抽取同一输出重复引用 factId 时不写入并触发格式修复，修复后正常写入', async ({ onTestFinished }) => {
  const fact = { concept: 'symptom.chest-discomfort', subject: 'self', status: 'present', time: null, q: { character: 'pressure' } }
  const result = await runFactIdValidationScenario(onTestFinished, (firstFactId, correction) => [
    {
      changes: [
        { ...fact, factId: firstFactId, conceptName: null, subject: 'father', quote: correction },
        { concept: 'symptom.radiation', subject: 'father', status: 'present', time: null, q: { location: 'left-shoulder' }, factId: firstFactId, conceptName: null, quote: correction },
      ],
    },
    { changes: [{ ...fact, factId: firstFactId, conceptName: null, subject: 'father', quote: correction }] },
  ])

  expect(result.extractionBodies).toEqual([
    { text: result.correction, factsBeforeRepair: 1 },
    { text: result.correction, factsBeforeRepair: 1 },
  ])
  expect(result.factExtractionUsage.map(item => item.kind)).toContain('format-repair')
  expect(result.finalFacts).toMatchObject({
    version: 2,
    facts: [{ ...result.fact, subject: 'father', factId: result.firstFactId, version: 2 }],
  })
  expect(result.draftVersions.at(-1)).toBe(2)
  expect(result.latestRun.status).toBe('completed')
})

it('问诊事实抽取连续两次引用不存在的 factId 时停止重试且不写入就诊事实快照', async ({ onTestFinished }) => {
  const missingFactId = '00000000-0000-4000-8000-000000000099'
  const fact = { concept: 'symptom.chest-discomfort', subject: 'self', status: 'present', time: null, q: { character: 'pressure' } }
  const result = await runFactIdValidationScenario(onTestFinished, (_firstFactId, correction) => [
    { changes: [{ ...fact, factId: missingFactId, conceptName: null, subject: 'father', quote: correction }] },
    { changes: [{ ...fact, factId: missingFactId, conceptName: null, subject: 'father', quote: correction }] },
    { changes: [{ ...fact, factId: missingFactId, conceptName: null, subject: 'father', quote: correction }] },
  ])

  expect(result.extractionBodies).toEqual([
    { text: result.correction, factsBeforeRepair: 1 },
    { text: result.correction, factsBeforeRepair: 1 },
  ])
  expect(result.factExtractionUsage.map(item => item.kind)).toContain('format-repair')
  expect(result.finalFacts).toEqual(result.first)
  expect(result.latestRun.status).toBe('failed')
  expect(result.latestRun.canRetry).toBe(true)
  expect(result.latestRun.errorMessage).not.toContain('更正目标不存在或重复')
})
