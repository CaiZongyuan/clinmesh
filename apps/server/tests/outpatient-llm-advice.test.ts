import { ChatCompletionsError } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { openReport, resolveReportDraft } from './fixtures/visit-reports.ts'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { waitForAdvice } from './wait-for-advice.ts'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { encounterReviewResponseSchema } from '@clinmesh/contracts/encounter-review'
import { coronaryGoldenCases } from '../src/modules/case-simulation/domain/coronary-golden-cases.ts'
import { dispatchAutomaticInvestigation, setupConsultedCoronaryCase } from './fixtures/advice-case.ts'
import { coronaryTurn, historyEvent } from './fixtures/previsit-turn.ts'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { describe, expect, it, vi } from 'vitest'
import {
  buildShortIndexedEvidenceGroups,
  buildVerifiedOutpatientEvidence,
  resolveVerifiedKeyEvidenceRefs,
} from '../src/modules/cds/application/outpatient-advice-generator.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

// 合成报告日期不影响原文。仅为两份完整夹具配置受控输出。
const cases = coronaryGoldenCases('2026-12-18')
const findingA = cases['chest-a'].outsideMaterial.finding
const findingB = cases['chest-b'].outsideMaterial.finding

function makeLabFact(overrides: {
  factId: string
  recordId: string
  recordVersion?: string
  code?: string
  display?: string
  value: number
  unit: string
  method?: string | null
  effectiveAt: string
  encounterId?: string
  eligible?: boolean
  institutionScope?: 'local' | 'external'
}): ClinicalFact {
  return {
    factId: overrides.factId,
    category: 'laboratory',
    itemCode: {
      code: overrides.code ?? '13457-7',
      system: 'http://loinc.org',
      display: overrides.display ?? '低密度脂蛋白胆固醇',
    },
    value: {
      rawText: `${overrides.value} ${overrides.unit}`,
      normalizedValue: { value: overrides.value, unit: overrides.unit },
    },
    method: overrides.method ?? null,
    specimenOrSite: { label: 'serum', specimenId: null },
    orderedAt: overrides.effectiveAt,
    effectiveAt: overrides.effectiveAt,
    reportedAt: overrides.effectiveAt,
    provenance: {
      recordType: 'Observation',
      recordId: overrides.recordId,
      recordVersion: overrides.recordVersion ?? '1',
      sourceSystemId: 'clinmesh-his-fhir',
    },
    sourceContext: {
      encounterId: overrides.encounterId ?? 'enc-1',
      codes: [],
      text: '',
      clinicalStatus: null,
      onsetAt: null,
    },
    institutionScope: overrides.institutionScope ?? 'local',
    recordStatus: 'final',
    presence: 'present',
    relation: { supersedesFactId: null, supersededByFactId: null },
    verificationStatus: 'confirmed',
    ingestedAt: overrides.effectiveAt,
    mappingVersion: '1',
    qualityFlags: overrides.eligible === false ? ['external-unverified'] : [],
    suspiciousReasons: [],
    conflictingFactIds: [],
    requiresRecheckPrompt: false,
    validityDays: null,
    isExpiredAtAsOf: false,
    clinicianVerification: {
      verified: overrides.eligible !== false,
      verifiedAt: overrides.eligible === false ? null : overrides.effectiveAt,
      verifiedByActorId: null,
      verifiedByPractitionerId: null,
      note: null,
    },
    eligibleForScoringAndRedLine: overrides.eligible !== false,
    ineligibleReasons: overrides.eligible === false ? ['external-unverified'] : [],
  }
}

