import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { encounterReviewResponseSchema } from '@clinmesh/contracts/encounter-review'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { visitFactsSchema } from '@clinmesh/contracts/visit-facts'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  ChatCompletionsError,
  OpenAIChatCompletionsClient,
} from '../src/infrastructure/ai/openai-chat-completions.ts'
import { decodedChange } from '../src/infrastructure/ai/visit-fact-output.ts'
import { applyMigrations, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { AmbientRunRepository } from '../src/modules/agent-runtime/infra/ambient-run-repository.ts'
import { AmbientTriggerService } from '../src/modules/agent-runtime/application/ambient-trigger-service.ts'
import { persona, signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const PASSWORD = 'Synthetic-Demo-Password-2026!'
const AUTH_SECRET = 'synthetic-auth-key-at-least-32-characters'
const CURSOR_SECRET = 'synthetic-cursor-key-at-least-32-characters'

function post(cookie: string, body: unknown) {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie,
      origin: ORIGIN,
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify(body),
  }
}

describe('Issue #1148 后台病历整理可靠性（A2–A6、A8 与双轮端到端验收）', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  it('A2 visit-fact-output 恢复必填 subject 与全部 4 项跨字段约束校验', () => {
    const base = {
      factId: null,
      subject: 'self',
      concept: 'symptom.chest-discomfort',
      conceptName: null,
      status: 'present',
      unknownReason: null,
      q: {},
      time: null,
      quote: '胸口发紧',
    }
    expect(decodedChange.safeParse(base).success).toBe(true)
    // 缺 subject 或 subject 为 null 必须拒绝
    expect(decodedChange.safeParse({ ...base, subject: null }).success).toBe(false)
    expect(decodedChange.safeParse({ ...base, subject: undefined }).success).toBe(false)
    // 1. unknownReason 仅 status === 'unknown' 允许
    expect(decodedChange.safeParse({ ...base, unknownReason: 'unsure' }).success).toBe(false)
    // 2. 词表内不得填 conceptName，词表外必填 conceptName
    expect(decodedChange.safeParse({ ...base, conceptName: '胸部不适' }).success).toBe(false)
    expect(decodedChange.safeParse({ ...base, concept: 'symptom.custom-ache', conceptName: null }).success).toBe(false)
    // 3. 限定与词表概念不符
    expect(decodedChange.safeParse({ ...base, concept: 'history.hypertension', q: { current: false } }).success).toBe(false)
    // 4. additionalTriggers 无主项或重复必须拒绝
    expect(decodedChange.safeParse({ ...base, q: { additionalTriggers: ['exertion'] } }).success).toBe(false)
    expect(decodedChange.safeParse({ ...base, q: { trigger: 'exertion', additionalTriggers: ['exertion'] } }).success).toBe(false)
  })

  it('A2/A3 诊中引文失配触发 1 次带反馈修正重试；连续 2 次失配（含部分坏引文）整轮拒绝且零部分写入，并保留 AI_TIMEOUT/AI_RESPONSE_INVALID 错误码', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-1148-a2-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const turn1Quote = '快走后胸口发闷，休息缓解。'
    const turn2Quote = '平时没有发烧，也不咳嗽。'
    const requests: Array<{ schemaName: string; model: string; body: Record<string, unknown> }> = []
    let turn1Calls = 0
    let turn2Calls = 0

    const runtime = await createTestClinMeshRuntime({
      databasePath: join(root, 'a2.sqlite'),
      migrationMode: 'apply',
      authBaseUrl: ORIGIN,
      trustedOrigins: [ORIGIN],
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      demoPassword: PASSWORD,
      consultationModel: 'gpt-5.6-luna',
      patientPersonaModel: 'gpt-5.6-luna',
      syntheaProvider: new StubSyntheaProvider(),
      chatCompletionsProvider: new OpenAIChatCompletionsClient({
        apiKey: 'synthetic-only',
        baseUrl: 'https://synthetic.invalid/v1',
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          const rf = body.response_format as { json_schema?: { name?: string } } | undefined
          const tools = body.tools as Array<{ function?: { name?: string } }> | undefined
          const schemaName = rf?.json_schema?.name ?? tools?.[0]?.function?.name ?? 'unknown'
          requests.push({ schemaName, model: String(body.model), body })
          const messages = body.messages as Array<{ role: string; content: string }>
          const respond = (output: unknown) => Response.json({
            choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 0 } },
          })
          if (schemaName === 'patient_persona') return respond(persona)
          if (schemaName === 'consultation_history_increment') {
            const payload = JSON.parse(messages.at(-1)!.content) as { text: string }
            if (payload.text === turn1Quote) {
              turn1Calls += 1
              if (turn1Calls === 1) {
                return respond({
                  changes: [{
                    factId: null, subject: 'self', concept: 'symptom.chest-discomfort', conceptName: null,
                    status: 'present', unknownReason: null, q: {}, time: null, quote: '改写过的非连续引文',
                  }],
                })
              }
              return respond({
                changes: [{
                  factId: null, subject: 'self', concept: 'symptom.chest-discomfort', conceptName: null,
                  status: 'present', unknownReason: null, q: {}, time: null, quote: turn1Quote,
                }],
              })
            }
            if (payload.text === turn2Quote) {
              turn2Calls += 1
              // 一条合法 + 一条非法引文，两次都必须整轮拒绝、零部分写入
              return respond({
                changes: [
                  {
                    factId: null, subject: 'self', concept: 'symptom.diaphoresis', conceptName: null,
                    status: 'absent', unknownReason: null, q: {}, time: null, quote: '平时没有发烧',
                  },
                  {
                    factId: null, subject: 'self', concept: 'symptom.dyspnea', conceptName: null,
                    status: 'absent', unknownReason: null, q: {}, time: null, quote: '完全不存在的假引文',
                  },
                ],
              })
            }
          }
          if (schemaName === 'background_draft') return respond({ summaryZh: '核对完毕', proposals: [] })
          if (schemaName === 'doctor_recommendations') {
            return respond({ judgment: '待补充', questions: [], missing: [], candidateIds: [], citedGuidelineIds: [], keyEvidenceIds: [] })
          }
          return respond({})
        },
      }),
    })
    cleanups.push(() => runtime.close())

    const { encounterId, outpatientCaseId: caseId, encounterVersion, doctorTaskId } = await startConsultationCase(runtime)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const idle = () => runtime.agentRuntime.ambientTrigger!.waitForIdle({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, caseId)
    const read = async () => doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie: doctor } })).json())
    const facts = async () => visitFactsSchema.parse(await (await runtime.app.request(`/api/clinical-evidence/cases/${caseId}/visit-facts`, { headers: { cookie: doctor } })).json())

    await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, post(doctor, {
      expectedVersions: { [`Encounter/${encounterId}`]: encounterVersion, [`Task/${doctorTaskId}`]: '1' }, input: {},
    }))
    await idle()
    await runtime.app.request('/api/his/v1/doctor/consultation-participation', post(doctor, {
      input: { caseId, encounterId, mode: 'face-to-face', confirmed: true, expectedConsultationVersion: 2 },
    }))
    const exchange = async (q: string, a: string) => {
      const cur = await read()
      await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/ask-consultation-question`, post(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: cur.encounter.versionId, [`Task/${cur.taskId}`]: cur.taskVersion },
        input: { message: q, expectedConsultationVersion: cur.consultation!.version },
      }))
      const pending = (await read()).consultation!
      await runtime.app.request('/api/his/v1/doctor/consultation-participation', post(doctor, {
        input: {
          caseId, encounterId, mode: 'face-to-face', confirmed: true,
          expectedConsultationVersion: pending.version,
          answer: { doctorTurnId: pending.turns.at(-1)!.id, message: a },
        },
      }))
      await idle()
    }

    await exchange('哪里不舒服？', turn1Quote)
    expect(turn1Calls).toBe(2)
    const after1 = await facts()
    expect(after1.version).toBe(1)
    // 验证 A3 独立预算：gpt-5.6-luna 发送 max_completion_tokens + reasoning_effort: 'minimal'
    const factReq = requests.find(r => r.schemaName === 'consultation_history_increment')!
    expect(factReq.body).toMatchObject({ max_completion_tokens: 1024, reasoning_effort: 'minimal' })
    const repairReq = requests.filter(r => r.schemaName === 'consultation_history_increment')[1]!
    const repairSystem = (repairReq.body.messages as Array<{ content: string }>)[0]!.content
    expect(repairSystem).toContain('逐字连续子串')

    await exchange('有没有发烧咳嗽？', turn2Quote)
    expect(turn2Calls).toBe(2)
    // 连续 2 次失配且含部分坏引文 -> 整轮拒绝、零部分写入（fact 版本保持 1）
    expect(await facts()).toEqual(after1)
    const review = encounterReviewResponseSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/encounter-review`, { headers: { cookie: doctor } })).json())
    const failedRun = review.agentWorkLog.find(r => r.source === 'ambient-trigger')!
    // 原始错误码保留为 AI_RESPONSE_INVALID（不被吞成“结构化任务工具执行中断”）
    expect(failedRun.status).toBe('failed')
    expect(failedRun.errorCode).toBe('AI_RESPONSE_INVALID')
    expect(failedRun.outcome).toBe('invalid-output')
    expect(failedRun.turnProgress).toMatchObject({ completed: 1, total: 2, failed: 1, failedTurnIndices: [2] })
    expect(failedRun.telemetry?.length).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(failedRun.telemetry)).not.toContain(turn2Quote)
  }, 60_000)

  it('A4/E2E 双轮合成问答端到端：第 1 轮成功、第 2 轮超时，重启后重试仅补第 2 轮；第 3 轮更正待按序核对；草稿单败重试不重提事实；模型不可用支持人工编辑', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-1148-e2e-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const dbPath = join(root, 'e2e.sqlite')

    const q1 = '请描述胸闷症状。'
    const a1 = '快走时胸口发紧，休息五分钟缓解。'
    const q2 = '平时有高血压吗？'
    const a2 = '我有高血压十年了。'
    const q3 = '刚才说的时间对吗？'
    const a3 = '说错了，不是十年，是高血压五年。'

    let timeoutTurn2 = true
    let failDraftOnly = false
    let modelUnavailable = false
    const extractedTexts: string[] = []

    const createRuntime = () => createTestClinMeshRuntime({
      databasePath: dbPath,
      migrationMode: 'apply',
      authBaseUrl: ORIGIN,
      trustedOrigins: [ORIGIN],
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      demoPassword: PASSWORD,
      consultationModel: 'controlled-e2e',
      patientPersonaModel: 'controlled-e2e',
      syntheaProvider: new StubSyntheaProvider(),
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          if (modelUnavailable) throw new ChatCompletionsError('AI_REQUEST_FAILED', 'provider unavailable')
          const respond = (obj: unknown) => ({ model: input.model, content: JSON.stringify(obj) })
          if (input.schemaName === 'patient_persona') return respond(persona)
          if (input.schemaName === 'consultation_history_increment') {
            const payload = z.object({ text: z.string(), visitFacts: visitFactsSchema }).parse(input.userPayload)
            extractedTexts.push(payload.text)
            if (payload.text === a2 && timeoutTurn2) {
              throw new ChatCompletionsError('AI_TIMEOUT', 'simulated timeout', { cancelled: false, abortReason: 'timeout' })
            }
            if (payload.text === a1) {
              return respond({
                changes: [{
                  factId: null, subject: 'self', concept: 'symptom.chest-discomfort', conceptName: null,
                  status: 'present', unknownReason: null, q: { character: 'tightness', trigger: 'exertion', relief: 'rest' },
                  time: null, quote: a1,
                }],
              })
            }
            if (payload.text === a2) {
              return respond({
                changes: [{
                  factId: null, subject: 'self', concept: 'history.hypertension', conceptName: null,
                  status: 'present', unknownReason: null, q: { years: 10 }, time: '十年', quote: a2,
                }],
              })
            }
            if (payload.text === a3) {
              const htn = payload.visitFacts.facts.find(f => f.concept === 'history.hypertension')!
              return respond({
                changes: [{
                  factId: htn.factId, subject: 'self', concept: 'history.hypertension', conceptName: null,
                  status: 'present', unknownReason: null, q: { years: 5 }, time: '五年', quote: a3,
                }],
              })
            }
          }
          if (input.schemaName === 'background_draft') {
            if (failDraftOnly) throw new ChatCompletionsError('AI_TIMEOUT', 'draft timeout', { cancelled: false, abortReason: 'timeout' })
            const payload = z.object({ visitFacts: visitFactsSchema }).parse(input.userPayload)
            const proposals = []
            const chest = payload.visitFacts.facts.find(f => f.concept === 'symptom.chest-discomfort')
            if (chest) {
              proposals.push({
                field: 'presentIllness',
                value: '快走时胸口发紧，休息五分钟缓解。',
                rationale: '依据首轮问诊整理',
                sourceQuote: a1,
                sourceKind: 'consultation',
                sourceReference: `VisitFact/${chest.factId}`,
              })
            }
            const htn = payload.visitFacts.facts.find(f => f.concept === 'history.hypertension')
            if (htn) {
              proposals.push({
                field: 'pastHistory',
                value: `高血压病史 ${htn.q.years ?? ''} 年。`,
                rationale: '依据问诊更新既往史',
                sourceQuote: htn.sources.at(-1)!.quote,
                sourceKind: 'consultation',
                sourceReference: `VisitFact/${htn.factId}`,
              })
            }
            return respond({ summaryZh: '完成病历草稿建议', proposals })
          }
          if (input.schemaName === 'doctor_recommendations') {
            return respond({ judgment: '评估', questions: [], missing: [], candidateIds: [], citedGuidelineIds: [], keyEvidenceIds: [] })
          }
          return respond({})
        },
      },
    })

    let runtime = await createRuntime()
    let { encounterId, outpatientCaseId: caseId, encounterVersion, doctorTaskId } = await startConsultationCase(runtime)
    let doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const waitIdle = () => runtime.agentRuntime.ambientTrigger!.waitForIdle({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, caseId)
    const getDetail = async () => doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie: doctor } })).json())
    const getFacts = async () => visitFactsSchema.parse(await (await runtime.app.request(`/api/clinical-evidence/cases/${caseId}/visit-facts`, { headers: { cookie: doctor } })).json())
    const getReview = async () => encounterReviewResponseSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/encounter-review`, { headers: { cookie: doctor } })).json())
    const getChangeset = async () => readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`, { headers: { cookie: doctor } })).json()).changeset

    await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, post(doctor, {
      expectedVersions: { [`Encounter/${encounterId}`]: encounterVersion, [`Task/${doctorTaskId}`]: '1' }, input: {},
    }))
    await waitIdle()
    await runtime.app.request('/api/his/v1/doctor/consultation-participation', post(doctor, {
      input: { caseId, encounterId, mode: 'face-to-face', confirmed: true, expectedConsultationVersion: 2 },
    }))
    const exchange = async (q: string, a: string) => {
      const cur = await getDetail()
      await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/ask-consultation-question`, post(doctor, {
        expectedVersions: { [`Encounter/${encounterId}`]: cur.encounter.versionId, [`Task/${cur.taskId}`]: cur.taskVersion },
        input: { message: q, expectedConsultationVersion: cur.consultation!.version },
      }))
      const pending = (await getDetail()).consultation!
      await runtime.app.request('/api/his/v1/doctor/consultation-participation', post(doctor, {
        input: {
          caseId, encounterId, mode: 'face-to-face', confirmed: true,
          expectedConsultationVersion: pending.version,
          answer: { doctorTurnId: pending.turns.at(-1)!.id, message: a },
        },
      }))
      await waitIdle()
    }

    // 第 1 轮成功 -> 事实 v1
    await exchange(q1, a1)
    expect((await getFacts()).version).toBe(1)

    // 第 2 轮超时 -> 保留第 1 轮成果并显式暴露缺口
    await exchange(q2, a2)
    expect((await getFacts()).version).toBe(1)
    const reviewAfterT2 = await getReview()
    expect(reviewAfterT2.activeTriggerStatus).toBe('failed')
    expect(reviewAfterT2.turnProgress).toMatchObject({ completed: 1, total: 2, failed: 1, failedTurnIndices: [2] })
    const failedTurnId = (await getDetail()).consultation!.turns.at(-1)!.id
    expect(reviewAfterT2.turnProgress!.failedTurnIds).toEqual([failedTurnId])
    expect(reviewAfterT2.agentWorkLog[0]!.turnProgress!.failedTurnIds).toEqual([failedTurnId])
    expect(reviewAfterT2.agentWorkLog[0]!.summary).toContain('已提取 1/2 轮问诊信息')

    // 第 3 轮为更正句 -> 存在前序缺口时进入 needs-reconciliation，待第 2 轮恢复后按序核对
    await exchange(q3, a3)
    const reviewAfterT3 = await getReview()
    expect(reviewAfterT3.turnProgress).toMatchObject({ completed: 1, total: 3, failed: 1, pending: 1 })
    expect(extractedTexts).not.toContain(a3)

    // 重启服务实例后手动重试：仅补跑第 2 轮与按序核对第 3 轮，绝不重跑第 1 轮
    await runtime.close()
    runtime = await createRuntime()
    doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    extractedTexts.length = 0
    timeoutTurn2 = false
    failDraftOnly = true

    const retry1 = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/ambient-trigger/retry`, post(doctor, { turnId: failedTurnId }))
    expect(retry1.status).toBe(200)
    await waitIdle()
    expect(extractedTexts).toEqual([a2, a3])
    const factsAfterRecover = await getFacts()
    expect(factsAfterRecover.version).toBe(3)
    expect(factsAfterRecover.facts.find(f => f.concept === 'history.hypertension')?.q.years).toBe(5)
    // 此次草稿阶段单独失败，事实已保存
    expect((await getReview()).activeTriggerStatus).toBe('failed')

    // 再次重试（仅草稿失败恢复）：0 次事实抽取，真实写入 clinical-proposal 待审草稿且填充 sourceQuote
    extractedTexts.length = 0
    failDraftOnly = false
    const retry2 = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/ambient-trigger/retry`, post(doctor, {}))
    expect(retry2.status).toBe(200)
    await waitIdle()
    expect(extractedTexts).toEqual([])
    const cs = await getChangeset()
    const noteGroup = cs!.groups.find(g => g.groupKind === 'clinical-note')!
    expect(noteGroup.agentDrafts.map(d => d.fieldPath).sort()).toEqual(['clinicalNote.pastHistory', 'clinicalNote.presentIllness'])
    const finalReview = await getReview()
    expect(finalReview.agentWorkLog[0]!.status).toBe('needs-review')
    expect(finalReview.recordChanges.find(c => c.field === 'presentIllness')?.sourceQuote).toBe(a1)
    expect((await getDetail()).clinicalDocument?.signed ?? []).toEqual([])

    // 模型不可用时医生仍可手工编辑且不被覆写或自动签署
    modelUnavailable = true
    const manualEdit = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', post(doctor, {
      input: {
        subjectKind: 'outpatient',
        subjectId: caseId,
        expectedRev: cs!.rev,
        edits: [{
          groupKind: 'clinical-note',
          operations: [{ kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: '医生手工录入主诉' }],
        }],
      },
    }))
    expect(manualEdit.status, await manualEdit.clone().text()).toBe(200)
    const afterManual = await getChangeset()
    expect(afterManual!.groups.find(g => g.groupKind === 'clinical-note')!.payload.chiefComplaint).toBe('医生手工录入主诉')
    expect((await getDetail()).clinicalDocument?.signed ?? []).toEqual([])
  }, 60_000)

  it('A5/A6/A8 覆盖事件合并、暂停补跑/空暂停不误跑、重复重试去重、零写入与全被拒区分、12 字段含月经孕产史守卫及分批覆盖提示', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-1148-a568-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const db = openClinMeshDatabase({ databasePath: join(dir, 'a568.sqlite'), busyTimeoutMs: 5000 })
    cleanups.push(async () => { if (db.driver.open) db.close() })
    applyMigrations(db)
    const runs = new AmbientRunRepository(db)

    const doctorActor = {
      actorId: 'doc-1', actorKind: 'human' as const, workspaceId: 'ws', epoch: 'ep',
      scenarioRunId: 'sr', roleCode: 'outpatient-doctor', practitionerId: 'pr-1', practitionerRoleId: 'role-1',
    }

    let draftMode: 'all-rejected' | 'reproductive-8fields' | 'batch-overflow' = 'all-rejected'
    let draftCalls = 0
    let speechSegments = Array.from({ length: 65 }, (_, seq) => ({
      sessionId: 'amb-1', seq, streamId: 's1', finalized: true, examLane: false,
      speaker: 'patient' as const, text: `第 ${seq + 1} 段普通听写原话`, timing: { status: 'unknown' as const },
    }))
    let externalFacts = Array.from({ length: 15 }, (_, i) => ({
      factId: `ext-${i}`, institutionScope: 'external',
      itemCode: { display: `检查${i}` },
      value: { rawText: `外院结果 ${i}` },
      provenance: { recordType: 'ClinicalReportedFact', recordId: `rec-${i}`, recordVersion: '1', reportedFact: { subjectKind: 'outpatient', subjectId: 'case-1' } },
      relation: {}, recordStatus: 'final', eligibleForScoringAndRedLine: true, isExpiredAtAsOf: false, requiresRecheckPrompt: false,
    }))
    let proposedDrafts: Array<{ draftId: string; fieldPath: string }> = []
    let releaseFactGate: (() => void) | undefined
    let factGateStarted: (() => void) | undefined
    let useFactGate = false

    const service = new AmbientTriggerService({
      runs,
      readVisitFacts: () => ({
        version: 1,
        clues: [],
        facts: [{
          factId: '00000000-0000-4000-8000-000000000001',
          version: 1,
          subject: 'self',
          concept: 'symptom.chest-discomfort',
          status: 'present',
          q: {},
          time: null,
          revisions: [],
          sources: [{ kind: 'patient', sessionId: 'case-1', turn: 1, quote: '末次月经2026年12月1日，既往孕2产1，活动后胸闷' }],
        }],
      }),
      executeAmbientTurn: async input => input.invoke(),
      collectFacts: async () => {
        if (useFactGate) {
          useFactGate = false
          factGateStarted?.()
          await new Promise<void>(resolve => { releaseFactGate = resolve })
        }
        return {
          totalTurns: 1, completedTurns: 1, pendingTurns: 0, failedTurns: 0,
          failedTurnIndices: [], extractedTurnIds: ['t-1'], failedInThisRun: [],
          telemetry: [], latestFactVersion: 1, turnProgress: { completed: 1, total: 1, pending: 0, failed: 0 },
        }
      },
      modelExecution: {
        consultationModel: 'synthetic-a568',
        bindModel: async (_ws, _task, model) => model,
        createGenerationSignal: () => AbortSignal.timeout(5000),
        hasPendingModelTaskStep: () => false,
        hasPendingModelReplyWait: () => false,
        deferOnError: () => undefined,
        createMeteringUnavailableError: () => new Error('MODEL_METERING_UNAVAILABLE'),
        isOutcomeUnknown: () => false,
        usageControlFailure: () => undefined,
        rawChatCompletions: {
          supportsUsageAccounting: true,
          async completeJson() {
            draftCalls += 1
            if (draftMode === 'all-rejected') {
              return {
                model: 'synthetic-a568',
                content: JSON.stringify({
                  summaryZh: '模型误报成功',
                  proposals: [{
                    field: 'menstrualHistory',
                    value: '月经正常，未妊娠',
                    rationale: '按年龄性别推断（应被拦截）',
                    sourceQuote: '活动后胸闷',
                    sourceKind: 'consultation',
                  }],
                }),
              }
            }
            if (draftMode === 'reproductive-8fields') {
              const fields = [
                'chiefComplaint', 'presentIllness', 'pastHistory', 'menstrualHistory',
                'obstetricHistory', 'familyHistory', 'allergyHistory', 'assessment',
              ] as const
              return {
                model: 'synthetic-a568',
                content: JSON.stringify({
                  summaryZh: '覆盖 8 项字段',
                  proposals: fields.map(field => ({
                    field,
                    value: `${field} 正文`,
                    rationale: '有明确原话',
                    sourceQuote: '末次月经2026年12月1日，既往孕2产1，活动后胸闷',
                    sourceKind: 'consultation',
                  })),
                }),
              }
            }
            return {
              model: 'synthetic-a568',
              content: JSON.stringify({ summaryZh: '多批覆盖', proposals: [] }),
            }
          },
        },
      },
      resolveOutpatient: () => ({
        doctorCaseDetail: () => ({
          caseId: 'case-1', status: 'in-progress',
          patient: { id: 'pat-1', name: '合成', gender: 'female', birthDate: '1990-01-01' },
          encounter: { id: 'enc-1', status: 'in-progress', versionId: '1' },
          consultation: { version: 1, turns: [] },
        }),
      } as never),
      resolveClinicalProposal: () => ({
        readChangeset: () => ({ subjectKind: 'outpatient', subjectId: 'case-1', changeset: null }),
        propose: ({ body }: { body: { proposals: Array<{ entries: Array<{ fieldPath: string }> }> } }) => {
          proposedDrafts = body.proposals[0]!.entries.map((entry, idx) => ({
            draftId: `d-${idx}`, fieldPath: entry.fieldPath,
          }))
          return {
            data: {
              appliedDraftIds: proposedDrafts.map(d => d.draftId),
              precheckByGroup: {},
              changeset: {
                groups: [{ groupKind: 'clinical-note', status: 'draft', agentDrafts: proposedDrafts }],
              },
            },
          }
        },
      } as never),
      resolveClinicalEvidence: () => ({ readPatientClinicalFactLedger: () => ({ facts: externalFacts }) } as never),
      resolveCds: () => undefined,
      resolveVoice: () => ({ readAmbientScribe: () => ({ session: null, segments: speechSegments }) } as never),
    })

    // 1. A6/A8：仅凭年龄/性别推断月经史必须被拒绝且记为 failed / all-rejected（绝不误报 completed）
    service.schedule(doctorActor, 'case-1', 'consultation-answer')
    await service.waitForIdle({ workspaceId: 'ws', epoch: 'ep' }, 'case-1')
    const rejectedRun = runs.list('ws::ep::case-1')[0]!
    expect(rejectedRun.status).toBe('failed')
    expect(rejectedRun.outcome).toBe('all-rejected')
    expect(rejectedRun.affectedFields).toEqual([])
    expect(rejectedRun.candidateOutcomes).toContainEqual({
      field: 'menstrualHistory', status: 'filtered', reason: 'reproductive-quote-required',
    })

    // 2. A8：明确原话支持下支持 >6 提案（8 字段含 menstrualHistory & obstetricHistory）
    draftMode = 'reproductive-8fields'
    service.schedule(doctorActor, 'case-1', 'manual-retry', { force: true })
    await service.waitForIdle({ workspaceId: 'ws', epoch: 'ep' }, 'case-1')
    const eightFieldRun = runs.list('ws::ep::case-1')[0]!
    expect(eightFieldRun.status).toBe('needs-review')
    expect(eightFieldRun.affectedFields).toHaveLength(8)
    expect(eightFieldRun.affectedFields).toContain('menstrualHistory')
    expect(eightFieldRun.affectedFields).toContain('obstetricHistory')

    // 3. A8：65 条听写片段 + 15 条外院事实 -> 分 3 批运行并显式披露覆盖范围（60/65）
    draftMode = 'batch-overflow'
    draftCalls = 0
    service.schedule(doctorActor, 'case-1', 'manual-retry', { force: true })
    await service.waitForIdle({ workspaceId: 'ws', epoch: 'ep' }, 'case-1')
    expect(draftCalls).toBe(3)
    const overflowRun = runs.list('ws::ep::case-1')[0]!
    expect(overflowRun.coverage).toMatchObject({
      batchesRun: 3,
      totalSpeechSegments: 65,
      speechSegmentsIncluded: 60,
      totalExternalFacts: 15,
      externalFactsIncluded: 15,
      truncated: true,
    })
    expect(overflowRun.summary).toContain('60/65')

    // 4. A5：暂停无事件恢复不误跑；暂停期间有事件恢复必须补跑
    draftCalls = 0
    speechSegments = []
    externalFacts = []
    service.setPaused(doctorActor, 'case-1', true)
    service.setPaused(doctorActor, 'case-1', false)
    await service.waitForIdle({ workspaceId: 'ws', epoch: 'ep' }, 'case-1')
    expect(draftCalls).toBe(0)

    service.setPaused(doctorActor, 'case-1', true)
    service.schedule(doctorActor, 'case-1', 'report-published')
    expect(draftCalls).toBe(0)
    service.setPaused(doctorActor, 'case-1', false)
    await service.waitForIdle({ workspaceId: 'ws', epoch: 'ep' }, 'case-1')
    expect(draftCalls).toBe(1)

    // 5. A5：collecting-facts 期间到达新事件合并处理且重复点击 manual-retry 去重
    useFactGate = true
    draftCalls = 0
    const started = new Promise<void>(resolve => { factGateStarted = resolve })
    const r1 = service.retry(doctorActor, 'case-1').run!
    await started
    const r2 = service.retry(doctorActor, 'case-1').run!
    expect(r2.runId).toBe(r1.runId)
    service.schedule(doctorActor, 'case-1', 'report-published')
    releaseFactGate?.()
    await service.waitForIdle({ workspaceId: 'ws', epoch: 'ep' }, 'case-1')
    expect(draftCalls).toBe(1)

    // 6. A1/A4/A6/A8 审查回归：损坏 run_json 行跳过不崩；混合 unchanged+filtered 报 all-rejected；12 条提案触发 truncatedProposals；propose 漏落盘报 partial-applied；单轮 retry 传 targetTurnId
    db.driver.prepare('INSERT INTO ambient_trigger_run(scope_key, run_id, run_json) VALUES (?, ?, ?)').run(
      'ws::ep::case-1', 'corrupt-row', '{"status":"running","broken":true}',
    )
    expect(runs.list('ws::ep::case-1').some(r => r.runId === 'corrupt-row')).toBe(false)

    const seenTargetTurnIds: Array<string | undefined> = []
    let customMode: 'mixed-rejected' | 'cap-12-partial-propose' = 'mixed-rejected'
    const reviewService = new AmbientTriggerService({
      runs,
      readVisitFacts: () => ({
        version: 1, clues: [],
        facts: [{
          factId: '00000000-0000-4000-8000-000000000002', version: 1, subject: 'self',
          concept: 'symptom.chest-discomfort', status: 'present', q: {}, time: null, revisions: [],
          sources: [{ kind: 'patient', sessionId: 'case-rev', turn: 1, quote: '活动后胸闷' }],
        }],
      }),
      executeAmbientTurn: async input => input.invoke(),
      collectFacts: async (_actor, _caseId, _detail, _signal, opts) => {
        seenTargetTurnIds.push(opts?.targetTurnId)
        return {
          totalTurns: 2, completedTurns: 1, pendingTurns: 0, failedTurns: 1,
          failedTurnIndices: [2], extractedTurnIds: [], failedInThisRun: [],
          telemetry: [], latestFactVersion: 1, turnProgress: { completed: 1, total: 2, pending: 0, failed: 1, failedTurnIndices: [2] },
        }
      },
      modelExecution: {
        consultationModel: 'synthetic-rev',
        bindModel: async (_ws, _task, model) => model,
        createGenerationSignal: () => AbortSignal.timeout(5000),
        hasPendingModelTaskStep: () => false,
        hasPendingModelReplyWait: () => false,
        deferOnError: () => undefined,
        createMeteringUnavailableError: () => new Error('MODEL_METERING_UNAVAILABLE'),
        isOutcomeUnknown: () => false,
        usageControlFailure: () => undefined,
        rawChatCompletions: {
          supportsUsageAccounting: true,
          async completeJson() {
            if (customMode === 'mixed-rejected') {
              return {
                model: 'synthetic-rev',
                content: JSON.stringify({
                  summaryZh: '混合测试',
                  proposals: [
                    { field: 'chiefComplaint', value: '已有主诉', rationale: '未变化', sourceQuote: '活动后胸闷', sourceKind: 'consultation' },
                    { field: 'menstrualHistory', value: '正常', rationale: '推断', sourceQuote: '活动后胸闷', sourceKind: 'consultation' },
                  ],
                }),
              }
            }
            const twelveFields = [
              'chiefComplaint', 'presentIllness', 'pastHistory', 'menstrualHistory',
              'obstetricHistory', 'familyHistory', 'allergyHistory', 'physicalExamination',
              'auxiliaryExamination', 'assessment', 'disposition', 'followUp',
            ] as const
            return {
              model: 'synthetic-rev',
              content: JSON.stringify({
                summaryZh: '触及 12 条上限',
                proposals: twelveFields.map(field => ({
                  field,
                  value: `${field} 新值`,
                  rationale: '测试上限与回执漏落盘',
                  sourceQuote: '活动后胸闷',
                  sourceKind: 'consultation',
                })),
              }),
            }
          },
        },
      },
      resolveOutpatient: () => ({
        doctorCaseDetail: () => ({
          caseId: 'case-rev', status: 'in-progress',
          patient: { id: 'pat-r', name: '合成', gender: 'male', birthDate: '1980-01-01' },
          encounter: { id: 'enc-r', status: 'in-progress', versionId: '1' },
          clinicalDocument: { signed: [] },
          consultation: { version: 1, turns: [] },
        }),
      } as never),
      resolveClinicalProposal: () => ({
        readChangeset: () => ({
          subjectKind: 'outpatient',
          subjectId: 'case-rev',
          changeset: {
            rev: 1, lastPreviewRev: null, lastPreviewAt: null,
            groups: [{ groupKind: 'clinical-note', status: 'draft', payload: { chiefComplaint: '已有主诉' }, agentDrafts: [] }],
          },
        }),
        propose: () => ({
          data: {
            appliedDraftIds: ['only-one'],
            precheckByGroup: {},
            changeset: {
              groups: [{
                groupKind: 'clinical-note', status: 'draft',
                agentDrafts: [
                  { draftId: 'only-one', fieldPath: 'clinicalNote.presentIllness' },
                ],
              }],
            },
          },
        }),
      } as never),
      resolveClinicalEvidence: () => undefined,
      resolveCds: () => undefined,
      resolveVoice: () => undefined,
    })

    reviewService.retry(doctorActor, 'case-rev', { turnId: 'turn-specific-2' })
    await reviewService.waitForIdle({ workspaceId: 'ws', epoch: 'ep' }, 'case-rev')
    expect(seenTargetTurnIds).toEqual(['turn-specific-2'])
    const mixedRun = runs.list('ws::ep::case-rev')[0]!
    expect(mixedRun.status).toBe('failed')
    expect(mixedRun.outcome).toBe('all-rejected')
    expect(mixedRun.summary).toContain('未重复写入')

    customMode = 'cap-12-partial-propose'
    reviewService.retry(doctorActor, 'case-rev')
    await reviewService.waitForIdle({ workspaceId: 'ws', epoch: 'ep' }, 'case-rev')
    const capRun = runs.list('ws::ep::case-rev')[0]!
    expect(capRun.coverage?.truncatedProposals).toBe(true)
    expect(capRun.coverage?.truncated).toBe(true)
    expect(capRun.outcome).toBe('partial-applied')
    expect(capRun.summary).toContain('未写入待签批草稿')
  })
})
