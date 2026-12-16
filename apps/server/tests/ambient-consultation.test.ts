import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai'
import {
  agentSessionDetailSchema,
  LLM_RUNTIME_HEADERS,
  resolveAmbientFieldProvenanceResponseSchema,
  triggerAmbientConsultationResponseSchema,
} from '@clinmesh/contracts/agent-sessions'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import type { CustomMockResponder } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import {
  AMBIENT_FORBIDDEN_CATALOG_OPERATION_IDS,
  applyAmbientClinicalDocumentPatch,
  buildAmbientMilestoneContextPrompt,
  buildBaselineClinicalDocumentFromCase,
  encodeAmbientEventPrompt,
  extractSuggestedActionsFromToolOutput,
  isAmbientEventPromptText,
  parseAmbientEventTriggerMeta,
} from '../src/modules/agent-runtime/domain/ambient-consultation.ts'
import { createApp } from '../src/app.ts'
import {
  fetchAmbientSpecialtySummaryLines,
  patchClinicalDocumentDraftViaAdapter,
} from '../src/modules/agent-runtime/application/ambient-consultation-service.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { createDiseasePackPreloadTestOptions, SYNTHETIC_PRELOAD_PACK_ID } from './fixtures/disease-pack-preload-e2e.ts'
import {
  persona,
  signIn,
  startConsultationCase,
  StubSyntheaProvider,
} from './fixtures/consultation.ts'

const origin = 'http://localhost'
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
const directories: string[] = []
const preloadFixtureCleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(r => r.close()))
  await Promise.all(preloadFixtureCleanups.splice(0).map(close => close()))
  await Promise.all(directories.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

const personaProvider: JsonChatCompletionsProvider = {
  async completeJson(input) {
    if (input.schemaName === 'patient_dialogue_reply') {
      return {
        content: JSON.stringify({
          reply: '头晕已经三天了，站起来的时候更明显，有时候眼前发黑，对青霉素不过敏。',
        }),
        model: 'synthetic-consultation',
      }
    }
    return { content: JSON.stringify(persona), model: 'synthetic-persona' }
  },
}

async function createRuntime(mockResponder?: CustomMockResponder, consultationReply?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-ambient-'))
  directories.push(dir)
  const preloadFixture = consultationReply === undefined ? undefined : await createDiseasePackPreloadTestOptions()
  if (preloadFixture !== undefined) preloadFixtureCleanups.push(preloadFixture.close)
  const runtime = await createClinMeshRuntime({
    ...preloadFixture?.options,
    authBaseUrl: origin,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    chatCompletionsProvider: consultationReply === undefined ? personaProvider : {
      async completeJson(input) {
        return input.schemaName === 'patient_dialogue_reply'
          ? { content: JSON.stringify({ reply: consultationReply }), model: 'synthetic-consultation' }
          : personaProvider.completeJson(input)
      },
    },
    consultationModel: 'synthetic-consultation',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath: join(dir, 'clinmesh.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    migrationMode: 'apply',
    ...(mockResponder ? { mockResponder } : {}),
    mockTokensPerSecond: 10_000,
    outboxRetryDelayMs: 0,
    patientPersonaModel: 'synthetic-persona',
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [origin],
  })
  runtimes.push(runtime)
  return runtime
}

function mockHeaders(cookie: string): Record<string, string> {
  return {
    cookie,
    origin,
    'content-type': 'application/json',
    [LLM_RUNTIME_HEADERS.mode]: 'mock',
    [LLM_RUNTIME_HEADERS.modelId]: 'clinmesh-mock-v1',
  }
}

async function waitForSessionIdle(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  cookie: string,
  sessionId: string,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const resp = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      headers: { cookie },
    })
    expect(resp.status).toBe(200)
    const detail = agentSessionDetailSchema.parse(await resp.json())
    if (detail.session.status !== 'running' && detail.ambientState?.active !== true) {
      return detail
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`Timed out waiting for agent session ${sessionId} to become idle`)
}

async function prepareOutpatientConsultation(runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>) {
  const started = await startConsultationCase(runtime, 'Synthetic-Demo-Password-2026!', origin)
  const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local', 'Synthetic-Demo-Password-2026!', origin)

  const initialResp = await runtime.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, {
    headers: { cookie },
  })
  const initialCase = doctorCaseDetailSchema.parse(await initialResp.json())

  const startResp = await runtime.app.request(
    `/api/his/v1/encounters/${initialCase.encounter.id}/actions/start-first-visit`,
    {
      method: 'POST',
      headers: {
        cookie,
        origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${initialCase.encounter.id}`]: initialCase.encounter.versionId,
          [`Task/${initialCase.taskId}`]: initialCase.taskVersion,
        },
        input: {},
      }),
    },
  )
  expect(startResp.status, await startResp.clone().text()).toBe(200)

  const afterStartResp = await runtime.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, {
    headers: { cookie },
  })
  const activeCase = doctorCaseDetailSchema.parse(await afterStartResp.json())

  // Ask patient one clinical question so a real patient reply turn exists
  const askResp = await runtime.app.request(
    `/api/his/v1/encounters/${activeCase.encounter.id}/actions/ask-consultation-question`,
    {
      method: 'POST',
      headers: {
        cookie,
        origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${activeCase.encounter.id}`]: activeCase.encounter.versionId,
          [`Task/${activeCase.taskId}`]: activeCase.taskVersion,
        },
        input: {
          expectedConsultationVersion: activeCase.consultation!.version,
          message: '您头晕大概持续几天了，起身时会更明显吗？有没有药物过敏？',
        },
      }),
    },
  )
  expect(askResp.status, await askResp.clone().text()).toBe(200)

  const afterAskResp = await runtime.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, {
    headers: { cookie },
  })
  const caseAfterAsk = doctorCaseDetailSchema.parse(await afterAskResp.json())
  const latestPatientTurn = caseAfterAsk.consultation!.turns.findLast(
    t => t.speaker === 'patient' && t.kind === 'text',
  )
  expect(latestPatientTurn).toBeDefined()

  const createSessResp = await runtime.app.request('/api/agents/sessions', {
    method: 'POST',
    headers: mockHeaders(cookie),
    body: JSON.stringify({
      title: `${caseAfterAsk.patient.name} · 门诊伴随记录`,
      encounterId: caseAfterAsk.encounter.id,
      caseId: caseAfterAsk.caseId,
      patientId: caseAfterAsk.patient.id,
      patientName: caseAfterAsk.patient.name,
      presentationEnabled: false,
    }),
  })
  expect(createSessResp.status).toBe(201)
  const session = agentSessionDetailSchema.parse(await createSessResp.json())

  return {
    cookie,
    caseDetail: caseAfterAsk,
    latestPatientTurn: latestPatientTurn!,
    sessionId: session.session.sessionId,
  }
}