describe('buildVerifiedOutpatientEvidence 证据核验与可比性语义', () => {
  it('单次结果仅显原值与来源，可比历史展示变化，单位或方法不可比时分列原值，未采信外院资料不纳入', () => {
    const subject = { id: 'case-1', encounterId: 'enc-1' }
    const singleEvidence = buildVerifiedOutpatientEvidence(subject, [
      makeLabFact({ factId: 'f-single', recordId: 'obs-1', value: 4.8, unit: 'mmol/L', effectiveAt: '2026-08-24T09:00:00+08:00' }),
      makeLabFact({ factId: 'f-unverified', recordId: 'obs-ext', value: 5.5, unit: 'mmol/L', effectiveAt: '2026-08-20T09:00:00+08:00', eligible: false, institutionScope: 'external' }),
    ])
    expect(singleEvidence).toHaveLength(1)
    expect(singleEvidence[0]).toMatchObject({
      factId: 'f-single',
      value: '4.8 mmol/L',
      unit: 'mmol/L',
      sourceLabel: '本院本次检验',
      comparability: 'single',
    })
    expect(singleEvidence[0]!.comparisonSummary).toBeUndefined()

    const comparableEvidence = buildVerifiedOutpatientEvidence(subject, [
      makeLabFact({ factId: 'f-old', recordId: 'obs-old', value: 4.2, unit: 'mmol/L', effectiveAt: '2026-05-01T09:00:00+08:00', encounterId: 'enc-prev' }),
      makeLabFact({ factId: 'f-new', recordId: 'obs-new', value: 5.2, unit: 'mmol/L', effectiveAt: '2026-08-24T09:00:00+08:00', encounterId: 'enc-1' }),
    ])
    expect(comparableEvidence).toHaveLength(2)
    const latestComparable = comparableEvidence.find(item => item.factId === 'f-new')
    expect(latestComparable).toMatchObject({
      comparability: 'comparable',
      comparisonSummary: expect.stringMatching(/较前次.*4\.2 mmol\/L.*升高.*1\.00 mmol\/L/),
    })

    const incomparableUnit = buildVerifiedOutpatientEvidence(subject, [
      makeLabFact({ factId: 'f-u1', recordId: 'obs-u1', value: 185, unit: 'mg/dL', effectiveAt: '2026-05-01T09:00:00+08:00', encounterId: 'enc-prev' }),
      makeLabFact({ factId: 'f-u2', recordId: 'obs-u2', value: 5.2, unit: 'mmol/L', effectiveAt: '2026-08-24T09:00:00+08:00', encounterId: 'enc-1' }),
    ])
    expect(incomparableUnit).toHaveLength(2)
    for (const item of incomparableUnit) {
      expect(item.comparability).toBe('incomparable')
      expect(item.comparisonSummary).toMatch(/不可直接比较|分列原值/)
    }

    const incomparableMethod = buildVerifiedOutpatientEvidence(subject, [
      makeLabFact({ factId: 'f-m1', recordId: 'obs-m1', value: 4.9, unit: 'mmol/L', method: 'Friedewald 计算法', effectiveAt: '2026-05-01T09:00:00+08:00', encounterId: 'enc-prev' }),
      makeLabFact({ factId: 'f-m2', recordId: 'obs-m2', value: 5.1, unit: 'mmol/L', method: '直接酶法', effectiveAt: '2026-08-24T09:00:00+08:00', encounterId: 'enc-1' }),
    ])
    expect(incomparableMethod).toHaveLength(2)
    for (const item of incomparableMethod) {
      expect(item.comparability).toBe('incomparable')
      expect(item.comparisonSummary).toMatch(/方法|分列原值/)
    }
  })

  it('短编号分组仅合并同份报告且保留异常标识，非法或编造编号被过滤不入快照', () => {
    const subject = { id: 'case-1', encounterId: 'enc-1' }
    const ecgA: ClinicalFact = {
      ...makeLabFact({ factId: 'ecg-hr', recordId: 'report-ecg-1', display: '心室率', value: 76, unit: '/min', effectiveAt: '2026-08-24T09:00:00+08:00' }),
      category: 'examination',
      abnormal: false,
    }
    const ecgB: ClinicalFact = {
      ...makeLabFact({ factId: 'ecg-stt', recordId: 'report-ecg-1', display: '前壁导联组 ST-T', value: 1, unit: 'grade', effectiveAt: '2026-08-24T09:00:00+08:00' }),
      category: 'examination',
      value: { rawText: 'V4-V6 导联 T 波轻度低平', normalizedValue: null },
      abnormal: true,
    }
    const ldl = makeLabFact({ factId: 'lab-ldl', recordId: 'report-lab-1', display: '低密度脂蛋白胆固醇', value: 5.2, unit: 'mmol/L', effectiveAt: '2026-08-24T09:05:00+08:00' })
    const evidence = buildVerifiedOutpatientEvidence(subject, [ecgA, ecgB, ldl])
    expect(evidence.find(item => item.factId === 'ecg-stt')?.abnormal).toBe(true)

    const groups = buildShortIndexedEvidenceGroups(evidence)
    expect(groups).toHaveLength(2)
    const ecgGroup = groups.find(group => group.refs.some(ref => ref.factId === 'ecg-stt'))
    expect(ecgGroup?.refs).toHaveLength(2)
    expect(ecgGroup?.items.some(item => item.abnormal === true)).toBe(true)

    const resolved = resolveVerifiedKeyEvidenceRefs([ecgGroup!.id, 'E99', 'hallucinated-uuid', ecgGroup!.id], groups)
    expect(resolved).toEqual([
      { factId: 'ecg-hr', version: '1' },
      { factId: 'ecg-stt', version: '1' },
    ])
    expect(resolveVerifiedKeyEvidenceRefs(['E99'], groups)).toBeUndefined()
  })
})

