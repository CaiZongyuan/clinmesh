import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPatientResponseSchema, doctorCaseDetailSchema, scenarioStateSchema } from '@clinmesh/contracts/his'
import { diseasePackRuntimeBundleSchema, diseasePackSchema } from '@clinmesh/contracts/disease-pack'
import { diseasePackPreloadMutationResponseSchema } from '@clinmesh/contracts/consultation-clues'
import { evaluateDiseasePackPreloads } from '@clinmesh/core/disease-pack-preload'
import { computeDiseasePackFingerprint, DiseasePackRegistry } from '../src/modules/case-simulation/index.ts'
import { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import { createAgentScopeResolver } from '../src/composition/agent-scope-resolver.ts'
import { createProductionHisToolsBundle, type EphemeralHisAuthContext } from '../src/modules/agent-runtime/index.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'
import { persona, signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'
import { createDiseasePackPreloadTestOptions } from './fixtures/disease-pack-preload-e2e.ts'

const origin = 'http://localhost'
const password = 'Synthetic-Demo-Password-2026!'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function setup(replies: string[] = ['今天还有头晕。'], withGuidelines = false) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-clues-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const synthetic = await createDiseasePackPreloadTestOptions()
  cleanups.push(() => synthetic.close())
  const base = diseasePackSchema.parse(synthetic.options.diseasePacks![0])
  const syntheticPack = diseasePackSchema.parse({
    ...base,
    preloadProfile: {
      questionnaireItemCodes: [], ruleOutChecklistIds: [],
      rules: [{ assertions: ['present', 'uncertain'], conceptCodes: ['symptom:dizziness'], id: 'dizziness', reasonZh: '当前合成问诊出现头晕线索，先核对排查资料。' }],
      topicIds: withGuidelines ? base.preloadProfile!.topicIds : [],
    },
  })
  syntheticPack.manifest.fingerprint = computeDiseasePackFingerprint(syntheticPack)
  const guidelineWriter = withGuidelines && synthetic.options.guidelineDatabasePath !== undefined
    ? new GuidelineCorpus({ databasePath: synthetic.options.guidelineDatabasePath })
    : undefined
  if (guidelineWriter !== undefined) cleanups.push(async () => guidelineWriter.close())
  const runtime = await createTestClinMeshRuntime({
    ...synthetic.options,
    authBaseUrl: origin,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    chatCompletionsProvider: {
      async completeJson(input) {
        return { content: JSON.stringify(input.schemaName === 'patient_dialogue_reply' ? { reply: replies.shift() ?? '不知道。' } : persona), model: 'synthetic-only' }
      },
    },
    consultationModel: 'synthetic-only',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath: join(directory, 'clinmesh.sqlite'),
    demoPassword: password,
    diseasePacks: [syntheticPack],
    migrationMode: 'apply',
    patientPersonaModel: 'synthetic-only',
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [origin],
  })
  cleanups.push(() => runtime.close())
  const started = await startConsultationCase(runtime, password, origin)
  const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password, origin)
  const readDetail = async () => doctorCaseDetailSchema.parse(await (await runtime.app.request(
    `/api/his/v1/doctor/cases/${started.outpatientCaseId}`, { headers: { cookie } },
  )).json())
  const initial = await readDetail()
  const post = (path: string, input: unknown, key = randomUUID(), expectedVersions?: Record<string, string>) => runtime.app.request(path, {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify({ input, ...(expectedVersions ? { expectedVersions } : {}) }),
  })
  const response = await post(`/api/his/v1/encounters/${initial.encounter.id}/actions/start-first-visit`, {}, randomUUID(), {
    [`Encounter/${initial.encounter.id}`]: initial.encounter.versionId,
    [`Task/${initial.taskId}`]: initial.taskVersion,
  })
  expect(response.status, await response.clone().text()).toBe(200)
  const ask = async (message: string) => {
    const detail = await readDetail()
    const response = await post(`/api/his/v1/encounters/${detail.encounter.id}/actions/ask-consultation-question`, {
      expectedConsultationVersion: detail.consultation!.version, message,
    }, randomUUID(), {
      [`Encounter/${detail.encounter.id}`]: detail.encounter.versionId,
      [`Task/${detail.taskId}`]: detail.taskVersion,
    })
    expect(response.status, await response.clone().text()).toBe(200)
    return readDetail()
  }
  const packs = async () => diseasePackRuntimeBundleSchema.parse(await (await runtime.app.request(
    `/api/his/v1/outpatient/cases/${started.outpatientCaseId}/disease-packs`, { headers: { cookie } },
  )).json())
  return {
    runtime, cookie, readDetail, post, packs, ask, caseId: started.outpatientCaseId,
    withdrawGuidelines: () => guidelineWriter?.importDocuments(guidelineWriter.sources().map(({ source }) => ({
      passages: [], source: { ...source, status: 'withdrawn' },
    }))),
  }
}