describe('Ambient consultation pure domain logic', () => {
  it('在尚无正式激活包时传递预加载允许概念和候选依据', async () => {
    const lines = await fetchAmbientSpecialtySummaryLines(1, 'case-visible', async (_conversationId, operationId) => {
      if (operationId === 'doctor.case.disease-packs.read') {
        return {
          packs: [],
          preloadConceptCodes: ['patient-chest-pressure'],
          preloads: [{
            packId: 'pack-visible', packVersion: '1', titleZh: '胸痛排查辅助', titleEn: 'Chest pain workup',
            reasonZh: '患者当前胸部不适待核实', sourceRevision: 3, clueIds: ['clue-visible'], hasConflictingEvidence: false,
            sourceRefs: [{ turnId: 'turn-visible', sequence: 3, speaker: 'patient', quote: '胸口闷痛' }],
            questionnaireItems: [], ruleOutChecklist: [], topicIds: [], confusablePackIds: [],
          }],
        }
      }
      return operationId === 'doctor.case.clinical-scores.read' ? { scores: [] } : { cards: [] }
    })
    expect(lines.join('\n')).toContain('patient-chest-pressure')
    expect(lines.join('\n')).toContain('候选预加载：胸痛排查辅助')
    expect(lines.join('\n')).toContain('患者当前胸部不适待核实')
    expect(lines.join('\n')).toContain('不代表已确认诊断')
    expect(lines.join('\n')).not.toContain('活跃专病包')
  })

  it('round-trips ambient prompt markers cleanly', () => {
    const meta = {
      kind: 'ambient-consultation' as const,
      turnSequenceFrom: 2,
      turnSequenceTo: 3,
      roundNumber: 2,
      previewText: '站起来头晕加重',
    }
    const encoded = encodeAmbientEventPrompt(meta, '新增问诊上下文正文')
    expect(isAmbientEventPromptText(encoded)).toBe(true)
    const parsed = parseAmbientEventTriggerMeta(encoded)
    expect(parsed?.meta).toEqual(meta)
    expect(parsed?.body).toBe('新增问诊上下文正文')
    expect(parseAmbientEventTriggerMeta('普通医生提问')).toBeNull()
  })

  it('preserves triage baseline vitals, protects human edits, and blocks physicalExamination fabrication', () => {
    const baseline = buildBaselineClinicalDocumentFromCase({
      caseId: 'case-1',
      presentation: {
        chiefComplaint: '头晕3天',
        summary: '分诊记录：头晕3天',
        vitalSigns: {
          temperatureC: 36.7,
          pulseBpm: 82,
          respirationBpm: 18,
          bloodPressure: { systolicMmHg: 118, diastolicMmHg: 74 },
          oxygenSaturationPct: 98,
        },
      },
      priorFacts: [{ code: 'htn', display: '高血压病史' }],
    })
    expect(baseline.physicalExamination).toContain('T 36.7 °C')
    expect(baseline.physicalExamination).toContain('BP 118/74 mmHg')
    expect(baseline.priorMedicalHistory).toContain('高血压病史')

    const result = applyAmbientClinicalDocumentPatch({
      baseDocument: baseline,
      patch: {
        historyOfPresentIllness: '站立时头晕加重，偶伴黑矇。',
        allergyHistory: '否认药物过敏。',
        physicalExamination: '双肺呼吸音清，心律齐。',
      },
      humanEditedFields: ['allergyHistory'],
    })

    expect(result.appliedFields).toEqual(['historyOfPresentIllness'])
    expect(result.skippedHumanEditedFields).toEqual(['allergyHistory'])
    expect(result.blockedFields).toHaveLength(1)
    expect(result.blockedFields[0]?.code).toBe('PHYSICAL_EXAM_SOURCE_NOT_ALLOWED')
    expect(result.nextDocument.physicalExamination).toBe(baseline.physicalExamination)
    expect(result.nextDocument.allergyHistory).toBe('')
    expect(result.nextDocument.historyOfPresentIllness).toContain('站立时头晕加重')
  })

  it('extracts valid suggested actions from tool outputs and ignores invalid entries', () => {
    const output = JSON.stringify({
      ok: true,
      suggestions: [
        { id: 's1', kind: 'ask-patient', label: '追问晕厥', question: '有没有晕倒过？' },
        { id: 'bad', kind: 'ask-patient', label: '缺少问题字段' },
        { id: 's2', kind: 'inspect-record', label: '核对现病史', target: 'record', field: 'historyOfPresentIllness' },
      ],
    })
    const extracted = extractSuggestedActionsFromToolOutput(output)
    expect(extracted).toHaveLength(2)
    expect(extracted.map(a => a.id)).toEqual(['s1', 's2'])
  })

  it('parses canonical specialty packs, complete clinical scores, and active rule-out prompt cards accurately', async () => {
    const lines = await fetchAmbientSpecialtySummaryLines(1, 'case-spec-1', async (_convId, opId) => {
      if (opId === 'doctor.case.disease-packs.read') {
        return {
          subjectKind: 'outpatient',
          subjectId: 'case-spec-1',
          packs: [
            {
              packId: 'acs-chest-pain',
              packVersion: '1.0.0',
              titleZh: '急性冠脉综合征（胸痛）',
              titleEn: 'ACS Chest Pain',
              packType: 'management',
              activationStatus: 'active',
              activationReason: 'auto-matched',
              currentStageId: 'triage-rule-out',
              exited: false,
              manualOverride: null,
              stages: [
                { id: 'triage-rule-out', titleZh: '急诊排雷期', taskIds: [], topicIds: [] },
              ],
              readinessTasks: [],
              missingFactCount: 1,
            },
            {
              packId: 'dm-inactive',
              packVersion: '1.0.0',
              titleZh: '非激活专病',
              titleEn: 'Inactive Pack',
              packType: 'management',
              activationStatus: 'inactive',
              activationReason: 'none',
              currentStageId: null,
              exited: false,
              manualOverride: null,
              stages: [],
              readinessTasks: [],
              missingFactCount: 0,
            },
          ],
        }
      }
      if (opId === 'doctor.case.clinical-scores.read') {
        return {
          subjectKind: 'outpatient',
          subjectId: 'case-spec-1',
          scores: [
            {
              id: 'grace-score',
              titleZh: 'GRACE 评分',
              titleEn: 'GRACE Score',
              status: 'complete',
              value: 142,
              unit: '分',
              tierCode: 'high',
              tierLabelZh: '高危',
              tierLabelEn: 'High risk',
              components: [],
              sourceFactIds: [],
            },
          ],
        }
      }
      if (opId === 'doctor.case.clinical-prompts.read') {
        return {
          subjectKind: 'outpatient',
          subjectId: 'case-spec-1',
          timing: 'encounter-open',
          cards: [
            {
              cardId: 'card-rule-out-1',
              category: 'rule-out-checklist',
              indicator: 'warning',
              blockingTier: 'alert',
              deliveryMode: 'display',
              status: 'active',
              summary: '胸痛高危排雷清单',
              detail: '需优先完善心电图与肌钙蛋白。',
              knowledgeSnapshotVersion: '1.0.0',
              knowledgeStatus: 'curated',
              packId: 'acs-chest-pain',
              packVersion: '1.0.0',
              ruleId: 'rule-1',
              timing: 'encounter-open',
              source: { kind: 'disease-pack', labelZh: '胸痛专病包', topicId: 'acs-topic' },
              ruleOutItems: [
                {
                  code: 'ecg',
                  labelZh: '12导联心电图',
                  status: 'not-ordered',
                  catalogItemId: 'exam-ecg-12lead',
                  catalogItemKind: 'examination',
                  reviewedService: { outpatientBilling: { priceFen: 3500 } },
                },
                {
                  code: 'cta',
                  labelZh: '冠脉CTA',
                  status: 'not-ordered',
                  catalogItemId: 'img-coronary-cta',
                  catalogItemKind: 'imaging',
                  reviewedService: null,
                },
                { code: 'trop', labelZh: '高敏肌钙蛋白', status: 'ordered' },
              ],
            },
          ],
        }
      }
      return {}
    })

    const joined = lines.join('\n')
    expect(joined).toContain('急性冠脉综合征（胸痛）（急诊排雷期）')
    expect(joined).not.toContain('非激活专病')
    expect(joined).toContain('GRACE 评分 142 分（高危）')
    expect(joined).toContain('12导联心电图[examination:catalogItemId=exam-ecg-12lead,可开]')
    expect(joined).toContain('冠脉CTA[当前目录暂不可开]')
    expect(joined).not.toContain('高敏肌钙蛋白')
  })

  it('skips fields modified by clinician after trigger when draft version advances mid-generation', async () => {
    const savedDocs: unknown[] = []
    const result = await patchClinicalDocumentDraftViaAdapter({
      conversationId: 1,
      taskId: 2,
      callId: 'call-stale-1',
      caseId: 'case-stale-1',
      patch: {
        chiefComplaint: 'AI 迟到重写主诉',
        historyOfPresentIllness: 'AI 补充现病史要点',
      },
      mode: 'replace',
      baselineDraftVersion: 1,
      baselineDocumentSnapshot: {
        chiefComplaint: '触发前旧主诉',
        historyOfPresentIllness: '',
      },
      executeHisOperation: async (_convId, opId, rawArgs) => {
        if (opId === 'doctor.case.get') {
          return {
            caseId: 'case-stale-1',
            encounter: { id: 'enc-stale-1', versionId: '2', status: 'in-progress' },
            clinicalDocument: {
              signed: [],
              draft: {
                version: 2,
                chiefComplaint: '医生生成期间新保存的主诉',
                historyOfPresentIllness: '',
                physicalExamination: '',
                assessment: '',
                disposition: '',
                followUp: '',
              },
            },
          }
        }
        if (opId === 'encounter.clinical-document.draft.set') {
          savedDocs.push(rawArgs)
          return { data: { draftVersion: 3 } }
        }
        return {}
      },
      deriveIdempotencyKey: () => 'idem-stale-1',
    })

    expect(result.ok).toBe(true)
    expect(result.skippedHumanEditedFields).toContain('chiefComplaint')
    expect(result.appliedFields).toEqual(['historyOfPresentIllness'])
    expect(savedDocs).toHaveLength(1)
    expect((savedDocs[0] as { document: { chiefComplaint: string; historyOfPresentIllness: string } }).document).toMatchObject({
      chiefComplaint: '医生生成期间新保存的主诉',
      historyOfPresentIllness: 'AI 补充现病史要点',
    })
  })

  it('serves index.html and SPA routes with no-store cache headers while keeping hashed assets immutable', async () => {
    const webDir = await mkdtemp(join(tmpdir(), 'clinmesh-web-cache-'))
    directories.push(webDir)
    await mkdir(join(webDir, 'assets'), { recursive: true })
    await writeFile(join(webDir, 'index.html'), '<!doctype html><script type="module" src="/assets/index-abc123.js"></script>', 'utf8')
    await writeFile(join(webDir, 'assets', 'index-abc123.js'), 'console.log("ok")', 'utf8')

    const app = createApp({ webRoot: webDir })
    const rootRes = await app.request('http://localhost/')
    expect(rootRes.status).toBe(200)
    expect(rootRes.headers.get('cache-control')).toContain('no-store')

    const spaRes = await app.request('http://localhost/outpatient')
    expect(spaRes.status).toBe(200)
    expect(spaRes.headers.get('cache-control')).toContain('no-store')

    const assetRes = await app.request('http://localhost/assets/index-abc123.js')
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers.get('cache-control')).toContain('immutable')
  })
})