describe('版本化诊疗建议', () => {
  it('模型未配置时记录失败并且不制造首版，严禁输出硬编码冠心病模板或 nice.org.uk 外链', async context => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-llm-advice-offline-'))
    const runtime = await createTestClinMeshRuntime({
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          if (input.schemaName === 'previsit_intake') return coronaryTurn(input)
          throw new Error('诊疗建议不可用')
        },
      },
      authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-key-at-least-32-characters',
      cursorSecret: 'synthetic-cursor-key-at-least-32-characters', databasePath: join(root, 'test.sqlite'),
      demoPassword: 'Synthetic-Demo-Password-2026!', migrationMode: 'apply', trustedOrigins: ['http://localhost'],
    })
    context.onTestFinished(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    const { doctor, caseId, get } = await setupConsultedCoronaryCase(
      runtime,
      'chest-a',
      '最近三个星期上坡或者走快了就胸口发紧，停下来三分钟就缓解了。',
      false,
    )
    const bundle = await waitForAdvice(() => get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
    expect(bundle.llmInvocationCount).toBe(0)
    expect(bundle.adviceHistory).toEqual([])
    expect(bundle.adviceRun).toMatchObject({
      status: 'failed', failureReason: '未配置诊疗建议模型', factVersion: expect.any(Number),
    })
    const { handoff } = previsitSummarySchema.parse(await get(`/api/his/v1/doctor/cases/${caseId}/previsit`))
    expect(handoff?.reviewed).toBe(true)
    const review = encounterReviewResponseSchema.parse(await get(`/api/his/v1/doctor/cases/${caseId}/encounter-review`))
    expect(review.adviceRuns).toContainEqual(bundle.adviceRun)
    expect(review.adviceHistory).toEqual([])
    expect(review.timeline.find(item => item.category === 'previsit')).toMatchObject({
      at: handoff!.handedAt, title: '患者核对后交出',
    })
    const serialized = JSON.stringify(bundle.adviceHistory)
    expect(serialized).not.toContain('nice.org.uk')
    expect(serialized).not.toMatch(/核实胸部不适的诱因与缓解方式|结合已核实的外院所见复核胸闷原因|外院未见明显狭窄，重新评估胸闷原因|典型劳力性胸痛/)
  }, 60_000)

  it('DR-07 服务重启后四视图可查且零模型调用 · DR-04 通过 pi-durable 受控模型流生成版本化建议：缓存复用、未采信外院资料不入算、采信后版本演进并持久化变化原因，零隐藏真值泄漏', async context => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-llm-advice-evolution-'))
    const llmPayloads: unknown[] = []
    let calls = 0
    const start = () => createTestClinMeshRuntime({
      consultationModel: 'controlled-advice-model',
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          calls += 1
          if (input.schemaName === 'previsit_intake') return coronaryTurn(input)
          if (input.schemaName !== 'doctor_recommendations') {
            throw new Error(`Unexpected schema in advice test: ${input.schemaName}`)
          }
          expect(input.usageContext).toMatchObject({
            stage: 'recommendation',
            trigger: 'automatic',
          })
          llmPayloads.push(input.userPayload)
          const payload = input.userPayload as {
            verifiedEvidence?: Array<{ external?: boolean; label?: string; value?: string }>
            previousRevision?: { revision: number } | null
            localGuidelines?: Array<{ sourceId: string }>
          }
          const adoptedExternal = (payload.verifiedEvidence ?? []).filter(item => item.external)
          const hasReportA = adoptedExternal.some(item => item.value?.endsWith(findingA))
          const hasLocalReport = (payload.verifiedEvidence ?? []).some(item => !item.external)
          const firstGuide = payload.localGuidelines?.[0]?.sourceId ?? 'coronary-31-2019'
          if (hasLocalReport && hasReportA) {
            return {
              model: input.model,
              content: JSON.stringify({
                judgment: '结合已采信外院重度狭窄 CTA 与本院心电图综合评估冠心病', questions: ['有无伴随不适'], missing: ['发作频率'], candidateIds: [], keyEvidenceIds: [],
                citedGuidelineIds: [firstGuide],
              }),
            }
          }
          if (hasReportA) {
            return {
              model: input.model,
              content: JSON.stringify({
                judgment: '已采信外院 CTA 提示前降支重度狭窄', questions: ['有无伴随不适'], missing: ['发作频率'], candidateIds: [], keyEvidenceIds: [],
                citedGuidelineIds: [firstGuide],
              }),
            }
          }
          return {
            model: input.model,
            content: JSON.stringify({
              judgment: '活动后出现胸闷', questions: ['有无伴随不适'], missing: ['发作频率'], candidateIds: [], keyEvidenceIds: [],
              citedGuidelineIds: [firstGuide],
            }),
          }
        },
      },
      authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-key-at-least-32-characters',
      cursorSecret: 'synthetic-cursor-key-at-least-32-characters', databasePath: join(root, 'test.sqlite'),
      demoPassword: 'Synthetic-Demo-Password-2026!', migrationMode: 'apply', trustedOrigins: ['http://localhost'],
    })
    let runtime = await start()
    context.onTestFinished(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    const { doctor, caseId, encounterId, patientId, materialReceipt, get, post } = await setupConsultedCoronaryCase(
      runtime,
      'chest-a',
      '最近三个星期上坡或者走快了就胸口发紧，停下来三分钟就缓解了。',
      true,
    )
    expect(materialReceipt).toBeDefined()

    // Revision 1: before external CTA is verified or adopted (may have been warmed proactively on encounter start)
    const r1 = await waitForAdvice(() => get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
    expect(r1.adviceRun).toMatchObject({ status: 'completed', trigger: '接诊', factVersion: expect.any(Number) })
    expect(r1.adviceHistory?.[0]).toMatchObject({ packSource: 'specialist-visit', packId: 'coronary-cad',
      general: { judgment: '活动后出现胸闷', questions: ['有无伴随不适'], missing: ['发作频率'] } })
    expect(llmPayloads).toHaveLength(1)
    expect(r1.adviceHistory).toHaveLength(1)
    expect(r1.adviceHistory![0]).toMatchObject({
      revision: 1,
      evidence: [],
      guidance: {
        generationMode: 'llm',
        previousVersion: null,
        changeReason: expect.stringContaining('首版'),
      },
    })
    // Unadopted uploaded CTA must NOT leak into Rev 1 LLM payload
    expect(JSON.stringify(llmPayloads[0])).not.toMatch(/重度狭窄|混合斑块|chest-a|caseTruth|hiddenDiagnosis|answerPoints/i)

    // Repeat read with unchanged evidence -> zero extra LLM call, exact cached snapshot
    const r1Cached = await waitForAdvice(() => get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
    expect(r1Cached.llmInvocationCount).toBe(0)
    expect(r1Cached.adviceHistory).toEqual(r1.adviceHistory)
    expect(llmPayloads).toHaveLength(1)

    // Doctor views original & ONLY verifies identity (NOT yet adopted!) -> must NOT enter advice or trigger Rev 2
    const orig = await runtime.app.request(`/api/clinical-evidence/cases/${caseId}/originals/${materialReceipt!.documentId}/1`, { headers: { cookie: doctor } })
    expect(orig.status).toBe(200)
    const verifyRes = await post(`/api/his/v1/doctor/cases/${caseId}/external-documents/review`, doctor, {
      input: { ...materialReceipt!, patientId, metric: 'external-report-finding', decision: 'verify', page: 2 },
    })
    expect(verifyRes.status, await verifyRes.clone().text()).toBe(200)
    const afterVerifyOnly = await waitForAdvice(() => get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
    expect(afterVerifyOnly.llmInvocationCount).toBe(0)
    expect(afterVerifyOnly.adviceHistory).toHaveLength(1)
    expect(llmPayloads).toHaveLength(1)

    const pause = await post(`/api/his/v1/doctor/cases/${caseId}/ambient-trigger/pause`, doctor, { paused: true })
    expect(pause.status).toBe(200)
    // Doctor ADOPTS external CTA -> triggers Revision 2 with previousVersion=1 & changeReason
    const adoptRes = await post(`/api/his/v1/doctor/cases/${caseId}/external-documents/review`, doctor, {
      input: { ...materialReceipt!, patientId, metric: 'external-report-finding', decision: 'adopt', page: 2 },
    })
    expect(adoptRes.status, await adoptRes.clone().text()).toBe(200)
    // 标题轮询读工作记录不能在医生请求建议之前抢先触发生成。
    const beforeRead = llmPayloads.length
    const review = await get(`/api/his/v1/doctor/cases/${caseId}/encounter-review`, doctor)
    expect(llmPayloads).toHaveLength(beforeRead)
    expect(review.adviceHistory).toHaveLength(beforeRead)
    expect(review.adviceHistory).toEqual(r1.adviceHistory)
    const r2 = await waitForAdvice(() => get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
    expect(llmPayloads).toHaveLength(2)
    expect(r2.adviceHistory).toHaveLength(2)
    expect(r2.adviceHistory![0]).toMatchObject({
      revision: 2,
      guidance: {
        generationMode: 'llm',
        previousVersion: 1,
        changeReason: '报告或外院采信更新',
        title: expect.stringContaining('重度狭窄'),
      },
      evidence: [expect.objectContaining({ external: true, sourceLabel: '外院已采信资料', comparability: 'single' })],
    })
    // Revision 1 snapshot must remain immutable with empty evidence
    expect(r2.adviceHistory![1]).toMatchObject({ revision: 1, evidence: [] })
    // Payload must still never leak Case Truth or draftId
    expect(JSON.stringify(llmPayloads[1])).not.toMatch(/chest-a|caseTruth|hiddenDiagnosis|answerPoints/i)

    // Order local hospital ECG and wait for report -> triggers Revision 3
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctor, caseId, { diagnosisCatalogItemId: 'diagnosis-coronary-heart-disease' })
    const examPath = `/api/his/v1/encounters/${encounterId}/examination-request`
    const expectedVersions = { [`Encounter/${encounterId}`]: gate.encounterVersion }
    const draftRes = await runtime.app.request(`${examPath}/draft`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: doctor, origin: 'http://localhost', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ expectedVersions, input: { expectedDraftVersion: 0, indication: '胸闷评估心肌缺血', serviceId: 'examination-ecg-12-lead' } }),
    })
    expect(draftRes.status).toBe(200)
    const draftVersion = (await draftRes.json()).data.draftVersion as number
    const issueRes = await post(`${examPath}/actions/issue`, doctor, { expectedVersions, input: { expectedDraftVersion: draftVersion } })
    expect(issueRes.status).toBe(200)
    await dispatchAutomaticInvestigation(runtime)
    expect((await get(`/api/his/v1/doctor/cases/${caseId}`, doctor)).examinationRequests.requests[0]?.status).toBe('reported')

    const r3 = await waitForAdvice(() => get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
    expect(r3.adviceHistory!.length).toBeGreaterThanOrEqual(3)
    const latestAfterEcg = r3.adviceHistory![0]!
    const priorBeforeEcg = r3.adviceHistory![1]!
    expect(latestAfterEcg).toMatchObject({
      revision: r3.adviceHistory!.length,
      guidance: { previousVersion: priorBeforeEcg.revision, generationMode: 'llm', changeReason: '报告或外院采信更新' },
    })
    expect(latestAfterEcg.evidence.some(item => !item.external)).toBe(true)

    expect(llmPayloads.at(-1)).toMatchObject({ clinicalContext: { reviewedReports: [] } })
    const detail = doctorCaseDetailSchema.parse(await get('/api/his/v1/doctor/cases/' + caseId, doctor))
    const ecg = detail.examinationRequests!.requests[0]!.report!
    await openReport(runtime, doctor, encounterId, ecg)
    await resolveReportDraft(runtime, doctor, caseId, 'sign')
    const reviewed = await waitForAdvice(() => get('/api/his/v1/doctor/cases/' + caseId + '/clinical-prompts?timing=encounter-open', doctor))
    expect(llmPayloads.at(-1)).toMatchObject({ clinicalContext: {
      ageYears: expect.any(Number), gender: detail.patient.gender,
      vitalSigns: { bloodPressure: detail.triage!.bloodPressure, pulseBpm: detail.triage!.pulseBpm },
      signedNote: { allergyHistory: '否认已知药物过敏。', priorMedicalHistory: '既往病史如病例记录所示。' },
      reviewedReports: [{ conclusion: ecg.impression, version: ecg.diagnosticReportVersion }],
    } })
    expect(reviewed.adviceHistory?.[0]?.general?.missing).toEqual(['发作频率'])
    expect(reviewed.adviceHistory?.slice(1)).toEqual(r3.adviceHistory)
    const readReview = async () => {
      const response = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/encounter-review`, {
        headers: { cookie: doctor },
      })
      expect(response.status, await response.clone().text()).toBe(200)
      return encounterReviewResponseSchema.parse(await response.json())
    }
    const before = await readReview()
    expect(before.recordChanges.some(change => change.id.startsWith('signed:'))).toBe(true)
    expect(before.timeline.some(event => event.category === 'external-document')).toBe(true)
    await runtime.close()
    runtime = await start()
    calls = 0
    const restored = await readReview()
    expect(calls).toBe(0)
    expect(restored.timeline).toEqual(before.timeline)
    expect(restored.recordChanges).toEqual(before.recordChanges)
    expect(restored.agentWorkLog).toEqual(before.agentWorkLog)
    expect(restored.adviceHistory).toEqual(reviewed.adviceHistory)
    expect(restored.adviceRuns).toEqual(expect.arrayContaining([r1.adviceRun, r2.adviceRun, r3.adviceRun]))
  }, 60_000)

  it('相近胸闷主诉下两例因已采信外院 CTA 重度狭窄 vs 无明显狭窄产出清晰不同建议，绝不凭主诉或病例 ID 机械诱导确诊', async context => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-llm-advice-compare-'))
    const payloads: unknown[] = []
    const runtime = await createTestClinMeshRuntime({
      consultationModel: 'controlled-advice-model',
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          if (input.schemaName === 'previsit_intake') {
            const response = coronaryTurn(input)
            const turn = JSON.parse(response.content)
            if (turn.changes.length) turn.changes.push(historyEvent('history.hypertension'))
            return { ...response, content: JSON.stringify(turn) }
          }
          if (input.schemaName === 'background_draft') {
            const { adoptedExternalFacts, visitFacts } = input.userPayload as {
              adoptedExternalFacts: { value: string; sourceReference: string }[]
              visitFacts: { facts: { concept: string; factId: string; sources: { quote: string }[] }[] }
            }
            const history = visitFacts.facts.find(fact => fact.concept === 'history.hypertension')
            const report = adoptedExternalFacts[0]
            return { model: input.model, content: JSON.stringify({
              summaryZh: '核对病史与外院检查',
              proposals: history && report ? [
                { field: 'allergyHistory', value: '没有已知药物过敏', sourceKind: 'previsit',
                  sourceQuote: '没有已知药物过敏', sourceReference: 'VisitFact/' + history.factId, rationale: '同句其他内容' },
                { field: 'pastHistory', value: '高血压，服降压药，有吸烟史。', sourceKind: 'previsit',
                  sourceQuote: '高血压，服降压药，吸烟', sourceReference: 'VisitFact/' + history.factId, rationale: '患者自述' },
                { field: 'auxiliaryExamination', value: '外院检查：' + report.value, sourceKind: 'external-document',
                  sourceQuote: report.value, sourceReference: report.sourceReference, rationale: '已采信资料' },
              ] : [],
            }) }
          }
          payloads.push(input.userPayload)
          const payload = input.userPayload as {
            verifiedEvidence?: Array<{ external?: boolean; value?: string }>
            localGuidelines?: Array<{ sourceId: string }>
          }
          const guideId = payload.localGuidelines?.[0]?.sourceId ?? 'coronary-32-2018'
          const extText = (payload.verifiedEvidence ?? []).filter(item => item.external).map(item => item.value ?? '').join(' ')
          if (extText.endsWith(findingA)) {
            return {
              model: input.model,
              content: JSON.stringify({
                judgment: '外院 CTA 示前降支重度狭窄，需核对发作变化', questions: ['有无伴随不适'], missing: ['发作频率'], candidateIds: [], keyEvidenceIds: [],
                citedGuidelineIds: [guideId],
              }),
            }
          }
          if (extText.endsWith(findingB)) {
            return {
              model: input.model,
              content: JSON.stringify({
                judgment: '外院 CTA 未见明显狭窄，不支持直接确立阻塞性冠心病，需核实非阻塞性因素', questions: ['有无伴随不适'], missing: ['发作频率'], candidateIds: [], keyEvidenceIds: [],
                citedGuidelineIds: [guideId],
              }),
            }
          }
          return {
            model: input.model,
            content: JSON.stringify({
              judgment: '先核实症状特征与客观检查，不提前确立冠心病结论', questions: ['有无伴随不适'], missing: ['发作频率'], candidateIds: [], keyEvidenceIds: [],
              citedGuidelineIds: [guideId],
            }),
          }
        },
      },
      authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-key-at-least-32-characters',
      cursorSecret: 'synthetic-cursor-key-at-least-32-characters', databasePath: join(root, 'test.sqlite'),
      demoPassword: 'Synthetic-Demo-Password-2026!', migrationMode: 'apply', trustedOrigins: ['http://localhost'],
    })
    context.onTestFinished(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    const sharedComplaint = '高血压，服降压药，吸烟，没有已知药物过敏。最近两周快走或上坡时胸口发紧，停下来休息三分钟就缓解了。'
    const caseA = await setupConsultedCoronaryCase(runtime, 'chest-a', sharedComplaint, true)
    const caseB = await setupConsultedCoronaryCase(runtime, 'chest-b', sharedComplaint, true)

    for (const c of [caseA, caseB]) {
      expect((await runtime.app.request(`/api/clinical-evidence/cases/${c.caseId}/originals/${c.materialReceipt!.documentId}/1`, { headers: { cookie: c.doctor } })).status).toBe(200)
      expect((await c.post(`/api/his/v1/doctor/cases/${c.caseId}/external-documents/review`, c.doctor, {
        input: { ...c.materialReceipt!, patientId: c.patientId, metric: 'external-report-finding', decision: 'verify', page: 2 },
      })).status).toBe(200)
      expect((await c.post(`/api/his/v1/doctor/cases/${c.caseId}/external-documents/review`, c.doctor, {
        input: { ...c.materialReceipt!, patientId: c.patientId, metric: 'external-report-finding', decision: 'adopt', page: 2 },
      })).status).toBe(200)
    }

    await expect.poll(async () => {
      const result = readClinicalChangesetResponseSchema.parse(await caseA.get(
        '/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=' + caseA.caseId, caseA.doctor))
      return result.changeset?.groups.flatMap(group => group.agentDrafts)
    }).toEqual(expect.arrayContaining([
      expect.objectContaining({ fieldPath: 'clinicalNote.pastHistory', stale: false, value: '高血压，服降压药，有吸烟史。' }),
      expect.objectContaining({ fieldPath: 'clinicalNote.auxiliaryExamination', stale: false, value: expect.stringContaining(findingA) }),
    ]))
    const drafts = readClinicalChangesetResponseSchema.parse(await caseA.get(
      '/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=' + caseA.caseId, caseA.doctor))
    expect(drafts.changeset?.groups.flatMap(group => group.agentDrafts.map(draft => draft.fieldPath)))
      .not.toContain('clinicalNote.allergyHistory')
    const adviceA = (await waitForAdvice(() => caseA.get(`/api/his/v1/doctor/cases/${caseA.caseId}/clinical-prompts?timing=encounter-open`, caseA.doctor))).adviceHistory![0]!
    const adviceB = (await waitForAdvice(() => caseB.get(`/api/his/v1/doctor/cases/${caseB.caseId}/clinical-prompts?timing=encounter-open`, caseB.doctor))).adviceHistory![0]!

    expect(adviceA.evidence.some(item => item.external && item.value.endsWith(findingA))).toBe(true)
    expect(adviceB.evidence.some(item => item.external && item.value.endsWith(findingB))).toBe(true)
    expect(adviceA.guidance.title).not.toBe(adviceB.guidance.title)
    expect(adviceA.guidance.title).toContain('重度狭窄')
    expect(adviceB.guidance.title).toContain('非阻塞性')
    expect(adviceB.guidance.explanation).toContain('不支持直接确立阻塞性冠心病')
    for (const payload of payloads) {
      expect(JSON.stringify(payload)).not.toMatch(/chest-a|chest-b|caseTruth|hiddenDiagnosis|answerPoints/i)
    }
  }, 60_000)
})

it('DR-03 手写主诉刷新时拒绝伪造出处，保留上一版直到显式重试成功', async context => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  context.onTestFinished(() => { warn.mockRestore() })
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-advice-retry-'))
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  const inputs: unknown[] = []
  const runtime = await createTestClinMeshRuntime({
    consultationModel: 'controlled-advice-model',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        if (input.schemaName === 'previsit_intake') return coronaryTurn(input)
        if (input.schemaName !== 'doctor_recommendations') throw new Error(input.schemaName)
        inputs.push(input.userPayload)
        await slow
        if (inputs.length === 2 && input.validate) {
          const valid = input.validate({
            judgment: '不应出现在诊断中', questions: [], missing: [],
            candidateIds: [], keyEvidenceIds: [], citedGuidelineIds: ['伪造指南'],
          })
          if (!valid) throw new ChatCompletionsError('AI_RESPONSE_INVALID', '不应出现在诊断中', {
            validationIssues: [{ code: 'invalid_schema', path: '不受信路径' }],
          })
        }
        return { model: input.model, content: JSON.stringify({
          judgment: inputs.length === 1 ? '活动时不适，休息后缓解。'.repeat(16) : '活动后不适，病程已更正',
          questions: ['有无伴随症状'], missing: ['活动强度'],
          candidateIds: [], keyEvidenceIds: [], citedGuidelineIds: inputs.length === 2 ? ['伪造指南'] : [],
        }) }
      },
    },
    authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-key-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters', databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!', migrationMode: 'apply', trustedOrigins: ['http://localhost'],
  })
  context.onTestFinished(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const { doctor, caseId, get, post } = await setupConsultedCoronaryCase(runtime, 'chest-a', '走快时胸口发紧。', false)
  const path = '/api/his/v1/doctor/cases/' + caseId + '/clinical-prompts?timing=encounter-open'
  const read = async (extra = '') => waitForAdvice(() => {
    const response = get(path + extra)
    extra = ''
    return response
  })
  const opening = clinicalPromptBundleSchema.parse(await get(path))
  expect(opening.adviceRun?.status).toBe('running')
  expect(opening.adviceHistory).toEqual([])
  expect(clinicalPromptBundleSchema.parse(await get(path)).adviceRun).toEqual(opening.adviceRun)
  release()
  const first = await read()
  expect(first.adviceRun).toMatchObject({ status: 'completed', revision: 1 })
  const review = encounterReviewResponseSchema.parse(await get(`/api/his/v1/doctor/cases/${caseId}/encounter-review`))
  expect(review.timeline.find(entry => entry.category === 'advice')).toMatchObject({
    title: '第 1 版建议', body: expect.stringContaining('活动时不适，休息后缓解。'.repeat(16)),
  })
  const chiefComplaint = '快步后胸口发紧四天'
  const edit = await post('/api/his/v1/clinical-changesets/actions/edit', doctor, {
    input: {
      subjectKind: 'outpatient', subjectId: caseId, expectedRev: 0,
      edits: [{ groupKind: 'clinical-note', operations: [
        { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: chiefComplaint },
      ] }],
    },
  })
  expect(edit.status, await edit.clone().text()).toBe(200)
  const failed = await read()
  expect(failed.adviceRun).toMatchObject({ status: 'failed', trigger: '主诉更新', failureReason: expect.any(String) })
  const reason = '建议校验失败 指南 citedGuidelineIds.0 unknown_guideline'
  expect(failed.adviceRun?.failureReason).toBe(reason)
  expect(warn).toHaveBeenCalledWith('[outpatient-advice]', expect.any(Number), reason)
  const failedReview = encounterReviewResponseSchema.parse(await get('/api/his/v1/doctor/cases/' + caseId + '/encounter-review'))
  expect(failedReview.adviceRuns).toContainEqual(failed.adviceRun)
  expect(failed.adviceHistory).toEqual(first.adviceHistory)
  expect((await read()).adviceRun).toEqual(failed.adviceRun)
  expect(inputs).toHaveLength(2)
  expect(inputs.at(-1)).toMatchObject({ chiefComplaint })
  const retried = await read('&retryAdvice=true')
  expect(retried.adviceRun).toMatchObject({ status: 'completed', trigger: '重试', revision: 2 })
  expect(retried.adviceHistory?.[0]?.updatedSections).toEqual(['judgment'])
  expect(retried.adviceHistory?.[1]).toEqual(first.adviceHistory?.[0])
  expect(inputs).toHaveLength(3)

  const broken = encounterReviewResponseSchema.safeParse({ timeline: [{ title: '不应出现在日志中'.repeat(30) }] })
  if (broken.success) throw new Error('损坏数据应被读取合同拒绝')
  const reader = vi.spyOn(runtime.agentRuntime.ambientTrigger!, 'readEncounterReview').mockRejectedValueOnce(broken.error)
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const response = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/encounter-review`, { headers: { cookie: doctor } })
    expect(response.status).toBe(500)
    const { error } = await response.json()
    expect(error.code).toBe('INTERNAL_ERROR')
    expect(log).toHaveBeenCalledWith('诊疗回顾数据读取失败', error.correlationId, expect.arrayContaining([
      { path: ['timeline', 0, 'title'], code: 'too_big' },
    ]))
    expect(JSON.stringify(log.mock.calls)).not.toContain('不应出现在日志中')
  } finally {
    reader.mockRestore()
    log.mockRestore()
  }
})

