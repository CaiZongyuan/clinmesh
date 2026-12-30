import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { agentSessionDetailSchema, LLM_RUNTIME_HEADERS } from '@clinmesh/contracts/agent-sessions'
import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { encounterReviewResponseSchema } from '@clinmesh/contracts/encounter-review'
import { doctorCaseDetailSchema, PRACTITIONER_ROLE_HEADER } from '@clinmesh/contracts/his'
import { visitFactsSchema } from '@clinmesh/contracts/visit-facts'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { persona, signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const PASSWORD = 'Synthetic-Demo-Password-2026!'
const AUTH_SECRET = 'synthetic-auth-key-at-least-32-characters'
const CURSOR_SECRET = 'synthetic-cursor-key-at-least-32-characters'

function post(cookie: string, body: unknown, extraHeaders: Record<string, string> = {}) {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie,
      origin: ORIGIN,
      'idempotency-key': randomUUID(),
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  }
}

function collectLatestToolResults(messages: readonly unknown[]): Array<{ name: string; text: string; isError: boolean }> {
  const msgs = messages as Array<{ role?: string; toolName?: string; isError?: boolean; content?: Array<{ type?: string; text?: string }> }>
  const lastAssistantIdx = msgs.findLastIndex(m => m.role === 'assistant')
  if (lastAssistantIdx === -1) return []
  return msgs
    .slice(lastAssistantIdx + 1)
    .filter(m => m.role === 'toolResult')
    .map(tr => ({
      name: tr.toolName ?? '',
      text: (tr.content ?? []).filter(p => p.type === 'text').map(p => p.text ?? '').join('\n'),
      isError: tr.isError === true,
    }))
}

