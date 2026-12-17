import { randomUUID } from 'node:crypto'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { visitFactsSchema } from '@clinmesh/contracts/visit-facts'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { z } from 'zod'
import { expect, it } from 'vitest'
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
  const prompts = clinicalPromptBundleSchema.parse(await get('/api/his/v1/doctor/cases/' + caseId + '/clinical-prompts?timing=encounter-open'))
  expect(prompts.adviceHistory?.[0]).toMatchObject({
    factVersion: 2, updatedSections: expect.arrayContaining(['judgment']), general: { judgment: '父亲有活动后胸部受压' },
  })
})