it('clinicalOverview 端到端持久化：专病态落库四卡、普通号硬剥离诊断与处置、超限局部降级与违禁模式拦截', async context => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  context.onTestFinished(() => { warn.mockRestore() })
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-advice-overview-'))
  let mode: 'full' | 'oversized' | 'forbidden' = 'full'
  const runtime = await createTestClinMeshRuntime({
    consultationModel: 'controlled-advice-model',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        if (input.schemaName === 'previsit_intake') return coronaryTurn(input)
        if (input.schemaName !== 'doctor_recommendations') throw new Error(input.schemaName)
        if (mode === 'forbidden') {
          const bad = {
            judgment: '劳力性胸闷 3 周。',
            questions: ['静息时是否发作？'],
            missing: ['心肺听诊'],
            candidateIds: [],
            keyEvidenceIds: [],
            citedGuidelineIds: [],
            clinicalOverview: {
              keyInfo: { summary: '包含 caseTruth 违禁内容' },
            },
          }
          if (input.validate && !input.validate(bad)) {
            throw new ChatCompletionsError('AI_RESPONSE_INVALID', 'forbidden', {
              validationIssues: [{ code: 'invalid_schema', path: '$' }],
            })
          }
          return { model: input.model, content: JSON.stringify(bad) }
        }
        if (mode === 'oversized') {
          return {
            model: input.model,
            content: JSON.stringify({
              judgment: '超限降级测试：核心通用判断仍完整落库。',
              questions: ['近一周发作是否加密？'],
              missing: ['本次心肺听诊'],
              candidateIds: [],
              keyEvidenceIds: [],
              citedGuidelineIds: [],
              clinicalOverview: {
                keyInfo: { summary: '超'.repeat(400), infoGaps: ['保留合法缺口'] },
                workup: { goal: '保留合法检查目标', strategy: '超'.repeat(300) },
              },
            }),
          }
        }
        return {
          model: input.model,
          content: JSON.stringify({
            judgment: '活动后胸闷 3 周，需进一步客观评估。',
            questions: ['静息时是否发作？'],
            missing: ['本次体格检查'],
            candidateIds: [],
            keyEvidenceIds: [],
            citedGuidelineIds: [],
            clinicalOverview: {
              keyInfo: {
                summary: '劳力性胸闷 3 周，停下休息数分钟缓解。',
                infoGaps: ['尚未记录心肺听诊'],
              },
              diagnosis: {
                intro: '优先评估劳力性心肌缺血，同时排查非心源性胸痛。',
                items: [{
                  code: 'I20.800',
                  label: '劳力性心绞痛',
                  rationale: '典型劳力诱发胸闷、休息缓解。',
                  missingEvidence: '尚缺心电图与肌钙蛋白。',
                }],
              },
              workup: {
                goal: '排除急性心肌损伤并评估冠脉缺血。',
                strategy: '优先 12 导联心电图及高敏肌钙蛋白。',
              },
              treatment: {
                goal: '明确诊断后控制缺血症状并启动二级预防。',
                strategy: '核实阿司匹林耐受性与出血风险后再拟定方案。',
                medicationNotes: ['开具他汀前核对基线肝酶'],
                dispositionAlert: '若静息持续胸痛超过 15 分钟请立即评估急诊转运或住院收治。',
              },
            },
          }),
        }
      },
    },
    authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-key-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters', databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!', migrationMode: 'apply', trustedOrigins: ['http://localhost'],
  })
  context.onTestFinished(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })

  const { doctor, caseId, get, post } = await setupConsultedCoronaryCase(
    runtime,
    'chest-a',
    '最近三个星期上坡或者走快了就胸口发紧，停下来三分钟就缓解了。',
    false,
  )
  const promptPath = `/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`

  // 1. 专病启用态：四卡 clinicalOverview 完整落库
  const r1 = await waitForAdvice(() => get(promptPath, doctor))
  expect(r1.adviceRun?.status).toBe('completed')
  expect(r1.adviceHistory?.[0]?.clinicalOverview).toMatchObject({
    keyInfo: { summary: expect.stringContaining('劳力性胸闷'), infoGaps: ['尚未记录心肺听诊'] },
    diagnosis: { intro: expect.stringContaining('劳力性心肌缺血'), items: [expect.objectContaining({ code: 'I20.800' })] },
    workup: { goal: expect.stringContaining('排除急性心肌损伤') },
    treatment: { dispositionAlert: expect.stringContaining('急诊转运或住院收治') },
  })

  // 2. 停用专病包进入普通号：即使模型仍输出四卡，服务端强制剥离 diagnosis/workup/treatment
  const packsPath = `/api/his/v1/outpatient/cases/${caseId}/disease-packs`
  const packs = diseasePackRuntimeBundleSchema.parse(await get(packsPath, doctor)).packs
  const cadPack = packs.find(pack => pack.packId === 'coronary-cad')!
  const disableRes = await post(`${packsPath}/coronary-cad/toggle`, doctor, {
    expectedVersion: cadPack.manualOverrideVersion,
    overrideMode: 'disabled',
  })
  expect(disableRes.status, await disableRes.clone().text()).toBe(200)

  const r2 = await waitForAdvice(() => get(promptPath, doctor))
  expect(r2.adviceRun?.status).toBe('completed')
  expect(r2.adviceHistory?.[0]?.packId).toBeUndefined()
  expect(r2.adviceHistory?.[0]?.clinicalOverview).toEqual({
    keyInfo: {
      summary: '劳力性胸闷 3 周，停下休息数分钟缓解。',
      infoGaps: ['尚未记录心肺听诊'],
    },
  })

  // 3. 重新启用专病包并模拟局部超限：容错降级剥离超限字段，核心 general 与合法子字段仍正常落库
  const packs2 = diseasePackRuntimeBundleSchema.parse(await get(packsPath, doctor)).packs
  const cadPack2 = packs2.find(pack => pack.packId === 'coronary-cad')!
  mode = 'oversized'
  const enableRes = await post(`${packsPath}/coronary-cad/toggle`, doctor, {
    expectedVersion: cadPack2.manualOverrideVersion,
    overrideMode: 'enabled',
  })
  expect(enableRes.status, await enableRes.clone().text()).toBe(200)

  const r3 = await waitForAdvice(() => get(promptPath, doctor))
  expect(r3.adviceRun?.status).toBe('completed')
  expect(r3.adviceHistory?.[0]?.general?.judgment).toBe('超限降级测试：核心通用判断仍完整落库。')
  expect(r3.adviceHistory?.[0]?.clinicalOverview).toEqual({
    keyInfo: { infoGaps: ['保留合法缺口'] },
    workup: { goal: '保留合法检查目标' },
  })

  // 4. 违禁模式（caseTruth）出现在 clinicalOverview 中时整轮被拦截，不覆盖已有修订
  mode = 'forbidden'
  const editRes = await post('/api/his/v1/clinical-changesets/actions/edit', doctor, {
    input: {
      subjectKind: 'outpatient', subjectId: caseId, expectedRev: 0,
      edits: [{ groupKind: 'clinical-note', operations: [
        { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: '活动后胸闷三周复核' },
      ] }],
    },
  })
  expect(editRes.status, await editRes.clone().text()).toBe(200)
  const r4 = await waitForAdvice(() => get(promptPath, doctor))
  expect(r4.adviceRun?.status).toBe('failed')
  expect(r4.adviceRun?.failureReason).toContain('forbidden')
  expect(r4.adviceHistory?.[0]?.revision).toBe(r3.adviceHistory?.[0]?.revision)
}, 60_000)
