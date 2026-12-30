import { afterEach, describe, expect, it } from 'vitest'
import type { ProposeDraftEntryInput } from '@clinmesh/contracts/clinical-proposal'
import { ChatCompletionsError } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { applyMigrations, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import {
  AmbientTriggerService,
  type AmbientTriggerServiceOptions,
} from '../src/modules/agent-runtime/application/ambient-trigger-service.ts'
import { isDependentOrCorrectionTurn, type ConsultationFactsCollectionResult } from '../src/modules/agent-runtime/domain/ambient-reliability.ts'
import { AmbientRunRepository } from '../src/modules/agent-runtime/infra/ambient-run-repository.ts'
import { ChangesetProjectionService } from '../src/modules/clinical-proposal/application/changeset-projection.ts'

const SCOPE = { workspaceId: 'ws', epoch: 'ep' }
const CASE_ID = 'case-1'
const KEY = `ws::ep::${CASE_ID}`
const doctor = {
  actorId: 'doc-1', actorKind: 'human' as const, ...SCOPE,
  scenarioRunId: 'sr', roleCode: 'outpatient-doctor', practitionerId: 'pr-1', practitionerRoleId: 'role-1',
}

type CollectOptions = NonNullable<Parameters<AmbientTriggerServiceOptions['collectFacts']>[4]>
type JsonProvider = NonNullable<AmbientTriggerServiceOptions['modelExecution']['rawChatCompletions']>
type CompleteJsonInput = Parameters<JsonProvider['completeJson']>[0]

function factResult(patch: Partial<ConsultationFactsCollectionResult> = {}): ConsultationFactsCollectionResult {
  return {
    totalTurns: 1, completedTurns: 1, pendingTurns: 0, failedTurns: 0,
    failedTurnIndices: [], extractedTurnIds: ['t-1'], failedInThisRun: [], telemetry: [], latestFactVersion: 1,
    turnProgress: { completed: 1, total: 1, pending: 0, failed: 0 },
    ...patch,
  }
}

const failedTurn = factResult({
  completedTurns: 0, failedTurns: 1, failedTurnIndices: [1], extractedTurnIds: [],
  failedInThisRun: [{ turnId: 't-1', turnIndex: 1, code: 'AI_TIMEOUT', summary: '模型响应超时' }],
  turnProgress: { completed: 0, total: 1, pending: 0, failed: 1, failedTurnIndices: [1] },
})

describe('后台病历整理调度与分批起草', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.() })

  function harness() {
    const db = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 5000 })
    cleanups.push(() => db.close())
    applyMigrations(db)
    const runs = new AmbientRunRepository(db)
    const state = {
      caseStatus: 'in-progress',
      factVersion: 1,
      hasDraftOrder: false,
      speechCount: 0,
      segments: [] as Array<{ text: string; speaker: 'doctor' | 'patient' | 'other' | null; examLane?: boolean }>,
      factSubject: 'self' as 'self' | 'mother',
      factQuote: '活动后胸闷',
      factConcept: 'symptom.chest-discomfort',
      pendingNoteDrafts: [] as Array<{ fieldPath: string; value: string; stale?: boolean; turnId?: string }>,
      model: 'gpt-5-mini',
      aiTimeoutMs: undefined as number | undefined,
    }
    const passes: Array<{ manual: boolean; targetTurnId: string | undefined }> = []
    const drafts: CompleteJsonInput[] = []
    const proposed: string[][] = []
    const proposedEntries: ProposeDraftEntryInput[] = []
    const hooks: {
      collect: (pass: number, signal: AbortSignal) => Promise<ConsultationFactsCollectionResult> | ConsultationFactsCollectionResult
      draft: (call: number, input: CompleteJsonInput) => Promise<unknown> | unknown
    } = {
      collect: () => factResult(),
      draft: () => ({ summaryZh: '核对完毕', proposals: [] }),
    }
    const service = new AmbientTriggerService({
      runs,
      readVisitFacts: () => ({
        version: state.factVersion, clues: [],
        facts: [{
          factId: '00000000-0000-4000-8000-000000000001', version: 1, subject: state.factSubject,
          concept: state.factConcept, status: 'present', q: {}, time: null, revisions: [],
          sources: [{ kind: 'patient', sessionId: CASE_ID, turn: 1, quote: state.factQuote }],
        }],
      }),
      executeAmbientTurn: async input => input.invoke(),
      collectFacts: async (_actor, _caseId, _detail, signal, options?: CollectOptions) => {
        passes.push({ manual: options?.isManualRetry === true, targetTurnId: options?.targetTurnId })
        return hooks.collect(passes.length, signal)
      },
      modelExecution: {
        consultationModel: 'bound-in-test',
        get aiTimeoutMs() { return state.aiTimeoutMs },
        bindModel: async () => state.model,
        hasPendingModelTaskStep: () => false,
        hasPendingModelReplyWait: () => false,
        deferOnError: () => undefined,
        createMeteringUnavailableError: () => new Error('MODEL_METERING_UNAVAILABLE'),
        isOutcomeUnknown: () => false,
        usageControlFailure: () => undefined,
        rawChatCompletions: {
          supportsUsageAccounting: true,
          async completeJson(input: CompleteJsonInput) {
            drafts.push(input)
            return { model: input.model, content: JSON.stringify(await hooks.draft(drafts.length, input)) }
          },
        },
      } as never,
      resolveOutpatient: () => ({
        doctorCaseDetail: () => ({
          caseId: CASE_ID, status: state.caseStatus,
          patient: { id: 'pat-1', name: '合成', gender: 'female', birthDate: '1990-01-01' },
          encounter: { id: 'enc-1', status: state.caseStatus === 'completed' ? 'completed' : 'in-progress', versionId: '1' },
          consultation: { version: 1, turns: [] },
        }),
      } as never),
      resolveClinicalProposal: () => ({
        readChangeset: () => ({
          subjectKind: 'outpatient', subjectId: CASE_ID,
          changeset: state.hasDraftOrder
            ? {
                rev: 1, lastPreviewRev: null, lastPreviewAt: null,
                groups: [{
                  groupKind: 'diagnosis-set', status: 'draft', agentDrafts: [],
                  payload: { items: [{ code: 'I20.9', display: '心绞痛' }] },
                }],
              }
            : state.pendingNoteDrafts.length > 0
              ? {
                  rev: 1, lastPreviewRev: null, lastPreviewAt: null,
                  groups: [{
                    groupKind: 'clinical-note', status: 'draft', payload: {},
                    agentDrafts: state.pendingNoteDrafts.map((draft, index) => ({
                      draftId: `old-${index}`, turnId: 'ambient-trigger:earlier', stale: false, rationale: '依据：「较早原话」· 第 1 版｜自述',
                      sourceReferences: [{ reference: 'AmbientScribeSegment/amb-0.1', versionId: '1' }], ...draft,
                    })),
                  }],
                }
              : null,
        }),
        propose: ({ body }: { body: { proposals: Array<{ entries: ProposeDraftEntryInput[] }> } }) => {
          proposedEntries.push(...body.proposals[0]!.entries)
          const agentDrafts = body.proposals[0]!.entries.map((entry, index) => ({ draftId: `d-${index}`, fieldPath: entry.fieldPath }))
          proposed.push(agentDrafts.map(item => item.fieldPath))
          return {
            data: {
              appliedDraftIds: agentDrafts.map(item => item.draftId),
              precheckByGroup: {},
              changeset: { groups: [{ groupKind: 'clinical-note', status: 'draft', agentDrafts }] },
            },
          }
        },
      } as never),
      resolveClinicalEvidence: () => undefined,
      resolveCds: () => undefined,
      resolveVoice: () => ({
        readAmbientScribe: () => ({
          session: null,
          segments: state.segments.length > 0
            ? state.segments.map((segment, seq) => ({
                examLane: false, ...segment, sessionId: 'amb-1', seq, streamId: 's1', finalized: true,
                timing: { status: 'known', startMs: seq * 100, endMs: seq * 100 + 50 },
              }))
            : Array.from({ length: state.speechCount }, (_, seq) => ({
                sessionId: 'amb-1', seq, streamId: 's1', finalized: true, examLane: false,
                speaker: 'patient', text: `第 ${seq + 1} 段听写原话`, timing: { status: 'unknown' },
              })),
        }),
      } as never),
    })
    const idle = () => service.waitForIdle(SCOPE, CASE_ID)
    return { service, runs, state, passes, drafts, proposed, proposedEntries, hooks, idle, latest: () => runs.list(KEY)[0]! }
  }

  const speechProposal = (value: string, sourceQuote: string) => ({
    summaryZh: '已整理',
    proposals: [{ field: 'presentIllness', value, rationale: '患者自述', sourceQuote, sourceKind: 'consultation' }],
  })

  it('提取期间连续到达 5 条回答时逐条收集，最后一条也不丢', async () => {
    const h = harness()
    h.hooks.collect = pass => {
      if (pass <= 5) h.service.schedule(doctor, CASE_ID, 'consultation-answer')
      return factResult()
    }
    h.service.schedule(doctor, CASE_ID, 'consultation-answer')
    await h.idle()
    expect(h.passes).toHaveLength(6)
    expect(h.drafts).toHaveLength(1)
  })

  it('合并等待期间病例完诊时运行写入终态，不残留 running', async () => {
    const h = harness()
    h.hooks.collect = () => {
      h.service.schedule(doctor, CASE_ID, 'consultation-answer')
      h.state.caseStatus = 'completed'
      return factResult()
    }
    h.service.schedule(doctor, CASE_ID, 'consultation-answer')
    await h.idle()
    expect(h.latest()).toMatchObject({ status: 'completed', stage: 'done', outcome: 'no-changes', canRetry: false })
    expect(h.drafts).toHaveLength(0)
  })

  it('自动整理期间点击的单轮重试不被后到事件覆盖，且只有该次收集按手动执行', async () => {
    const h = harness()
    h.state.hasDraftOrder = true
    h.hooks.collect = pass => {
      if (pass === 1) h.service.retry(doctor, CASE_ID, { turnId: 't-1' })
      if (pass === 2) {
        h.service.retry(doctor, CASE_ID, { turnId: 't-2' })
        h.service.schedule(doctor, CASE_ID, 'consultation-answer')
      }
      if (pass === 3) h.service.schedule(doctor, CASE_ID, 'consultation-answer')
      return factResult()
    }
    h.hooks.draft = () => speechProposal('活动后胸闷。', '活动后胸闷')
    h.service.schedule(doctor, CASE_ID, 'consultation-answer')
    await h.idle()
    expect(h.passes).toEqual([
      { manual: false, targetTurnId: undefined },
      { manual: true, targetTurnId: 't-1' },
      { manual: true, targetTurnId: undefined },
      { manual: false, targetTurnId: undefined },
    ])
    // 医生明确要求重试，未签医嘱草稿不再拦截本次写入。
    expect(h.latest().status).toBe('needs-review')
  })

  it('起草中的报告整理被新回答替代后，回答提取失败也不丢报告起草', async () => {
    const h = harness()
    h.hooks.collect = pass => (pass === 1 ? factResult() : failedTurn)
    h.hooks.draft = call => {
      if (call === 1) {
        h.service.schedule(doctor, CASE_ID, 'consultation-answer')
        throw new ChatCompletionsError('AI_TIMEOUT', 'cancelled', { cancelled: true, abortReason: 'superseded' })
      }
      return { summaryZh: '核对完毕', proposals: [] }
    }
    h.service.schedule(doctor, CASE_ID, 'report-published')
    await h.idle()
    expect(h.drafts).toHaveLength(2)
    expect(h.latest().status).toBe('completed')
  })

  it('起草期间点击单轮重试只重试该轮，不扩大为全部失败轮次', async () => {
    const h = harness()
    h.hooks.draft = call => {
      if (call === 1) {
        h.service.retry(doctor, CASE_ID, { turnId: 't-2' })
        throw new ChatCompletionsError('AI_TIMEOUT', 'cancelled', { cancelled: true, abortReason: 'superseded' })
      }
      return { summaryZh: '核对完毕', proposals: [] }
    }
    h.service.schedule(doctor, CASE_ID, 'consultation-answer')
    await h.idle()
    expect(h.passes.at(-1)).toEqual({ manual: true, targetTurnId: 't-2' })
  })

  it('提取中暂停后恢复会补跑被打断的整理，并保留手动意图', async () => {
    for (const manual of [false, true]) {
      const h = harness()
      h.hooks.collect = (pass, signal) => pass > 1 ? factResult() : new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new ChatCompletionsError('AI_TIMEOUT', 'paused', { cancelled: true, abortReason: 'paused' })))
      })
      if (manual) h.service.retry(doctor, CASE_ID)
      else h.service.schedule(doctor, CASE_ID, 'consultation-answer')
      await Promise.resolve()
      h.service.setPaused(doctor, CASE_ID, true)
      await h.idle()
      expect(h.passes).toHaveLength(1)
      h.service.setPaused(doctor, CASE_ID, false)
      await h.idle()
      expect(h.passes.map(item => item.manual)).toEqual([manual, manual])
      expect(h.drafts).toHaveLength(1)
    }
  })

  it('本轮提取失败时，已提取但尚未起草的事实仍进入草稿；没有新事实则直接失败', async () => {
    const h = harness()
    h.hooks.collect = () => failedTurn
    h.service.schedule(doctor, CASE_ID, 'consultation-answer')
    await h.idle()
    expect(h.drafts).toHaveLength(1)
    expect(h.latest()).toMatchObject({ status: 'completed', inputFactVersion: 1, turnProgress: { failed: 1 } })

    h.service.schedule(doctor, CASE_ID, 'consultation-answer')
    await h.idle()
    expect(h.drafts).toHaveLength(1)
    expect(h.latest()).toMatchObject({ status: 'failed', errorCode: 'AI_TIMEOUT' })
  })

  it('识别常见口语更正，独立陈述不误判', () => {
    for (const text of [
      '不是三天，是三周。', '不对，是三天前开始的。', '错了，是左边。', '应该是上个月开始的。', '改成五年吧。', '说错了，是三周。',
    ]) expect(isDependentOrCorrectionTurn(text), text).toBe(true)
    for (const text of ['我有高血压十年了。', '没有不舒服，晚上睡得还可以。', '不是很疼。', '有点不对劲，胸口发紧。']) {
      expect(isDependentOrCorrectionTurn(text), text).toBe(false)
    }
  })

  it('后续批次超时保留已完成批次的草稿，并披露未覆盖范围', async () => {
    const h = harness()
    h.state.speechCount = 45
    h.hooks.draft = call => {
      if (call === 2) throw new ChatCompletionsError('AI_TIMEOUT', 'timeout', { abortReason: 'timeout' })
      return speechProposal('患者自述。', '第 45 段听写原话')
    }
    h.service.schedule(doctor, CASE_ID, 'ambient-scribe')
    await h.idle()
    expect(h.drafts).toHaveLength(2)
    expect(h.proposed).toEqual([['clinicalNote.presentIllness']])
    expect(h.latest()).toMatchObject({
      status: 'needs-review',
      outcome: 'partial-applied',
      coverage: { batchesRun: 1, speechSegmentsIncluded: 20, totalSpeechSegments: 45, truncated: true },
    })
    expect(h.latest().summary).toContain('第 2/3 批')
  })

  it('多批补充同一字段时在前批内容上续写，保留全部内容与来源', async () => {
    const h = harness()
    h.state.speechCount = 45
    const seen: string[] = []
    h.hooks.draft = (call, input) => {
      const current = (input.userPayload as { currentFields: Record<string, string> }).currentFields.presentIllness ?? ''
      seen.push(current)
      return speechProposal(`${current}第 ${call} 批内容。`, `第 ${[45, 25, 5][call - 1]} 段听写原话`)
    }
    h.service.schedule(doctor, CASE_ID, 'ambient-scribe')
    await h.idle()
    expect(seen).toEqual(['', '第 1 批内容。', '第 1 批内容。第 2 批内容。'])
    expect(h.proposedEntries).toHaveLength(1)
    expect(h.proposedEntries[0]).toMatchObject({
      value: '第 1 批内容。第 2 批内容。第 3 批内容。',
      sourceReferences: [44, 24, 4].map(seq => ({ reference: `AmbientScribeSegment/amb-1.${seq}`, versionId: '1' })),
    })
    for (const seq of [45, 25, 5]) expect(h.proposedEntries[0]!.rationale).toContain(`第 ${seq} 段听写原话`)
    expect(h.latest()).toMatchObject({ outcome: 'needs-review', coverage: { batchesRun: 3, truncated: false } })
    expect(h.latest().output?.proposals).toMatchObject([{ value: '第 1 批内容。第 2 批内容。第 3 批内容。' }])
  })

  it('后续批次未保留前批内容时先要求纠正，仍不保留则不覆盖并披露', async () => {
    const h = harness()
    h.state.speechCount = 25
    h.hooks.draft = (call, input) => {
      if (call === 1) return speechProposal('胸闷。有高血压。', '第 25 段听写原话')
      const kept = speechProposal('胸闷。 \n有高血压；偶有头晕。', '第 5 段听写原话')
      expect(input.validate?.(kept, { attempt: 1, maxAttempts: 2 })).toMatchObject({ ok: true })
      const dropped = speechProposal('胸闷。否认有高血压。', '第 5 段听写原话')
      expect(input.validate?.(dropped, { attempt: 1, maxAttempts: 2 })).toMatchObject({ ok: false, issues: [{ code: 'batch-not-merged' }] })
      expect(input.validate?.(dropped, { attempt: 2, maxAttempts: 2 })).toMatchObject({ ok: true })
      return dropped
    }
    h.service.schedule(doctor, CASE_ID, 'ambient-scribe')
    await h.idle()
    expect(h.proposedEntries).toMatchObject([{ value: '胸闷。有高血压。' }])
    expect(h.latest()).toMatchObject({
      outcome: 'partial-applied',
      coverage: { truncated: true },
      candidateOutcomes: [
        { field: 'presentIllness', status: 'filtered', reason: 'batch-not-merged' },
        { field: 'presentIllness', status: 'submitted' },
      ],
    })
    expect(h.latest().summary).toContain('现病史有部分内容未能并入')
    expect(h.latest().summary).not.toContain('未通过出处校验')
  })

  it('月经史与孕产史只接受患者本人原话，医生提问与未标说话人的听写不作依据', async () => {
    const quote = '末次月经是十二月一日'
    for (const [speaker, accepted] of [['patient', true], ['doctor', false], ['other', false], [null, false]] as const) {
      const h = harness()
      h.state.segments = [{ text: quote, speaker }]
      h.hooks.draft = () => ({ summaryZh: '已整理', proposals: [
        { field: 'menstrualHistory', value: '末次月经 12 月 1 日。', rationale: '自述', sourceQuote: quote, sourceKind: 'consultation' },
      ] })
      h.service.schedule(doctor, CASE_ID, 'ambient-scribe')
      await h.idle()
      expect(h.proposed, String(speaker)).toEqual(accepted ? [['clinicalNote.menstrualHistory']] : [])
      if (!accepted) expect(h.latest().candidateOutcomes).toEqual([{ field: 'menstrualHistory', status: 'filtered', reason: 'reproductive-quote-required' }])
    }
  })

  it('亲属的月经生育情况不写入患者本人的孕产史', async () => {
    for (const subject of ['self', 'mother'] as const) {
      const h = harness()
      h.state.factSubject = subject
      h.state.factQuote = '怀孕两次，顺产一次'
      h.hooks.draft = () => ({ summaryZh: '已整理', proposals: [
        { field: 'obstetricHistory', value: '孕 2 产 1。', rationale: '自述', sourceQuote: h.state.factQuote, sourceKind: 'consultation' },
      ] })
      h.service.schedule(doctor, CASE_ID, 'consultation-answer')
      await h.idle()
      expect(h.proposed, subject).toEqual(subject === 'self' ? [['clinicalNote.obstetricHistory']] : [])
    }
  })

  it('听写中患者谈及亲属的月经生育情况不写入本人病史，谈自己时照常采用', async () => {
    const cases = [
      ['我女儿月经正常', '月经正常', false],
      ['我妈五十岁。她绝经两年了', '绝经两年了', false],
      ['我月经正常', '月经正常', true],
      ['我大姨妈一直很准，月经周期 28 天', '月经周期 28 天', true],
      ['我顺产了一个女儿', '顺产了一个女儿', true],
    ] as const
    for (const [text, sourceQuote, accepted] of cases) {
      const h = harness()
      h.state.segments = [{ text, speaker: 'patient' }]
      h.hooks.draft = () => ({ summaryZh: '已整理', proposals: [
        { field: 'menstrualHistory', value: sourceQuote, rationale: '自述', sourceQuote, sourceKind: 'consultation' },
      ] })
      h.service.schedule(doctor, CASE_ID, 'ambient-scribe')
      await h.idle()
      expect(h.proposed, text).toEqual(accepted ? [['clinicalNote.menstrualHistory']] : [])
    }
  })

  it('口述查体排除已标为患者或其他人的句段，未标说话人的实时口述仍可用', async () => {
    for (const [speaker, accepted] of [['doctor', true], [null, true], ['patient', false], ['other', false]] as const) {
      const h = harness()
      h.state.segments = [{ text: '腹软，无压痛。', speaker, examLane: true }]
      h.hooks.draft = () => ({ summaryZh: '已整理', proposals: [{
        field: 'physicalExamination', value: '腹软，无压痛。', rationale: '口述', sourceQuote: '腹软，无压痛。',
        sourceKind: 'ambient-exam', ambientSessionId: 'amb-1', ambientSegmentSeq: 0,
      }] })
      h.service.schedule(doctor, CASE_ID, 'ambient-scribe')
      await h.idle()
      expect(h.proposed, String(speaker)).toEqual(accepted ? [['clinicalNote.physicalExamination']] : [])
    }
  })

  it('医生说的话不作病史依据，但可支持评估与处置', async () => {
    const fields = ['chiefComplaint', 'presentIllness', 'pastHistory', 'familyHistory', 'allergyHistory', 'assessment', 'disposition', 'followUp'] as const
    for (const speaker of ['doctor', 'patient', null] as const) {
      const h = harness()
      h.state.segments = [{ text: '对青霉素过敏', speaker }]
      h.hooks.draft = () => ({ summaryZh: '已整理', proposals: fields.map(field => ({
        field, value: `${field} 正文`, rationale: '依据', sourceQuote: '对青霉素过敏', sourceKind: 'consultation',
      })) })
      h.service.schedule(doctor, CASE_ID, 'ambient-scribe')
      await h.idle()
      expect(h.proposedEntries.map(entry => entry.fieldPath.slice('clinicalNote.'.length)), String(speaker))
        .toEqual(speaker === 'doctor' ? ['assessment', 'disposition', 'followUp'] : [...fields])
      if (speaker === 'doctor') expect(h.latest().candidateOutcomes).toContainEqual({ field: 'allergyHistory', status: 'filtered', reason: 'source-not-patient' })
    }
  })

  it('亲属的过敏与病史不写成患者本人的，仍可写入家族史', async () => {
    const run = async (patch: (state: ReturnType<typeof harness>['state']) => void, sourceQuote: string) => {
      const h = harness()
      patch(h.state)
      h.hooks.draft = () => ({ summaryZh: '已整理', proposals: (['pastHistory', 'familyHistory', 'allergyHistory'] as const).map(field => ({
        field, value: `${field} 正文`, rationale: '依据', sourceQuote, sourceKind: 'consultation',
      })) })
      h.service.schedule(doctor, CASE_ID, 'ambient-scribe')
      await h.idle()
      return h.proposedEntries.map(entry => entry.fieldPath.slice('clinicalNote.'.length))
    }
    const fact = (factSubject: 'self' | 'mother', factQuote: string) => (state: ReturnType<typeof harness>['state']) => {
      Object.assign(state, { factSubject, factQuote, factConcept: 'allergy.penicillin' })
    }
    expect(await run(fact('mother', '我妈对青霉素过敏'), '我妈对青霉素过敏')).toEqual(['familyHistory'])
    expect(await run(fact('self', '我对青霉素过敏'), '我对青霉素过敏')).toEqual(['pastHistory', 'familyHistory', 'allergyHistory'])
    for (const [text, own] of [['我爸对头孢过敏', false], ['他汀过敏，其他药不过敏', true]] as const) {
      expect((await run(state => { state.segments = [{ text, speaker: 'patient' }] }, text)).includes('allergyHistory'), text).toBe(own)
    }
  })

  it('整理不完整时不覆盖内容更全的待审草稿，保留原稿并可重试', async () => {
    const pending = { fieldPath: 'clinicalNote.presentIllness', value: '胸闷三周。夜间加重。' }
    const run = async (value: string, options: { speech: number; timeout: boolean; stale?: boolean }) => {
      const h = harness()
      h.state.speechCount = options.speech
      h.state.pendingNoteDrafts = [{ ...pending, stale: options.stale === true }]
      h.hooks.draft = call => {
        if (call > 1 && options.timeout) throw new ChatCompletionsError('AI_TIMEOUT', 'timeout', { abortReason: 'timeout' })
        return call > 1 ? { summaryZh: '无新增', proposals: [] } : speechProposal(value, `第 ${options.speech} 段听写原话`)
      }
      h.service.schedule(doctor, CASE_ID, 'ambient-scribe')
      await h.idle()
      return h
    }
    for (const options of [{ speech: 45, timeout: true }, { speech: 70, timeout: false }]) {
      const kept = await run('胸闷三周。', options)
      expect(kept.proposed).toEqual([])
      expect(kept.latest()).toMatchObject({ status: 'completed', outcome: 'partial-applied', coverage: { truncated: true } })
      expect(kept.latest().summary).toContain('保留原有草稿')
      const extended = await run('胸闷三周。夜间加重。伴出汗。', options)
      expect(extended.proposedEntries).toMatchObject([{ value: '胸闷三周。夜间加重。伴出汗。' }])
      expect(extended.proposedEntries[0]!.sourceReferences).toContainEqual({ reference: 'AmbientScribeSegment/amb-0.1', versionId: '1' })
    }
    // 完整整理可以改写旧稿；已过期的旧稿不受保护。
    expect((await run('胸闷三天。', { speech: 45, timeout: false })).proposed).toHaveLength(1)
    expect((await run('胸闷三天。', { speech: 45, timeout: true, stale: true })).proposed).toHaveLength(1)
  })

  it('超出批次上限时以待审草稿为底稿续写', async () => {
    const h = harness()
    h.state.speechCount = 70
    h.state.pendingNoteDrafts = [{ fieldPath: 'clinicalNote.presentIllness', value: '最早的内容。' }]
    h.service.schedule(doctor, CASE_ID, 'ambient-scribe')
    await h.idle()
    expect(h.drafts[0]!.userPayload).toMatchObject({ currentFields: { presentIllness: '最早的内容。' } })
  })

  it('听写句段改标为不能作依据的说话人后，来源版本随之变化', () => {
    const h = harness()
    const version = (speaker: 'doctor' | 'patient' | 'other' | null, examLane = false) => {
      h.state.segments = [{ text: '原话', speaker, examLane }]
      return h.service.readDraftSourceVersion(doctor, CASE_ID, 'AmbientScribeSegment/amb-1.0')
    }
    // 停录时由未标自动标为患者不算变化，避免每次暂停都让草稿过期。
    expect(version(null)).toBe(version('patient'))
    expect(new Set([version('patient'), version('doctor'), version('other')]).size).toBe(3)
    expect(version(null, true)).toBe(version('doctor', true))
    expect(version('patient', true)).not.toBe(version('doctor', true))
  })

  it('每个批次使用独立时限，前一批耗时不挤占后一批', async () => {
    const h = harness()
    h.state.speechCount = 45
    h.state.aiTimeoutMs = 400
    h.hooks.draft = async (_call, input) => {
      await new Promise(resolve => setTimeout(resolve, 200))
      input.signal?.throwIfAborted()
      return { summaryZh: '核对完毕', proposals: [] }
    }
    h.service.schedule(doctor, CASE_ID, 'ambient-scribe')
    await h.idle()
    expect(h.drafts).toHaveLength(3)
    expect(h.latest()).toMatchObject({ status: 'completed', coverage: { batchesRun: 3 } })
  })
})

describe('口述查体草稿的过期判定', () => {
  it.each([[undefined, false], ['1', false], ['2', true], ['3', true]] as const)('来源版本 %s 时过期为 %s', (version, stale) => {
    const service = new ChangesetProjectionService({ draftSourceVersion: () => version } as never)
    const draft = {
      draftId: 'exam', stale: false, sourceReferences: [],
      ambientSource: { sessionId: 'amb-0', seq: 1, startMs: 0, endMs: 10, examLane: true },
    }
    const result = service.evaluateDraftsStale({} as never, { subjectKind: 'outpatient', subjectId: 'case-1' } as never, [draft] as never, '2026-12-30T00:00:00.000Z')
    expect(result).toMatchObject({ changed: stale, drafts: [{ stale }] })
  })
})