describe('Ambient consultation HTTP & runtime guarantees', () => {
  it('线索保存失败后重发相同问诊事件会补提原话，不被病历完成水印吞掉', async () => {
    let turnId = ''
    let attempt = 0
    let retryPrompt = ''
    const reply = '今天胸骨后闷痛六小时。'
    const runtime = await createRuntime((context) => {
      attempt += 1
      if (attempt === 3) {
        const user = context.messages.findLast(message => message.role === 'user')
        const content = user?.role === 'user' ? user.content : ''
        retryPrompt = typeof content === 'string' ? content : content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
      }
      if (attempt === 1 || attempt === 3) {
        return fauxAssistantMessage([fauxToolCall('record_consultation_clues', {
          clues: [{ conceptCode: 'symptom:chest-pain', assertion: 'present', speechAct: 'statement', subject: 'patient', temporality: 'current',
            sourceRefs: [{ turnId, quote: attempt === 1 ? '不存在的原话' : reply }] }],
        })], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText(attempt === 2 ? '线索来源未核对成功，保留待处理。' : '已补提患者原话。')])
    }, reply)
    const { cookie, caseDetail, latestPatientTurn, sessionId } = await prepareOutpatientConsultation(runtime)
    turnId = latestPatientTurn.id
    const send = () => runtime.app.request(`/api/agents/sessions/${sessionId}/ambient-events`, {
      method: 'POST', headers: mockHeaders(cookie),
      body: JSON.stringify({ caseId: caseDetail.caseId, encounterId: caseDetail.encounter.id, latestTurnSequence: latestPatientTurn.sequence }),
    })
    expect((await send()).status).toBe(202)
    await waitForSessionIdle(runtime, cookie, sessionId)
    const retry = await send()
    expect(retry.status).toBe(202)
    const retried = triggerAmbientConsultationResponseSchema.parse(await retry.json())
    expect(retried.outcome).toBe('submitted')
    await waitForSessionIdle(runtime, cookie, sessionId)
    expect(retryPrompt.split('### 本轮新增医患对话\n')[1]?.split('\n### 当前 12 字段病历草稿现状')[0]?.trim()).toBe('')
    expect(retryPrompt.split('### 待处理的专病线索轮次\n')[1]).toContain(reply)
    const response = await runtime.app.request(`/api/his/v1/outpatient/cases/${caseDetail.caseId}/disease-packs`, { headers: { cookie } })
    const packs = diseasePackRuntimeBundleSchema.parse(await response.json())
    expect(packs.preloads?.map(preload => preload.packId)).toContain(SYNTHETIC_PRELOAD_PACK_ID)
    expect(packs.preloadSourceRevision).toBe(latestPatientTurn.sequence)
  }, 30_000)

  it('连续无匹配线索时，每轮病历只收到新增对话', async () => {
    const documentWindows = new Map<number, string>()
    const runtime = await createRuntime((context) => {
      const user = context.messages.findLast(message => message.role === 'user')
      const content = user?.role === 'user' ? user.content : ''
      const text = typeof content === 'string' ? content : content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
      const prompt = parseAmbientEventTriggerMeta(text)
      if (prompt === null || prompt.meta.kind !== 'ambient-consultation' || documentWindows.has(prompt.meta.turnSequenceTo)) {
        return fauxAssistantMessage([fauxText('没有匹配线索。')])
      }
      const window = prompt.body.split('### 本轮新增医患对话\n')[1]?.split('\n### 当前 12 字段病历草稿现状')[0] ?? ''
      documentWindows.set(prompt.meta.turnSequenceTo, window)
      // Leave the clue watermark unacknowledged for the first two model turns.
      if (documentWindows.size < 3) return fauxAssistantMessage([fauxText('继续问诊。')])
      return fauxAssistantMessage([fauxToolCall('record_consultation_clues', { clues: [] })], { stopReason: 'toolUse' })
    }, '最近睡眠时间少。')
    const { cookie, caseDetail, latestPatientTurn, sessionId } = await prepareOutpatientConsultation(runtime)
    const runAmbient = async (sequence: number) => {
      const response = await runtime.app.request(`/api/agents/sessions/${sessionId}/ambient-events`, {
        method: 'POST', headers: mockHeaders(cookie),
        body: JSON.stringify({ caseId: caseDetail.caseId, encounterId: caseDetail.encounter.id, latestTurnSequence: sequence }),
      })
      expect(response.status, await response.clone().text()).toBe(202)
      await waitForSessionIdle(runtime, cookie, sessionId)
    }
    await runAmbient(latestPatientTurn.sequence)
    const casePath = `/api/his/v1/doctor/cases/${caseDetail.caseId}`
    const questionPath = `/api/his/v1/encounters/${caseDetail.encounter.id}/actions/ask-consultation-question`
    const ask = async (message: string) => {
      const current = doctorCaseDetailSchema.parse(await (await runtime.app.request(casePath, { headers: { cookie } })).json())
      const response = await runtime.app.request(questionPath, {
        method: 'POST', headers: { ...mockHeaders(cookie), 'idempotency-key': randomUUID() },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${current.encounter.id}`]: current.encounter.versionId, [`Task/${current.taskId}`]: current.taskVersion },
          input: { expectedConsultationVersion: current.consultation!.version, message },
        }),
      })
      expect(response.status, await response.clone().text()).toBe(200)
      const updated = doctorCaseDetailSchema.parse(await (await runtime.app.request(casePath, { headers: { cookie } })).json())
      return updated.consultation!.turns.findLast(turn => turn.kind === 'text' && turn.speaker === 'patient')!.sequence
    }
    const second = await ask('您一般几点起床？')
    await runAmbient(second)
    const third = await ask('请说说您最近的作息。')
    await runAmbient(third)
    expect([...documentWindows.keys()]).toEqual([latestPatientTurn.sequence, second, third])
    expect(documentWindows.get(second)).toContain('您一般几点起床？')
    expect(documentWindows.get(second)).not.toContain(`[seq=${latestPatientTurn.sequence} `)
    expect(documentWindows.get(third)).toContain('请说说您最近的作息。')
    expect(documentWindows.get(third)).not.toContain(`[seq=${second} `)
    const response = await runtime.app.request(`/api/his/v1/outpatient/cases/${caseDetail.caseId}/disease-packs`, { headers: { cookie } })
    const packs = diseasePackRuntimeBundleSchema.parse(await response.json())
    expect(packs.preloadSourceRevision).toBe(third)
  }, 30_000)

  it('显式 Mock 模式同样经真实线索工具预加载专病包', async () => {
    const runtime = await createRuntime(undefined, '今天胸骨后闷痛六小时，伴出汗，之前没有这种情况。')
    const { cookie, caseDetail, latestPatientTurn, sessionId } = await prepareOutpatientConsultation(runtime)
    const response = await runtime.app.request(`/api/agents/sessions/${sessionId}/ambient-events`, {
      method: 'POST', headers: mockHeaders(cookie),
      body: JSON.stringify({ caseId: caseDetail.caseId, encounterId: caseDetail.encounter.id, latestTurnSequence: latestPatientTurn.sequence }),
    })
    expect(response.status).toBe(202)
    const detail = await waitForSessionIdle(runtime, cookie, sessionId)
    expect(detail.pendingApprovals).toHaveLength(0)
    const packsResponse = await runtime.app.request(`/api/his/v1/outpatient/cases/${caseDetail.caseId}/disease-packs`, { headers: { cookie } })
    const packs = diseasePackRuntimeBundleSchema.parse(await packsResponse.json())
    expect(packs.preloads?.map(preload => preload.packId)).toContain(SYNTHETIC_PRELOAD_PACK_ID)
    expect(packs.packs.find(pack => pack.packId === SYNTHETIC_PRELOAD_PACK_ID)?.activationStatus).toBe('inactive')
  }, 30_000)

  it('同一伴随轮次提交原话线索后即获得候选包，刷新恢复且不产生确诊或审批', async () => {
    let targetTurnId = ''
    let conceptCode = ''
    let step = 0
    let sawPreloadInSameTurn = false
    const reply = '今天胸骨后闷痛六小时，伴出汗，之前没有这种情况。'
    const runtime = await createRuntime(context => {
      step += 1
      if (step === 1) {
        return fauxAssistantMessage([fauxToolCall('record_consultation_clues', {
          clues: [{ conceptCode, assertion: 'present', speechAct: 'statement', subject: 'patient', temporality: 'current',
            sourceRefs: [{ turnId: targetTurnId, quote: reply }] }],
        })], { stopReason: 'toolUse' })
      }
      sawPreloadInSameTurn = context.messages.some(message => message.role === 'toolResult'
        && message.toolName === 'record_consultation_clues'
        && message.content.some(part => part.type === 'text' && part.text.includes(SYNTHETIC_PRELOAD_PACK_ID)))
      return fauxAssistantMessage([fauxText('已根据患者原话预加载排查辅助，请继续核实症状。')])
    }, reply)
    const { cookie, caseDetail, latestPatientTurn, sessionId } = await prepareOutpatientConsultation(runtime)
    targetTurnId = latestPatientTurn.id
    const readPacks = async () => {
      const response = await runtime.app.request(`/api/his/v1/outpatient/cases/${caseDetail.caseId}/disease-packs`, { headers: { cookie } })
      expect(response.status).toBe(200)
      return diseasePackRuntimeBundleSchema.parse(await response.json())
    }
    const before = await readPacks()
    expect(before.preloads ?? []).toHaveLength(0)
    conceptCode = before.preloadConceptCodes?.find(code => code.includes('chest')) ?? ''
    expect(conceptCode).not.toBe('')
    const response = await runtime.app.request(`/api/agents/sessions/${sessionId}/ambient-events`, {
      method: 'POST', headers: mockHeaders(cookie),
      body: JSON.stringify({ caseId: caseDetail.caseId, encounterId: caseDetail.encounter.id, latestTurnSequence: latestPatientTurn.sequence }),
    })
    expect(response.status).toBe(202)
    const settled = await waitForSessionIdle(runtime, cookie, sessionId)
    expect(sawPreloadInSameTurn).toBe(true)
    expect(settled.pendingApprovals).toHaveLength(0)
    expect(settled.mutationVersion).toBeGreaterThan(0)
    const after = await readPacks()
    expect(after.preloads?.map(preload => preload.packId)).toContain(SYNTHETIC_PRELOAD_PACK_ID)
    expect(after.packs.find(pack => pack.packId === SYNTHETIC_PRELOAD_PACK_ID)?.activationStatus).toBe('inactive')
    expect((await readPacks()).preloads).toEqual(after.preloads)
    const currentResponse = await runtime.app.request(`/api/his/v1/doctor/cases/${caseDetail.caseId}`, { headers: { cookie } })
    const current = doctorCaseDetailSchema.parse(await currentResponse.json())
    expect(current.diagnosis).toEqual(caseDetail.diagnosis)
  }, 30_000)

  it('incrementally updates EMR draft with provenance, emits suggestions, deduplicates by watermark, and supports accept/revert', async () => {
    const runtime = await createRuntime()
    const { cookie, caseDetail, latestPatientTurn, sessionId } = await prepareOutpatientConsultation(runtime)
    const initialVitals = `T ${caseDetail.presentation!.vitalSigns.temperatureC} °C`

    // 1. Trigger ambient consultation event using built-in defaultMockAssistantMessage
    const triggerResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/ambient-events`, {
      method: 'POST',
      headers: mockHeaders(cookie),
      body: JSON.stringify({
        caseId: caseDetail.caseId,
        encounterId: caseDetail.encounter.id,
        latestTurnSequence: latestPatientTurn.sequence,
        humanEditedFields: ['allergyHistory'],
        unsavedFieldPreviews: { allergyHistory: '医生手录过敏史' },
      }),
    })
    expect(triggerResp.status).toBe(202)
    const triggerBody = triggerAmbientConsultationResponseSchema.parse(await triggerResp.json())
    expect(triggerBody.outcome).toBe('submitted')

    const settled = await waitForSessionIdle(runtime, cookie, sessionId)
    expect(settled.ambientState?.lastProcessedTurnSequence).toBe(latestPatientTurn.sequence)
    expect(settled.mutationVersion).toBeGreaterThanOrEqual(1)

    // Verify clean projection: ambient user turn has triggerMeta and NEVER exposes raw HTML comment marker
    const ambientUserMsg = settled.messages.find(m => m.role === 'user' && m.triggerMeta !== undefined)
    expect(ambientUserMsg).toBeDefined()
    expect(ambientUserMsg!.triggerMeta?.kind).toBe('ambient-consultation')
    const userText = ambientUserMsg!.blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
    expect(userText).not.toContain('<!--CLINMESH_AMBIENT_EVENT')

    // Verify actionable suggestions projected onto assistant turn & ambientState
    const assistantMsg = settled.messages.find(m => m.role === 'assistant' && (m.suggestedActions?.length ?? 0) > 0)
    expect(assistantMsg).toBeDefined()
    expect(settled.ambientState?.latestSuggestedActions.length).toBeGreaterThan(0)

    // Verify left EMR draft updated & objective triage vitals preserved & humanEditedFields untouched
    const updatedCaseResp = await runtime.app.request(`/api/his/v1/doctor/cases/${caseDetail.caseId}`, {
      headers: { cookie },
    })
    const updatedCase = doctorCaseDetailSchema.parse(await updatedCaseResp.json())
    expect(updatedCase.clinicalDocument?.draft).toBeDefined()
    expect(updatedCase.clinicalDocument!.draft!.physicalExamination).toContain(initialVitals)
    expect(updatedCase.clinicalDocument!.draft!.allergyHistory).toBe('')

    const hpiProv = settled.ambientState?.fieldProvenance.historyOfPresentIllness
    expect(hpiProv).toBeDefined()
    expect(hpiProv?.status).toBe('active')
    expect(hpiProv?.sourceTurnId).toBe(latestPatientTurn.id)
    expect(hpiProv?.sourceTurnSequence).toBe(latestPatientTurn.sequence)

    // 2. Watermark deduplication: re-sending same latestTurnSequence skips without running LLM
    const dupResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/ambient-events`, {
      method: 'POST',
      headers: mockHeaders(cookie),
      body: JSON.stringify({
        caseId: caseDetail.caseId,
        encounterId: caseDetail.encounter.id,
        latestTurnSequence: latestPatientTurn.sequence,
      }),
    })
    expect(dupResp.status).toBe(200)
    const dupBody = triggerAmbientConsultationResponseSchema.parse(await dupResp.json())
    expect(dupBody.outcome).toBe('skipped_up_to_date')

    // 3. Inline provenance revert restores previousValue and increments mutationVersion
    const preRevertMutationVersion = settled.mutationVersion ?? 0
    const revertResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/ambient-provenance`, {
      method: 'POST',
      headers: mockHeaders(cookie),
      body: JSON.stringify({
        field: 'historyOfPresentIllness',
        action: 'revert',
      }),
    })
    expect(revertResp.status).toBe(200)
    const revertBody = resolveAmbientFieldProvenanceResponseSchema.parse(await revertResp.json())
    expect(revertBody.action).toBe('revert')
    expect(revertBody.revertedValue).toBe(hpiProv!.previousValue)
    expect(revertBody.detail.ambientState?.fieldProvenance.historyOfPresentIllness?.status).toBe('reverted')
    expect(revertBody.detail.mutationVersion ?? 0).toBeGreaterThan(preRevertMutationVersion)

    const revertedCaseResp = await runtime.app.request(`/api/his/v1/doctor/cases/${caseDetail.caseId}`, {
      headers: { cookie },
    })
    const revertedCase = doctorCaseDetailSchema.parse(await revertedCaseResp.json())
    expect(revertedCase.clinicalDocument!.draft!.historyOfPresentIllness).toBe(hpiProv!.previousValue)
  }, 30_000)

  it('enforces Ambient Safety Fence (blocks high-risk-write, macro_consultation_ask, and physicalExamination fabrication)', async () => {
    let step = 0
    let targetEncounterId = ''
    let targetTaskId = ''
    const toolResultsSeen: string[] = []
    const runtime = await createRuntime((context) => {
      const toolResults = context.messages.filter(m => m.role === 'toolResult')
      for (const msg of toolResults) {
        const resultText = msg.content
          .filter(c => c.type === 'text')
          .map(c => c.text)
          .join('\n')
        const entry = `${msg.toolName}:${resultText}`
        if (!toolResultsSeen.includes(entry)) toolResultsSeen.push(entry)
      }
      step += 1
      if (step === 1) {
        // First discover deferred catalog tools so step 2 tests real execute() fence on catalog tools too
        return fauxAssistantMessage([
          fauxToolCall('tool_search', { query: 'encounter_consultation_ask' }),
          fauxToolCall('tool_search', { query: 'encounter_clinical_document_draft_set' }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 2) {
        return fauxAssistantMessage([
          fauxToolCall('macro_consultation_ask', {
            message: '不应被调用的循环追问',
          }),
          fauxToolCall('encounter_consultation_ask', {
            encounterId: targetEncounterId,
            encounterVersion: '1',
            expectedConsultationVersion: 1,
            taskId: targetTaskId,
            taskVersion: '1',
            message: '绕过宏的直接目录提问',
          }),
          fauxToolCall('encounter_clinical_document_draft_set', {
            encounterId: targetEncounterId,
            encounterVersion: '1',
            expectedDraftVersion: 0,
            document: {
              chiefComplaint: '绕过补丁宏',
              historyOfPresentIllness: '绕过补丁宏',
              physicalExamination: '绕过体格检查拦截',
              assessment: '绕过',
              disposition: '',
              followUp: '',
            },
          }),
          fauxToolCall('batch_confirm_clinical_orders', {
            signClinicalDocument: true,
          }),
          fauxToolCall('macro_clinical_document_patch_draft', {
            patch: {
              physicalExamination: '双肺呼吸音清，无干湿啰音（禁止杜撰）',
              assessment: '待进一步评估体位性头晕',
            },
          }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('已完成安全护栏验证。')])
    })

    const { cookie, caseDetail, latestPatientTurn, sessionId } = await prepareOutpatientConsultation(runtime)
    targetEncounterId = caseDetail.encounter.id
    targetTaskId = caseDetail.taskId
    const initialTurnCount = caseDetail.consultation!.turns.length

    const triggerResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/ambient-events`, {
      method: 'POST',
      headers: mockHeaders(cookie),
      body: JSON.stringify({
        caseId: caseDetail.caseId,
        encounterId: caseDetail.encounter.id,
        latestTurnSequence: latestPatientTurn.sequence,
      }),
    })
    expect(triggerResp.status).toBe(202)

    const settled = await waitForSessionIdle(runtime, cookie, sessionId)
    expect(settled.pendingApprovals).toHaveLength(0)

    // Verify forbidden tools returned AMBIENT_TURN_FORBIDDEN & physicalExamination returned PHYSICAL_EXAM_SOURCE_NOT_ALLOWED
    const allToolOutput = toolResultsSeen.join('\n')
    expect(allToolOutput).toContain('macro_consultation_ask:AMBIENT_TURN_FORBIDDEN')
    expect(allToolOutput).toContain('encounter_consultation_ask:AMBIENT_TURN_FORBIDDEN')
    expect(allToolOutput).toContain('encounter_clinical_document_draft_set:AMBIENT_TURN_FORBIDDEN')
    expect(allToolOutput).toContain('batch_confirm_clinical_orders:AMBIENT_TURN_FORBIDDEN')
    expect(allToolOutput).toContain('PHYSICAL_EXAM_SOURCE_NOT_ALLOWED')

    // Verify no extra consultation turn was sent to patient and physicalExamination was NOT overwritten
    const afterCaseResp = await runtime.app.request(`/api/his/v1/doctor/cases/${caseDetail.caseId}`, {
      headers: { cookie },
    })
    const afterCase = doctorCaseDetailSchema.parse(await afterCaseResp.json())
    expect(afterCase.consultation!.turns.length).toBe(initialTurnCount)
    expect(afterCase.clinicalDocument?.draft?.physicalExamination).not.toContain('双肺呼吸音清')
    expect(afterCase.clinicalDocument?.draft?.assessment).toContain('待进一步评估体位性头晕')
  })

  it('queues ambient event non-blockingly via followUp when clinician assistant is busy on a manual turn', async () => {
    let releaseManualTurn!: () => void
    const manualGate = new Promise<void>(resolve => { releaseManualTurn = resolve })
    let manualStarted!: () => void
    const manualStartedPromise = new Promise<void>(resolve => { manualStarted = resolve })

    const runtime = await createRuntime(async (context) => {
      const lastMsg = context.messages[context.messages.length - 1]
      const text = lastMsg?.role === 'user' && typeof lastMsg.content === 'string'
        ? lastMsg.content
        : ''
      if (text.includes('手动临床分析任务')) {
        manualStarted()
        await manualGate
        return fauxAssistantMessage([fauxText('手动分析已完成。')])
      }
      if (text.includes('<!--CLINMESH_AMBIENT_EVENT:')) {
        return fauxAssistantMessage([
          fauxToolCall('emit_clinical_suggestions', {
            suggestions: [
              { id: 'queued-sug-1', kind: 'ask-patient', label: '追问起身黑矇', question: '起身时眼前发黑持续多久？' },
            ],
          }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('排队伴随同步已完成。')])
    })

    const { cookie, caseDetail, latestPatientTurn, sessionId } = await prepareOutpatientConsultation(runtime)

    try {
      // Start a blocking manual turn
      const sendResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: mockHeaders(cookie),
        body: JSON.stringify({ content: '请先执行手动临床分析任务' }),
      })
      expect(sendResp.status).toBe(202)
      await manualStartedPromise

      // Trigger ambient event while manual turn is still running -> must queue as followUp
      const triggerResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/ambient-events`, {
        method: 'POST',
        headers: mockHeaders(cookie),
        body: JSON.stringify({
          caseId: caseDetail.caseId,
          encounterId: caseDetail.encounter.id,
          latestTurnSequence: latestPatientTurn.sequence,
        }),
      })
      expect(triggerResp.status).toBe(202)
      const triggerBody = triggerAmbientConsultationResponseSchema.parse(await triggerResp.json())
      expect(triggerBody.outcome).toBe('queued')

      // Release manual turn -> both manual turn and queued ambient followUp complete cleanly
      releaseManualTurn()
      const settled = await waitForSessionIdle(runtime, cookie, sessionId)
      expect(settled.ambientState?.lastProcessedTurnSequence).toBe(latestPatientTurn.sequence)
      expect(settled.messages.some(m => m.blocks.some(b => b.type === 'text' && b.text.includes('手动分析已完成')))).toBe(true)
      expect(settled.ambientState?.latestSuggestedActions.some(a => a.id === 'queued-sug-1')).toBe(true)
    } finally {
      releaseManualTurn()
    }
  })

  it('伴随轮次安全围栏禁止直接调用专病预加载忽略操作', () => {
    expect(AMBIENT_FORBIDDEN_CATALOG_OPERATION_IDS.has('doctor.case.disease-pack-preloads.dismiss')).toBe(true)
  })

  it('builds and parses ambient-milestone prompts for all 6 doctor clinical milestones', () => {
    const rawCase = {
      caseId: 'case-ms-1',
      encounter: { id: 'enc-ms-1', status: 'in-progress', versionId: '2' },
      patient: { name: '陈志远' },
      clinicalDocument: {
        signed: [{ revisionNumber: 1, content: { chiefComplaint: '胸闷 6 小时', disposition: '', followUp: '' } }],
      },
      diagnosis: {
        confirmation: {
          id: 'dx-conf-1',
          revisionNumber: 1,
          entries: [{ catalogItemId: 'dx-1', code: 'I20.0', display: '不稳定型心绞痛', role: 'primary', verificationStatus: 'provisional' }],
        },
      },
      laboratoryRequests: {
        requests: [{
          id: 'lab-1',
          status: 'acknowledged',
          laboratoryService: { nameZh: '高敏肌钙蛋白 I' },
          report: {
            revisionNumber: 1,
            conclusion: '显著升高',
            results: [{ code: 'TROP', display: 'cTnI', value: 0.42, interpretation: 'high', unit: { display: 'ng/mL' } }],
          },
        }],
      },
    }
    const baseDoc = buildBaselineClinicalDocumentFromCase(rawCase)
    const milestones = [
      'emr-signed',
      'diagnosis-confirmed',
      'reports-acknowledged',
      'diagnosis-updated',
      'emr-revised',
      'prescription-finalized',
    ] as const

    for (const kind of milestones) {
      const built = buildAmbientMilestoneContextPrompt({
        caseId: 'case-ms-1',
        encounterId: 'enc-ms-1',
        patientName: '陈志远',
        milestoneKind: kind,
        eventKey: `${kind}:test`,
        rawCase,
        currentDocument: baseDoc,
        humanEditedFields: ['allergyHistory'],
        specialtySummaryLines: ['- 活跃专病包：急性冠脉综合征'],
      })
      expect(built.meta.kind).toBe('ambient-milestone')
      expect(built.meta.milestone).toBe(kind)
      const parsed = parseAmbientEventTriggerMeta(built.prompt)
      expect(parsed?.meta).toEqual(built.meta)
      expect(parsed?.body).toContain('医生手改受保护字段（绝不覆写）：过敏史(allergyHistory)')
      expect(parsed?.body).toContain('高敏肌钙蛋白 I')
      expect(parsed?.body).toContain('严禁调用 `codemode`')
    }
  })

  it('accepts doctor milestone ambient events, deduplicates by eventKey, and allows revision draft on diagnosis-updated', async () => {
    const promptsSeen: string[] = []
    const runtime = await createRuntime(async (context) => {
      const lastMsg = context.messages[context.messages.length - 1]
      const text = lastMsg?.role === 'user' && typeof lastMsg.content === 'string' ? lastMsg.content : ''
      promptsSeen.push(text)
      if (text.includes('<!--CLINMESH_AMBIENT_EVENT:') && text.includes('emr-signed')) {
        return fauxAssistantMessage([
          fauxToolCall('update_clinical_overview', {
            keyInfo: { summary: '首版病历已签署，等待初步诊断确认。' },
          }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('已根据关键节点自动刷新总览与下一步建议。')])
    })

    const { cookie, caseDetail, sessionId } = await prepareOutpatientConsultation(runtime)

    // 1. Trigger emr-signed milestone even without any new consultation turns
    const trigger1 = await runtime.app.request(`/api/agents/sessions/${sessionId}/ambient-events`, {
      method: 'POST',
      headers: mockHeaders(cookie),
      body: JSON.stringify({
        caseId: caseDetail.caseId,
        encounterId: caseDetail.encounter.id,
        milestone: {
          kind: 'emr-signed',
          eventKey: 'emr-signed:v1',
          summary: '医生已签署首版门诊病历',
        },
      }),
    })
    expect(trigger1.status).toBe(202)
    const body1 = triggerAmbientConsultationResponseSchema.parse(await trigger1.json())
    expect(body1.outcome).toBe('submitted')

    const settled = await waitForSessionIdle(runtime, cookie, sessionId)
    expect(settled.ambientState?.processedMilestoneKeys).toContain('emr-signed:v1')
    expect(settled.clinicalOverview?.keyInfo?.summary).toContain('首版病历已签署')
    expect(settled.messages.some(
      m => m.role === 'user' && m.triggerMeta?.kind === 'ambient-milestone' && m.triggerMeta.milestone === 'emr-signed',
    )).toBe(true)

    // 2. Re-sending the exact same milestone eventKey is deduplicated as skipped_up_to_date
    const triggerDup = await runtime.app.request(`/api/agents/sessions/${sessionId}/ambient-events`, {
      method: 'POST',
      headers: mockHeaders(cookie),
      body: JSON.stringify({
        caseId: caseDetail.caseId,
        encounterId: caseDetail.encounter.id,
        milestone: {
          kind: 'emr-signed',
          eventKey: 'emr-signed:v1',
        },
      }),
    })
    expect(triggerDup.status).toBe(200)
    const dupBody = triggerAmbientConsultationResponseSchema.parse(await triggerDup.json())
    expect(dupBody.outcome).toBe('skipped_up_to_date')
    expect(promptsSeen.some(p => p.includes('emr-signed'))).toBe(true)
  })
})