function dizzinessClue(turnId: string, quote: string, assertion: 'present' | 'absent' | 'uncertain' = 'present') {
  return { assertion, conceptCode: 'symptom:dizziness', sourceRefs: [{ turnId, quote }], subject: 'patient', temporality: 'current' }
}

describe('就诊级问诊线索 HTTP 合同', () => {
  it('无提取结果也持久提交水印，刷新读取一致且重复提取不制造新版本', async () => {
    const fixture = await setup()
    const detail = await fixture.readDetail()
    const throughSequence = detail.consultation!.turns.at(-1)!.sequence
    const path = `/api/his/v1/doctor/cases/${fixture.caseId}/consultation-clues`
    const first = await fixture.post(path, { clues: [], throughSequence, expectedVersion: 0 })
    expect(first.status, await first.clone().text()).toBe(200)
    const firstBody = await first.json()
    expect(firstBody.data.consultationCluesVersion).toBe(1)
    expect(firstBody.auditId).toBeTruthy()

    const second = await fixture.post(path, { clues: [], throughSequence, expectedVersion: 0 })
    expect(second.status, await second.clone().text()).toBe(200)
    expect((await second.json()).data.consultationCluesVersion).toBe(1)
    const refreshed = diseasePackRuntimeBundleSchema.parse(await (await fixture.runtime.app.request(
      `/api/his/v1/outpatient/cases/${fixture.caseId}/disease-packs`, { headers: { cookie: fixture.cookie } },
    )).json())
    expect(refreshed.consultationCluesVersion).toBe(1)
    expect(refreshed.preloads).toEqual([])
  })

  it('来源核对后立即返回只读待排包，忽略持续到本次就诊结束且不改变正式启用', async () => {
    const fixture = await setup()
    const detail = await fixture.readDetail()
    const opening = detail.consultation!.turns.find(turn => turn.speaker === 'patient')!
    const path = `/api/his/v1/doctor/cases/${fixture.caseId}/consultation-clues`
    const response = await fixture.post(path, { clues: [dizzinessClue(opening.id, '总是头晕')], throughSequence: opening.sequence, expectedVersion: 0 })
    expect(response.status, await response.clone().text()).toBe(200)
    const recorded = diseasePackPreloadMutationResponseSchema.parse(await response.json())
    expect(recorded.data.preloads?.[0]).toMatchObject({ packId: 'synthetic-test-syndrome', sourceRevision: opening.sequence })
    expect(recorded.data.preloads?.[0]?.sourceRefs).toEqual([{ quote: '总是头晕', turnId: opening.id, sequence: opening.sequence, speaker: 'patient' }])
    expect(recorded.data.packs.find(pack => pack.packId === 'synthetic-test-syndrome')?.activationStatus).toBe('inactive')
    expect((await fixture.packs()).preloads).toEqual(recorded.data.preloads)

    const dismissRequest = { expectedVersion: recorded.data.consultationCluesVersion, sourceRevision: opening.sequence }
    const dismissPath = `/api/his/v1/doctor/cases/${fixture.caseId}/disease-packs`
    expect((await fixture.post(`${dismissPath}/INVALID%20SLUG/preload-dismiss`, dismissRequest)).status).toBe(400)
    expect((await fixture.post(`${dismissPath}/synthetic-test-syndrome/preload-dismiss`, {
      ...dismissRequest, note: '本次暂不查看',
    })).status).toBe(400)
    const ignored = await fixture.post(`${dismissPath}/synthetic-test-syndrome/preload-dismiss`, dismissRequest)
    expect(ignored.status, await ignored.clone().text()).toBe(200)
    expect((await ignored.json()).data.preloads).toEqual([])
    const next = await fixture.ask('今天是否还有头晕？')
    const patient = next.consultation!.turns.at(-1)!
    const updated = await fixture.post(path, { clues: [dizzinessClue(patient.id, '还有头晕')], throughSequence: patient.sequence })
    expect(updated.status, await updated.clone().text()).toBe(200)
    expect((await updated.json()).data.preloads).toEqual([])
  })

  it('拒绝伪造来源和医生问句阳性，患者简短肯否必须绑定前一问句', async () => {
    const fixture = await setup(['是。'])
    const next = await fixture.ask('今天是否还有头晕？')
    const doctor = next.consultation!.turns.findLast(turn => turn.speaker === 'doctor')!
    const patient = next.consultation!.turns.at(-1)!
    const path = `/api/his/v1/doctor/cases/${fixture.caseId}/consultation-clues`
    for (const clue of [dizzinessClue('other-encounter-turn', '头晕'), dizzinessClue(patient.id, '不存在的原话'), dizzinessClue(doctor.id, '头晕'), dizzinessClue(patient.id, '是。')]) {
      const rejected = await fixture.post(path, { clues: [clue], throughSequence: patient.sequence })
      expect(rejected.status, await rejected.clone().text()).toBe(409)
    }
    const unknownConcept = await fixture.post(path, {
      clues: [{ ...dizzinessClue(patient.id, '是。'), conceptCode: 'symptom:unknown_981' }],
      throughSequence: patient.sequence,
    })
    expect(unknownConcept.status).toBe(409)
    const unknownConceptJson = await unknownConcept.json() as { error: { reason: string; message: string } }
    expect(unknownConceptJson.error.reason).toBe('CONSULTATION_CLUE_CONCEPT_UNKNOWN')
    expect(unknownConceptJson.error.message).toContain('symptom:unknown_981')
    expect(unknownConceptJson.error.message).toContain('symptom:dizziness')

    const badTurn = await fixture.post(path, {
      clues: [dizzinessClue('other-encounter-turn', '头晕')],
      throughSequence: patient.sequence,
    })
    expect(badTurn.status).toBe(409)
    expect((await badTurn.json()).error.message).toContain('other-encounter-turn')

    const badQuote = await fixture.post(path, {
      clues: [dizzinessClue(patient.id, '不存在的原话')],
      throughSequence: patient.sequence,
    })
    expect(badQuote.status).toBe(409)
    const badQuoteMsg = (await badQuote.json()).error.message as string
    expect(badQuoteMsg).toContain(patient.id)
    expect(badQuoteMsg).toContain('不存在的原话')
    const confirmed = await fixture.post(path, {
      clues: [{ ...dizzinessClue(patient.id, '是。'), sourceRefs: [{ turnId: doctor.id, quote: '是否还有头晕' }, { turnId: patient.id, quote: '是。' }] }],
      throughSequence: patient.sequence,
    })
    expect(confirmed.status, await confirmed.clone().text()).toBe(200)
    expect((await confirmed.json()).data.preloads).toHaveLength(1)
  })

  it('医生问句不能覆盖患者之前的阳性线索，即使没有问号', async () => {
    const fixture = await setup(['知道了。'])
    const opening = (await fixture.readDetail()).consultation!.turns[0]!
    const path = `/api/his/v1/doctor/cases/${fixture.caseId}/consultation-clues`
    const positive = await fixture.post(path, { clues: [dizzinessClue(opening.id, '总是头晕')], throughSequence: opening.sequence })
    expect(positive.status, await positive.clone().text()).toBe(200)
    const dialogue = await fixture.ask('现在晕不晕')
    const doctor = dialogue.consultation!.turns.findLast(turn => turn.speaker === 'doctor')!
    for (const assertion of ['absent', 'uncertain'] as const) {
      const rejected = await fixture.post(path, {
        clues: [{ ...dizzinessClue(doctor.id, '晕不晕', assertion), speechAct: 'statement' }],
        throughSequence: doctor.sequence,
      })
      expect(rejected.status).toBe(409)
      expect(await rejected.json()).toMatchObject({ error: { reason: 'CONSULTATION_CLUE_QUESTION_NOT_EVIDENCE' } })
    }
    const misleading = await fixture.post(path, {
      clues: [{ ...dizzinessClue(opening.id, '总是头晕', 'absent'), sourceRefs: [
        { turnId: opening.id, quote: '总是头晕' },
        { turnId: doctor.id, quote: '晕不晕' },
      ] }],
      throughSequence: doctor.sequence,
    })
    expect(misleading.status).toBe(409)
    expect(await misleading.json()).toMatchObject({ error: { reason: 'CONSULTATION_CLUE_QUESTION_NOT_EVIDENCE' } })
    expect((await fixture.packs()).preloads?.[0]?.sourceRefs).toMatchObject([{ turnId: opening.id }])
  })

  it('较旧提取迟到不会覆盖更新的否认依据，重复请求原样重放回执', async () => {
    const fixture = await setup(['今天没有头晕。'])
    const initial = await fixture.readDetail()
    const opening = initial.consultation!.turns.find(turn => turn.speaker === 'patient')!
    const next = await fixture.ask('今天是否还有头晕？')
    const patient = next.consultation!.turns.at(-1)!
    const path = `/api/his/v1/doctor/cases/${fixture.caseId}/consultation-clues`
    const key = randomUUID()
    const input = { clues: [dizzinessClue(patient.id, '没有头晕', 'absent')], throughSequence: patient.sequence }
    const first = await fixture.post(path, input, key)
    expect(first.status, await first.clone().text()).toBe(200)
    const firstBody = await first.json()
    const replayed = await fixture.post(path, input, key)
    expect(await replayed.json()).toEqual(firstBody)
    const delayed = await fixture.post(path, { clues: [dizzinessClue(opening.id, '总是头晕')], throughSequence: opening.sequence })
    expect(delayed.status, await delayed.clone().text()).toBe(200)
    const final = diseasePackPreloadMutationResponseSchema.parse(await delayed.json()).data
    expect(final.preloads).toEqual([])
    expect(final.preloadSourceRevision).toBe(patient.sequence)
    expect(final.consultationCluesVersion).toBe(2)
  })

  it('尊重医生停用，正式启用后退出待排投影，并拒绝过期版本写入', async () => {
    const fixture = await setup()
    const opening = (await fixture.readDetail()).consultation!.turns[0]!
    const path = `/api/his/v1/doctor/cases/${fixture.caseId}/consultation-clues`
    const recorded = await fixture.post(path, { clues: [dizzinessClue(opening.id, '总是头晕')], throughSequence: opening.sequence })
    expect(recorded.status, await recorded.clone().text()).toBe(200)
    const later = await fixture.ask('今天是否还有头晕？')
    const patient = later.consultation!.turns.at(-1)!
    const stale = await fixture.post(path, { clues: [dizzinessClue(patient.id, '还有头晕')], throughSequence: patient.sequence, expectedVersion: 0 })
    expect(stale.status, await stale.clone().text()).toBe(409)
    expect((await fixture.packs()).consultationCluesVersion).toBe(1)
    const toggle = `/api/his/v1/outpatient/cases/${fixture.caseId}/disease-packs/synthetic-test-syndrome/toggle`
    const disabled = await fixture.post(toggle, { expectedVersion: 0, overrideMode: 'disabled', note: '本次关闭' })
    expect(disabled.status, await disabled.clone().text()).toBe(200)
    expect((await fixture.packs()).preloads).toEqual([])
    const enabled = await fixture.post(toggle, { expectedVersion: 1, overrideMode: 'enabled', note: '医生主动启用' })
    expect(enabled.status, await enabled.clone().text()).toBe(200)
    const bundle = await fixture.packs()
    expect(bundle.preloads).toEqual([])
    expect(bundle.packs.find(pack => pack.packId === 'synthetic-test-syndrome')?.activationStatus).toBe('active')
  })

  it('关联指南撤回后立即移除候选及可发现概念，不调用治疗建议生成', async () => {
    const fixture = await setup([], true)
    const opening = (await fixture.readDetail()).consultation!.turns[0]!
    const recorded = await fixture.post(`/api/his/v1/doctor/cases/${fixture.caseId}/consultation-clues`, {
      clues: [dizzinessClue(opening.id, '总是头晕')], throughSequence: opening.sequence,
    })
    expect(recorded.status, await recorded.clone().text()).toBe(200)
    expect((await recorded.json()).data.preloads).toHaveLength(1)
    fixture.withdrawGuidelines()
    const withdrawn = await fixture.packs()
    expect(withdrawn.preloads).toEqual([])
    expect(withdrawn.preloadConceptCodes).toEqual([])
  })

  it('已结束就诊拒绝新线索，但原幂等回执仍可恢复', async () => {
    const fixture = await setup()
    const detail = await fixture.readDetail()
    const throughSequence = detail.consultation!.turns.at(-1)!.sequence
    const path = `/api/his/v1/doctor/cases/${fixture.caseId}/consultation-clues`
    const key = randomUUID()
    const input = { clues: [], throughSequence }
    const saved = await fixture.post(path, input, key)
    expect(saved.status, await saved.clone().text()).toBe(200)
    const receipt = await saved.json()
    const adminCookie = await signIn(fixture.runtime, 'admin@demo.clinmesh.local', password, origin)
    const scenario = scenarioStateSchema.parse(await (await fixture.runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: adminCookie } })).json())
    const scope = { epoch: scenario.epoch, workspaceId: scenario.workspaceId }
    // Arrange the terminal Encounter through the public FHIR repository fixture seam.
    const encounter = fixture.runtime.fhir.read(scope, 'Encounter', detail.encounter.id)
    fixture.runtime.fhir.update(scope, { ...encounter, status: 'completed' }, encounter.meta!.versionId!)
    const rejected = await fixture.post(path, input)
    expect(rejected.status, await rejected.clone().text()).toBe(409)
    const replayed = await fixture.post(path, input, key)
    expect(replayed.status, await replayed.clone().text()).toBe(200)
    expect(await replayed.json()).toEqual(receipt)
    // 已结束就诊不再返回活动门诊候选专病预加载。
    expect((await fixture.packs()).preloads).toEqual([])
  })

  it('写入口要求可信来源和当前门诊医生职责，来源说话者不能由调用方伪造', async () => {
    const fixture = await setup()
    const detail = await fixture.readDetail()
    const opening = detail.consultation!.turns[0]!
    const path = `/api/his/v1/doctor/cases/${fixture.caseId}/consultation-clues`
    const input = { clues: [], throughSequence: opening.sequence }
    const registrarCookie = await signIn(fixture.runtime, 'registrar@demo.clinmesh.local', password, origin)
    for (const headers of [{ cookie: fixture.cookie, origin: 'https://untrusted.example' }, { cookie: registrarCookie, origin }]) {
      const response = await fixture.runtime.app.request(path, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: JSON.stringify({ input }),
      })
      expect(response.status, await response.clone().text()).toBe(403)
    }
    const forgedSpeaker = await fixture.post(path, {
      clues: [{ ...dizzinessClue(opening.id, '总是头晕'), sourceRefs: [{ turnId: opening.id, quote: '总是头晕', speaker: 'doctor' }] }],
      throughSequence: opening.sequence,
    })
    expect(forgedSpeaker.status, await forgedSpeaker.clone().text()).toBe(400)
    expect((await fixture.packs()).consultationCluesVersion).toBe(0)
  })

  it('绑定助手可恢复本就诊两类辅助状态回执，其他患者绑定不能读取', async () => {
    const fixture = await setup()
    const detail = await fixture.readDetail()
    const opening = detail.consultation!.turns[0]!
    const recordKey = randomUUID()
    const recordedResponse = await fixture.post(`/api/his/v1/doctor/cases/${fixture.caseId}/consultation-clues`, {
      clues: [dizzinessClue(opening.id, '总是头晕')], throughSequence: opening.sequence,
    }, recordKey)
    expect(recordedResponse.status, await recordedResponse.clone().text()).toBe(200)
    const recorded = diseasePackPreloadMutationResponseSchema.parse(await recordedResponse.json())
    const dismissKey = randomUUID()
    const dismissedResponse = await fixture.post(`/api/his/v1/doctor/cases/${fixture.caseId}/disease-packs/synthetic-test-syndrome/preload-dismiss`, {
      expectedVersion: recorded.data.consultationCluesVersion, sourceRevision: opening.sequence,
    }, dismissKey)
    expect(dismissedResponse.status, await dismissedResponse.clone().text()).toBe(200)
    const dismissed = diseasePackPreloadMutationResponseSchema.parse(await dismissedResponse.json())
    const adminCookie = await signIn(fixture.runtime, 'admin@demo.clinmesh.local', password, origin)
    const state = scenarioStateSchema.parse(await (await fixture.runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: adminCookie } })).json())
    const bound: EphemeralHisAuthContext = {
      cookie: fixture.cookie, origin, roleCode: 'outpatient-doctor', workspaceId: state.workspaceId, epoch: state.epoch,
      caseId: fixture.caseId, encounterId: detail.encounter.id, patientId: detail.patient.id,
    }
    const tools = (auth: EphemeralHisAuthContext) => createProductionHisToolsBundle({
      getAuthContext: () => auth,
      getDispatcher: () => ({ dispatch: async request => fixture.runtime.app.request(request) }),
      scopeResolver: createAgentScopeResolver(fixture.runtime.database),
      onMutationCommitted: async () => undefined,
    })
    const ownTools = tools(bound)
    const later = await fixture.ask('最近睡得怎么样？')
    expect(later.consultation!.turns.at(-1)!.sequence).toBeGreaterThan(opening.sequence)
    const clueTool = ownTools.macroTools.find(tool => tool.name === 'record_consultation_clues')!
    const executeClues = (input: unknown, callId: string) => clueTool.execute(input as never, { conversationId: 1, taskId: 1, callId } as never, {} as never)
    await expect(executeClues({ clues: [dizzinessClue(opening.id, '总是头晕')] }, 'latest-referenced')).resolves.toMatchObject({
      structuredOutput: { sourceRevision: opening.sequence },
    })
    await expect(executeClues({ clues: [] }, 'empty-without-watermark')).resolves.toMatchObject({
      isError: true, output: [{ text: expect.stringContaining('INVALID_CONSULTATION_CLUES') }],
    })
    expect((await fixture.packs()).preloadSourceRevision).toBe(opening.sequence)
    const registrarCookie = await signIn(fixture.runtime, 'registrar@demo.clinmesh.local', password, origin)
    const otherPatientResponse = await fixture.runtime.app.request('/api/his/v1/patients', {
      method: 'POST', headers: { cookie: registrarCookie, origin, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ expectedVersions: {}, input: { name: '合成回执隔离患者', birthDate: '1980-02-01', gender: 'male', identifier: `SYN-${randomUUID()}` } }),
    })
    expect(otherPatientResponse.status, await otherPatientResponse.clone().text()).toBe(200)
    const otherPatient = createPatientResponseSchema.parse(await otherPatientResponse.json()).data.patient
    const otherTools = tools({ ...bound, caseId: null, encounterId: null, patientId: otherPatient.id })
    for (const [operationId, idempotencyKey, expected] of [
      ['doctor.case.consultation-clues.record', recordKey, recorded],
      ['doctor.case.disease-pack-preloads.dismiss', dismissKey, dismissed],
    ] as const) {
      await expect(ownTools.executeHisOperation(1, 'command.receipt.get', { operationId, idempotencyKey })).resolves.toMatchObject({ status: 'completed', response: expected })
      await expect(otherTools.executeHisOperation(2, 'command.receipt.get', { operationId, idempotencyKey })).rejects.toThrow(/AGENT_SCOPE_CONFLICT/)
    }
    // 同一会话以新 callId 再次提交相同线索，不得重放忽略前的旧预加载回执。
    const call1 = await executeClues({ clues: [dizzinessClue(opening.id, '总是头晕')], throughSequence: opening.sequence }, 'after-dismiss-call-1')
    expect(call1).toMatchObject({ structuredOutput: { preloads: [] } })
    const call2 = await executeClues({ clues: [dizzinessClue(opening.id, '总是头晕')], throughSequence: opening.sequence }, 'after-dismiss-call-2')
    expect(call2).toMatchObject({ structuredOutput: { preloads: [] } })
  })

  it('随仓发布的冠心病专病包可在无诊断时按当前胸闷线索预加载排查资料', () => {
    const coronaryPack = new DiseasePackRegistry().getEffective('coronary-cad').pack
    const result = evaluateDiseasePackPreloads({
      packs: [coronaryPack],
      clues: [{
        id: 'clue-chest-tightness',
        sourceRevision: 1,
        conceptCode: 'symptom:chest-tightness',
        assertion: 'present',
        subject: 'patient',
        temporality: 'current',
        speechAct: 'statement',
        sourceRefs: [{ turnId: 'turn-1', sequence: 1, speaker: 'patient', quote: '今天一直胸闷' }],
      }],
      sourceRevision: 1,
    })
    expect(result).toMatchObject([{
      packId: 'coronary-cad',
      topicIds: ['acute-chest-pain-acs'],
      ruleOutChecklist: [{
        id: 'acute-chest-pain-differential',
        checkItems: [{ id: 'ecg-12-lead' }, { id: 'serial-hs-ctni' }, { id: 'd-dimer' }],
      }],
    }])
    expect(result[0]?.questionnaireItems.map(item => item.code)).toContain('angina-episodes-24h')
  })
})
