import { randomUUID } from 'node:crypto'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { agentSessionDetailSchema, LLM_RUNTIME_HEADERS } from '@clinmesh/contracts/agent-sessions'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { visitFactsSchema } from '@clinmesh/contracts/visit-facts'
import { expect, it, vi } from 'vitest'
import { persona, signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

it('医生按就诊授权，代问进入问诊、事实和审计，撤回阻止在途回答', async ({ onTestFinished }) => {
  const origin = 'http://localhost'
  const quote = '走快了胸口像压了块石头。'
  const message = '能具体讲讲活动时的感受吗？'
  const offered: boolean[] = []
  const payloads: string[] = []
  let release!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: origin, trustedOrigins: [origin], migrationMode: 'apply', databasePath: ':memory:',
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    demoPassword: 'Synthetic-Demo-Password-2026!',
    consultationModel: 'controlled-consultation', patientPersonaModel: 'controlled-persona',
    syntheaProvider: new StubSyntheaProvider(), mockTokensPerSecond: 100_000,
    mockResponder: context => {
      const last = context.messages.findLast(item => item.role !== 'system')
      if (last?.role === 'user') {
        offered.push(context.messages.some(item => item.role === 'system' && item.toolsAdded?.some(t => t.name === 'ask_patient')))
        return fauxAssistantMessage([fauxToolCall('ask_patient', { message }, { id: randomUUID() })], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('已处理')])
    },
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        const respond = (output: unknown) => ({ model: input.model, content: JSON.stringify(output) })
        if (input.schemaName === 'patient_persona') return respond(persona)
        if (input.schemaName === 'patient_dialogue_reply') {
          payloads.push(JSON.stringify(input.userPayload))
          if (payloads.length === 2) await pause
          return respond({ reply: quote })
        }
        if (input.schemaName === 'consultation_history_increment') return respond({ changes: [{
          concept: 'symptom.chest-discomfort', subject: 'self', status: 'present', time: null, q: { character: 'pressure' }, quote,
        }] })
        if (input.schemaName === 'doctor_recommendations') return respond({
          judgment: '待补充病史', questions: [], missing: [], candidateIds: [], citedGuidelineIds: [], keyEvidenceIds: [],
        })
        if (input.schemaName === 'background_draft') return respond({ summaryZh: '暂无新增书写建议', proposals: [] })
        throw new Error(input.schemaName)
      },
    },
  })
  onTestFinished(async () => { release(); await runtime.close() })
  const { encounterId, outpatientCaseId: caseId, encounterVersion, doctorTaskId, caseId: syntheticCaseId } = await startConsultationCase(runtime)
  const db = runtime.database.driver
  const secret = '仅供评分的合成标记'
  expect(db.prepare("UPDATE synthetic_case_truth SET hidden_resources_json = json_set(hidden_resources_json, '$[0].resource.id', ?) WHERE case_id = ?")
    .run(secret, syntheticCaseId).changes).toBe(1)
  const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const get = async (path: string) => (await runtime.app.request(path, { headers: { cookie } })).json()
  const post = (path: string, body: unknown) => runtime.app.request(path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { origin, cookie, 'content-type': 'application/json', 'idempotency-key': randomUUID(),
      [LLM_RUNTIME_HEADERS.mode]: 'mock', [LLM_RUNTIME_HEADERS.provider]: 'mock', [LLM_RUNTIME_HEADERS.modelId]: 'clinmesh-mock' },
  })
  const turns = async () => doctorCaseDetailSchema.parse(await get('/api/his/v1/doctor/cases/' + caseId)).consultation!.turns
  const grant = '/api/agents/consultation/' + encounterId + '/grant'
  const sessions = '/api/agents/sessions'
  const send = async () => {
    const session = agentSessionDetailSchema.parse(await (await post(sessions, { caseId, encounterId })).json()).session
    const path = sessions + '/' + session.sessionId
    expect((await post(path + '/messages', { content: '请代问患者' })).ok).toBe(true)
    return async () => vi.waitFor(async () => {
      const detail = agentSessionDetailSchema.parse(await get(path))
      expect(detail.session.status).not.toBe('running')
      return detail.messages
    }, { timeout: 8000 })
  }
  expect((await post('/api/his/v1/encounters/' + encounterId + '/actions/start-first-visit', {
    expectedVersions: { ['Encounter/' + encounterId]: encounterVersion, ['Task/' + doctorTaskId]: '1' }, input: {},
  })).status).toBe(200)
  expect(await get(grant)).toEqual({ available: true, enabled: false })
  await (await send())()
  expect(offered).toEqual([false])
  expect(payloads).toHaveLength(0)
  expect(await (await post(grant, { enabled: true })).json()).toEqual({ available: true, enabled: true })
  const messages = await (await send())()
  expect(offered).toEqual([false, true])
  expect(JSON.stringify(messages)).toContain(quote)
  const [asked, answered] = (await turns()).slice(-2)
  const grantId = asked?.assistantGrantId
  expect(grantId).toBeTruthy()
  expect(asked).toMatchObject({ speaker: 'doctor', messageText: message, actorId: 'actor-clinician-assistant' })
  expect(answered).toMatchObject({ speaker: 'patient', messageText: quote, assistantGrantId: grantId })
  const actor = (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
  expect(runtime.identity.consultationGrant?.({ ...actor, actorId: 'other-doctor' }, encounterId)).toBeFalsy()
  expect(runtime.identity.consultationGrant?.(actor, 'other-encounter')).toBeNull()
  expect(db.prepare('SELECT operation, delegating_actor_id FROM audit_log WHERE agent_grant_id = ?').all(grantId!))
    .toEqual(expect.arrayContaining(['consultation.doctor-turn.append', 'consultation.patient-turn.append'].map(operation =>
      ({ operation, delegating_actor_id: actor.actorId }))))
  expect(payloads[0]).toContain(message)
  expect(payloads[0]).not.toContain(secret)
  expect(JSON.stringify(messages)).not.toContain(secret)
  expect(payloads[0]).not.toContain('hidden_resources_json')
  await runtime.agentRuntime.ambientTrigger!.waitForIdle(actor, caseId)
  const facts = visitFactsSchema.parse(await get('/api/clinical-evidence/cases/' + caseId + '/visit-facts'))
  expect(facts.facts).toMatchObject([{ sources: [{ kind: 'patient', sessionId: caseId, turn: answered!.sequence, quote }] }])
  const finish = await send()
  await vi.waitFor(() => expect(payloads).toHaveLength(2))
  expect((await post(grant, { enabled: false })).ok).toBe(true)
  expect((await post(grant, { enabled: true })).ok).toBe(true)
  release()
  await finish()
  expect((await turns()).at(-1)).toMatchObject({ speaker: 'doctor', assistantGrantId: grantId })
  expect((await post(grant, { enabled: false })).ok).toBe(true)
  await (await send())()
  expect(offered.at(-1)).toBe(false)
  expect(payloads).toHaveLength(2)
  for (const operation of ['consultation.assistant.grant', 'consultation.assistant.revoke']) {
    expect(db.prepare('SELECT actor_id FROM audit_log WHERE operation = ?').all(operation)).toEqual([{ actor_id: actor.actorId }, { actor_id: actor.actorId }])
  }
  expect((await post(grant, { enabled: true })).ok).toBe(true)
  expect(await get(grant)).toEqual({ available: true, enabled: true })
  db.exec("SAVEPOINT complete_visit")
  db.prepare("UPDATE outpatient_case SET status = 'completed' WHERE case_id = ?").run(caseId)
  expect(await get(grant)).toEqual({ available: false, enabled: false })
  expect((await post(grant, { enabled: true })).status).toBe(403)
  db.exec("ROLLBACK TO complete_visit; RELEASE complete_visit")
  db.exec('SAVEPOINT cancel_visit')
  db.prepare("UPDATE fhir_resource SET content_json=json_set(content_json,'$.status','cancelled') WHERE resource_type='Encounter' AND resource_id=?").run(encounterId)
  expect(await get(grant)).toEqual({ available: false, enabled: false })
  expect((await post(grant, { enabled: true })).status).toBe(403)
  db.exec('ROLLBACK TO cancel_visit; RELEASE cancel_visit')
  db.exec("UPDATE workspace SET world_mode = 'live'")
  expect((await post(grant, { enabled: true })).status).toBe(403)
})