describe('Issue #1146 跨路径整体验收（后台整理 + 医生手改 + 助手对话委托起草 + 重试幂等边界）', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  it('同一合成病例先后经历后台整理、医生编辑、助手委托回顾/起草与后台重试时保留来源、版本、手改与签批边界', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-1146-cross-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const dbPath = join(root, 'cross-path.sqlite')

    const q1 = '哪里不舒服，持续多久了？'
    const a1 = '快走时胸口发闷两天，休息五分钟缓解。'
    const q2 = '平时有基础病吗？'
    const a2 = '既往高血压五年，规律服药。'
    const doctorChiefComplaint = '医生手工确认：活动后胸闷2天'
    const assistantChiefComplaint = '助手建议：快走后胸闷2天'
    const assistantAssessment = '考虑稳定性劳力性心绞痛待排，建议完善心电图及肌钙蛋白。'

    let assistantStep = 0
    let targetCaseId = ''
    let ambientDraftCalls = 0
    const assistantToolResults: Array<{ name: string; text: string; isError: boolean }> = []

    const runtime = await createTestClinMeshRuntime({
      databasePath: dbPath,
      migrationMode: 'apply',
      authBaseUrl: ORIGIN,
      trustedOrigins: [ORIGIN],
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      demoPassword: PASSWORD,
      consultationModel: 'controlled-1146',
      patientPersonaModel: 'controlled-1146',
      syntheaProvider: new StubSyntheaProvider(),
      mockTokensPerSecond: 100_000,
      mockResponder: ((context: { messages: readonly unknown[] }) => {
        assistantStep += 1
        assistantToolResults.push(...collectLatestToolResults(context.messages))
        if (assistantStep === 1) {
          return fauxAssistantMessage([
            fauxToolCall('tool_search', { query: 'doctor_case_encounter_review_read' }),
            fauxToolCall('clinical_changeset_read', { subjectKind: 'outpatient', subjectId: targetCaseId }),
          ], { stopReason: 'toolUse' })
        }
        if (assistantStep === 2) {
          const readOut = assistantToolResults.find(t => t.name === 'clinical_changeset_read' && !t.isError)
          const parsedRev = readOut ? (JSON.parse(readOut.text) as { changeset?: { rev?: number } }).changeset?.rev ?? 0 : 0
          return fauxAssistantMessage([
            fauxToolCall('doctor_case_encounter_review_read', { caseId: targetCaseId }),
            fauxToolCall('clinical_changeset_propose', {
              subjectKind: 'outpatient',
              subjectId: targetCaseId,
              expectedRev: parsedRev,
              turnId: 'turn-1146-assistant-1',
              proposals: [{
                groupKind: 'clinical-note',
                entries: [
                  { fieldPath: 'clinicalNote.chiefComplaint', operation: 'set', value: assistantChiefComplaint },
                  { fieldPath: 'clinicalNote.assessment', operation: 'set', value: assistantAssessment },
                ],
              }],
            }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('已完成回顾核对与待审建议起草，未覆盖医生手工内容。')])
      }) as never,
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          const respond = (obj: unknown) => ({ model: input.model, content: JSON.stringify(obj) })
          if (input.schemaName === 'patient_persona') return respond(persona)
          if (input.schemaName === 'consultation_history_increment') {
            const payload = z.object({ text: z.string() }).parse(input.userPayload)
            if (payload.text === a1) {
              return respond({
                changes: [{
                  factId: null, subject: 'self', concept: 'symptom.chest-discomfort', conceptName: null,
                  status: 'present', unknownReason: null, q: { character: 'tightness', trigger: 'exertion', relief: 'rest' },
                  time: '两天', quote: a1,
                }],
              })
            }
            if (payload.text === a2) {
              return respond({
                changes: [{
                  factId: null, subject: 'self', concept: 'history.hypertension', conceptName: null,
                  status: 'present', unknownReason: null, q: { years: 5 }, time: '五年', quote: a2,
                }],
              })
            }
            return respond({ changes: [] })
          }
          if (input.schemaName === 'background_draft') {
            ambientDraftCalls += 1
            const payload = z.object({ visitFacts: visitFactsSchema }).parse(input.userPayload)
            const chest = payload.visitFacts.facts.find(f => f.concept === 'symptom.chest-discomfort')
            const htn = payload.visitFacts.facts.find(f => f.concept === 'history.hypertension')
            const proposals = []
            if (chest) {
              proposals.push({
                field: 'chiefComplaint',
                value: '胸闷2天',
                rationale: '依据首轮主诉原话',
                sourceQuote: a1,
                sourceKind: 'consultation',
                sourceReference: `VisitFact/${chest.factId}`,
              })
              proposals.push({
                field: 'presentIllness',
                value: '快走时胸口发闷两天，休息五分钟缓解。',
                rationale: '依据首轮现病史原话',
                sourceQuote: a1,
                sourceKind: 'consultation',
                sourceReference: `VisitFact/${chest.factId}`,
              })
            }
            if (htn) {
              proposals.push({
                field: 'pastHistory',
                value: '既往高血压五年，规律服药。',
                rationale: '依据第二轮既往史原话',
                sourceQuote: a2,
                sourceKind: 'consultation',
                sourceReference: `VisitFact/${htn.factId}`,
              })
            }
            return respond({ summaryZh: '完成两轮问答病历草稿建议', proposals })
          }
          if (input.schemaName === 'doctor_recommendations') {
            return respond({ judgment: '待评估', questions: [], missing: [], candidateIds: [], citedGuidelineIds: [], keyEvidenceIds: [] })
          }
          return respond({})
        },
      },
    })
    cleanups.push(() => runtime.close())

    const started = await startConsultationCase(runtime, PASSWORD, ORIGIN)
    targetCaseId = started.outpatientCaseId
    const { encounterId, outpatientCaseId: caseId, encounterVersion, doctorTaskId, patientId } = started
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local', PASSWORD, ORIGIN)
    const waitAmbientIdle = () => runtime.agentRuntime.ambientTrigger!.waitForIdle(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      caseId,
    )
    const getDetail = async () => doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie: doctor } })).json(),
    )
    const getFacts = async () => visitFactsSchema.parse(
      await (await runtime.app.request(`/api/clinical-evidence/cases/${caseId}/visit-facts`, { headers: { cookie: doctor } })).json(),
    )
    const getReview = async () => encounterReviewResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/encounter-review`, { headers: { cookie: doctor } })).json(),
    )
    const getChangeset = async () => readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`, { headers: { cookie: doctor } })).json(),
    ).changeset!

    // 1. 开始首诊并完成 2 轮合成问答 -> 后台整理自动落库待审草稿
    expect((await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, post(doctor, {
      expectedVersions: { [`Encounter/${encounterId}`]: encounterVersion, [`Task/${doctorTaskId}`]: '1' },
      input: {},
    }))).status).toBe(200)
    await waitAmbientIdle()

    expect((await runtime.app.request('/api/his/v1/doctor/consultation-participation', post(doctor, {
      input: { caseId, encounterId, mode: 'face-to-face', confirmed: true, expectedConsultationVersion: 2 },
    }))).status).toBe(200)

    const exchange = async (q: string, a: string) => {
      const cur = await getDetail()
      expect((await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/ask-consultation-question`, post(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: cur.encounter.versionId, [`Task/${cur.taskId}`]: cur.taskVersion },
        input: { message: q, expectedConsultationVersion: cur.consultation!.version },
      }))).status).toBe(200)
      const pending = (await getDetail()).consultation!
      expect((await runtime.app.request('/api/his/v1/doctor/consultation-participation', post(doctor, {
        input: {
          caseId,
          encounterId,
          mode: 'face-to-face',
          confirmed: true,
          expectedConsultationVersion: pending.version,
          answer: { doctorTurnId: pending.turns.at(-1)!.id, message: a },
        },
      }))).status).toBe(200)
      await waitAmbientIdle()
    }

    await exchange(q1, a1)
    await exchange(q2, a2)

    const factsAfterAmbient = await getFacts()
    expect(factsAfterAmbient.version).toBe(2)

    const csAfterAmbient = await getChangeset()
    const noteAfterAmbient = csAfterAmbient.groups.find(g => g.groupKind === 'clinical-note')!
    expect(noteAfterAmbient.agentDrafts.map(d => d.fieldPath).sort()).toEqual([
      'clinicalNote.chiefComplaint',
      'clinicalNote.pastHistory',
      'clinicalNote.presentIllness',
    ])
    const revAfterAmbient = csAfterAmbient.rev

    // 2. 医生手工编辑主诉（锁定字段），保留现病史与既往史待审
    const manualEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', post(doctor, {
      input: {
        subjectKind: 'outpatient',
        subjectId: caseId,
        expectedRev: revAfterAmbient,
        edits: [{
          groupKind: 'clinical-note',
          operations: [{ kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: doctorChiefComplaint }],
        }],
      },
    }))
    expect(manualEditRes.status, await manualEditRes.clone().text()).toBe(200)
    const csAfterDoctorEdit = await getChangeset()
    expect(csAfterDoctorEdit.rev).toBeGreaterThan(revAfterAmbient)
    const revAfterDoctorEdit = csAfterDoctorEdit.rev
    expect(csAfterDoctorEdit.groups.find(g => g.groupKind === 'clinical-note')!.payload.chiefComplaint).toBe(doctorChiefComplaint)

    // 3. 助手对话在委托会话下回顾诊疗过程（含后台运行记录）并按最新 rev 起草：
    //    - 对已手改的 chiefComplaint 只能成为 suggestion（绝不改写医生正文）
    //    - 对空白的 assessment 提出 fill 待审草稿
    const createdSession = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', post(doctor, {
      caseId, encounterId, patientId,
    }))).json())
    const sendRes = await runtime.app.request(`/api/agents/sessions/${createdSession.session.sessionId}/messages`, post(
      doctor,
      { content: '请先回顾整理状态和当前草稿，再补充主诉建议与初步评估' },
      { [LLM_RUNTIME_HEADERS.mode]: 'mock' },
    ))
    expect(sendRes.status, await sendRes.clone().text()).toBe(202)

    let sessionState = agentSessionDetailSchema.parse(
      await (await runtime.app.request(`/api/agents/sessions/${createdSession.session.sessionId}`, { headers: { cookie: doctor } })).json(),
    )
    const deadline = Date.now() + 15_000
    while (sessionState.session.status === 'running' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
      sessionState = agentSessionDetailSchema.parse(
        await (await runtime.app.request(`/api/agents/sessions/${createdSession.session.sessionId}`, { headers: { cookie: doctor } })).json(),
      )
    }
    expect(sessionState.session.status).not.toBe('running')

    const delegatedReviewTool = assistantToolResults.find(t => t.name === 'doctor_case_encounter_review_read')
    expect(delegatedReviewTool).toBeDefined()
    expect(delegatedReviewTool!.isError).toBe(false)
    const { omitted, ...delegatedReviewView } = z.looseObject({ omitted: z.record(z.string(), z.number().positive()).optional() })
      .parse(JSON.parse(delegatedReviewTool!.text))
    expect(omitted).toBeDefined()
    const delegatedReviewPayload = encounterReviewResponseSchema.parse(delegatedReviewView)
    expect(delegatedReviewPayload.agentWorkLog.some(r => r.source === 'ambient-trigger')).toBe(true)
    expect(delegatedReviewPayload.agentWorkLog.some(r => r.source === 'assistant-chat')).toBe(true)

    const proposeTool = assistantToolResults.find(t => t.name === 'clinical_changeset_propose')
    expect(proposeTool).toBeDefined()
    expect(proposeTool!.isError, proposeTool!.text).toBe(false)

    // 委托路径下 pause / retry 仍严格拒绝（仅医生人类可调用）
    const delegatedAuth = await runtime.identity.resolveActorContext(
      new Headers({ cookie: doctor, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor' }),
      'doctor.case.encounter-review.read',
    )
    const forgedGrantRes = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/ambient-trigger/retry`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
        'idempotency-key': randomUUID(),
        authorization: `Bearer invalid-agent-token-${delegatedAuth.actorId}`,
      },
      body: JSON.stringify({}),
    })
    expect([401, 403]).toContain(forgedGrantRes.status)

    const csAfterAssistant = await getChangeset()
    expect(csAfterAssistant.rev).toBeGreaterThan(revAfterDoctorEdit)
    const noteAfterAssistant = csAfterAssistant.groups.find(g => g.groupKind === 'clinical-note')!
    expect(noteAfterAssistant.payload.chiefComplaint).toBe(doctorChiefComplaint)
    const ccSuggestion = noteAfterAssistant.agentDrafts.find(d => d.fieldPath === 'clinicalNote.chiefComplaint' && d.value === assistantChiefComplaint)
    expect(ccSuggestion).toBeDefined()
    expect(ccSuggestion!.kind).toBe('suggestion')
    const assessmentDraft = noteAfterAssistant.agentDrafts.find(d => d.fieldPath === 'clinicalNote.assessment')
    expect(assessmentDraft).toBeDefined()
    expect(assessmentDraft!.value).toBe(assistantAssessment)

    // 4. 随后手动触发后台重试：不应重复提取已完成事实、不应覆盖医生手改、不应生成重复草稿
    const draftCountBeforeRetry = noteAfterAssistant.agentDrafts.length
    const draftCallsBeforeRetry = ambientDraftCalls
    const retryRes = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/ambient-trigger/retry`, post(doctor, {}))
    expect(retryRes.status, await retryRes.clone().text()).toBe(200)
    await waitAmbientIdle()
    expect(ambientDraftCalls).toBeGreaterThan(draftCallsBeforeRetry)

    const factsFinal = await getFacts()
    expect(factsFinal.version).toBe(2)

    const csFinal = await getChangeset()
    const noteFinal = csFinal.groups.find(g => g.groupKind === 'clinical-note')!
    expect(noteFinal.payload.chiefComplaint).toBe(doctorChiefComplaint)
    const finalPiDrafts = noteFinal.agentDrafts.filter(d => d.fieldPath === 'clinicalNote.presentIllness')
    expect(finalPiDrafts).toHaveLength(1)
    const finalPiDraftId = finalPiDrafts[0]!.draftId
    expect(noteFinal.agentDrafts.length).toBeLessThanOrEqual(draftCountBeforeRetry)

    // 回顾按 draftId 保留后台与助手来源归属及原话引用，且绝未自动签署病历
    const finalReview = await getReview()
    const piChange = finalReview.recordChanges.find(c => c.draftId === finalPiDraftId)
    expect(piChange?.sourceKind).toBe('ambient-trigger')
    expect(piChange?.sourceQuote).toBe(a1)
    const assistantChange = finalReview.recordChanges.find(c => c.draftId === assessmentDraft!.draftId)
    expect(assistantChange?.sourceKind).toBe('assistant-chat')
    expect((await getDetail()).clinicalDocument?.signed ?? []).toEqual([])
  }, 60_000)
})
