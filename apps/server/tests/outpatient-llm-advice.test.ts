import { coronaryTurn } from './fixtures/previsit-turn.ts'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { doctorQueueSchema, scenarioStateSchema } from '@clinmesh/contracts/his'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { documentReceiptSchema, intakeViewSchema } from '@clinmesh/contracts/patient-channel'
import { describe, expect, it } from 'vitest'
import {
  buildShortIndexedEvidenceGroups,
  buildVerifiedOutpatientEvidence,
  resolveVerifiedKeyEvidenceRefs,
} from '../src/modules/cds/application/outpatient-advice-generator.ts'
import { signIn } from './fixtures/imaging-scenario.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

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

async function setupConsultedCoronaryCase(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  draftId: 'chest-a' | 'chest-b',
  complaintText: string,
  submitMaterial: boolean,
) {
  const admin = await signIn(runtime)
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const get = async (path: string, cookie = doctor) =>
    (await runtime.app.request(path, { headers: { cookie } })).json()
  const post = (path: string, cookie: string, body: unknown, key = randomUUID()) => runtime.app.request(path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'idempotency-key': key },
  })
  const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  const selection = {
    draftId,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: 'human' as const,
    participation: 'ai' as const,
    handoff: 'automatic' as const,
  }
  const prepRes = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection },
  }, selection.runId)
  expect(prepRes.status, await prepRes.clone().text()).toBe(200)
  const prepared = authoredCasePackPrepareResponseSchema.parse(await prepRes.json()).data
  const handoff = prepared.handoff!
  expect(handoff.patientEntryPath).toMatch(/^\/p\/previsit#[A-Za-z0-9_-]{43}$/)

  const entryToken = handoff.patientEntryPath!.split('#')[1]!
  const exchange = await post('/api/patient-channel/exchange', '', { entryToken })
  expect(exchange.status).toBe(200)
  const pageId = exchange.headers.get('x-patient-page')!
  const patientHeaders = {
    origin: 'http://localhost',
    'content-type': 'application/json',
    'x-patient-page': pageId,
    cookie: exchange.headers.get('set-cookie')!.split(';')[0]!,
  }
  const reply = async (body: unknown) => intakeViewSchema.parse(await (await runtime.app.request('/api/patient-channel/previsit', {
    method: 'POST', headers: patientHeaders, body: JSON.stringify(body),
  })).json())

  let view = await reply({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  let materialReceipt: { documentId: string; version: number } | undefined
  if (submitMaterial) {
    const matRes = await runtime.app.request('/api/patient-channel/documents/material', {
      method: 'POST',
      headers: { ...patientHeaders, 'idempotency-key': randomUUID() },
    })
    expect(matRes.status, await matRes.clone().text()).toBe(200)
    materialReceipt = documentReceiptSchema.parse(await matRes.json())
  }
  for (const value of [complaintText, '现在没有不舒服', '5']) {
    if (view.status !== 'active') throw new Error('预问诊未处于答题态')
    view = await reply({ action: 'answer', revision: view.revision, cardId: view.card.id, version: view.card.version, value })
  }
  if (view.status !== 'active') throw new Error('预问诊未处于可提交态')
  expect(await reply({ action: 'submit', revision: view.revision })).toMatchObject({ status: 'submitted' })

  const waiting = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue?view=waiting', doctor))
  const item = waiting.items.find(row => row.caseId === handoff.outpatientCaseId)!
  const started = await post(`/api/his/v1/encounters/${item.encounterId}/actions/start-first-visit`, doctor, {
    expectedVersions: { [`Encounter/${item.encounterId}`]: item.encounterVersion, [`Task/${item.taskId}`]: item.taskVersion },
    input: {},
  })
  expect(started.status, await started.clone().text()).toBe(200)
  const detail = await get(`/api/his/v1/doctor/cases/${item.caseId}`, doctor)
  return { admin, doctor, caseId: item.caseId, encounterId: item.encounterId, patientId: detail.patient.id as string, materialReceipt, get, post }
}

describe('真 LLM 版本化循证诊疗建议（0184 snapshot_json 零新增迁移）', () => {
  it('模型未配置或故障时诚实降级为结构化证据汇总，严禁输出硬编码冠心病模板或 nice.org.uk 外链', async context => {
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
    const bundle = clinicalPromptBundleSchema.parse(await get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
    expect(bundle.llmInvocationCount).toBe(0)
    expect(bundle.adviceHistory).toHaveLength(1)
    const rev1 = bundle.adviceHistory![0]!
    expect(rev1.revision).toBe(1)
    expect(rev1.guidance.generationMode).toBe('degraded')
    expect(rev1.guidance.degradedReason).toBeTruthy()
    expect(rev1.guidance.previousVersion).toBeNull()
    expect(rev1.guidance.changeReason).toBeTruthy()
    expect(rev1.guidance.guidelineRefs?.length).toBeGreaterThan(0)
    const serialized = JSON.stringify(rev1)
    expect(serialized).not.toContain('nice.org.uk')
    expect(serialized).not.toMatch(/核实胸部不适的诱因与缓解方式|结合已核实的外院所见复核胸闷原因|外院未见明显狭窄，重新评估胸闷原因|典型劳力性胸痛/)
  }, 60_000)

  it('通过 pi-durable 受控模型流生成版本化建议：缓存复用、未采信外院资料不入算、采信后版本演进并持久化变化原因，零隐藏真值泄漏', async context => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-llm-advice-evolution-'))
    const llmPayloads: unknown[] = []
    const runtime = await createTestClinMeshRuntime({
      autoDispatchIntervalMs: 100,
      consultationModel: 'controlled-advice-model',
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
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
          const hasSevereStenosis = adoptedExternal.some(item => /重度狭窄|75%|80%/.test(item.value ?? ''))
          const hasLocalReport = (payload.verifiedEvidence ?? []).some(item => !item.external)
          const firstGuide = payload.localGuidelines?.[0]?.sourceId ?? 'coronary-31-2019'
          if (hasLocalReport && hasSevereStenosis) {
            return {
              model: input.model,
              content: JSON.stringify({
                title: '结合已采信外院重度狭窄 CTA 与本院心电图综合评估冠心病',
                explanation: '患者劳力性胸闷且已采信外院冠脉 CTA 提示前降支近中段重度狭窄，叠加本院静息心电图结果，支持综合评估冠心病确诊与规范药物及血运重建指征。',
                limitation: '静息心电图未见急性抬高不能低估解剖重度狭窄风险，治疗方案需结合症状负荷与肾功能。',
                changeReason: '新增本院 12 导联心电图报告，结合既有已采信外院冠脉 CTA 更新综合评估建议。',
                citedGuidelineIds: [firstGuide],
              }),
            }
          }
          if (hasSevereStenosis) {
            return {
              model: input.model,
              content: JSON.stringify({
                title: '已采信外院前降支重度狭窄 CTA，建议完善本院评估并制定冠心病诊疗方案',
                explanation: '已采信外院冠脉 CTA 显示左前降支近中段重度狭窄，结合典型劳力性胸闷，建议完善本院心电图/检验以支持同次就诊综合确诊与规范处置。',
                limitation: '外院 CTA 需结合本院心电图、实验室基线与患者意愿共同决策。',
                changeReason: '新增已采信的外院冠脉 CTA 文字报告（前降支近中段重度狭窄），较首版仅主诉阶段显著提升冠脉病变依据。',
                citedGuidelineIds: [firstGuide],
              }),
            }
          }
          return {
            model: input.model,
            content: JSON.stringify({
              title: '依据当前已核实劳力性胸闷病史完善初步客观检查',
              explanation: '当前仅有已核实的预问诊活动后胸闷主诉，尚无已采信的外院冠脉解剖资料或本院报告，建议先完善问诊与基础心电图检查，切勿提前下结论。',
              limitation: '单凭主诉不能确诊或排除冠心病；未采信的外院资料不作为正式建议依据。',
              changeReason: '首版建议：基于已核实的预问诊主诉生成。',
              citedGuidelineIds: [firstGuide],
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

    const { doctor, caseId, encounterId, patientId, materialReceipt, get, post } = await setupConsultedCoronaryCase(
      runtime,
      'chest-a',
      '最近三个星期上坡或者走快了就胸口发紧，停下来三分钟就缓解了。',
      true,
    )
    expect(materialReceipt).toBeDefined()

    // Revision 1: before external CTA is verified or adopted (may have been warmed proactively on encounter start)
    const r1 = clinicalPromptBundleSchema.parse(await get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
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
    const r1Cached = clinicalPromptBundleSchema.parse(await get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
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
    const afterVerifyOnly = clinicalPromptBundleSchema.parse(await get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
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
    const r2 = clinicalPromptBundleSchema.parse(await get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
    expect(llmPayloads).toHaveLength(2)
    expect(r2.adviceHistory).toHaveLength(2)
    expect(r2.adviceHistory![0]).toMatchObject({
      revision: 2,
      guidance: {
        generationMode: 'llm',
        previousVersion: 1,
        changeReason: expect.stringContaining('外院冠脉 CTA'),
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
    await expect.poll(async () => (await get(`/api/his/v1/doctor/cases/${caseId}`, doctor)).examinationRequests.requests[0]?.status, { timeout: 8000 }).toBe('reported')

    const r3 = clinicalPromptBundleSchema.parse(await get(`/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`, doctor))
    expect(r3.adviceHistory!.length).toBeGreaterThanOrEqual(3)
    const latestAfterEcg = r3.adviceHistory![0]!
    const priorBeforeEcg = r3.adviceHistory![1]!
    expect(latestAfterEcg).toMatchObject({
      revision: r3.adviceHistory!.length,
      guidance: { previousVersion: priorBeforeEcg.revision, generationMode: 'llm', changeReason: expect.stringContaining('心电图') },
    })
    expect(latestAfterEcg.evidence.some(item => !item.external)).toBe(true)
  }, 60_000)

  it('相近胸闷主诉下两例因已采信外院 CTA 重度狭窄 vs 无明显狭窄产出清晰不同建议，绝不凭主诉或病例 ID 机械诱导确诊', async context => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-llm-advice-compare-'))
    const payloads: unknown[] = []
    const runtime = await createTestClinMeshRuntime({
      consultationModel: 'controlled-advice-model',
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          if (input.schemaName === 'previsit_intake') return coronaryTurn(input)
          payloads.push(input.userPayload)
          const payload = input.userPayload as {
            verifiedEvidence?: Array<{ external?: boolean; value?: string }>
            localGuidelines?: Array<{ sourceId: string }>
          }
          const guideId = payload.localGuidelines?.[0]?.sourceId ?? 'coronary-32-2018'
          const extText = (payload.verifiedEvidence ?? []).filter(item => item.external).map(item => item.value ?? '').join(' ')
          if (/重度狭窄/.test(extText)) {
            return {
              model: input.model,
              content: JSON.stringify({
                title: '外院 CTA 示前降支重度狭窄，建议按冠心病高危路径综合确诊与规范干预',
                explanation: '结合活动后胸闷与已采信外院 CTA 前降支近中段重度狭窄，支持完善本院检查后评估冠心病确诊、规范二级预防及血运重建指征。',
                limitation: '仍需结合本院心电图与实验室结果核对缺血与安全边界。',
                changeReason: '采信外院重度狭窄冠脉 CTA 后更新建议。',
                citedGuidelineIds: [guideId],
              }),
            }
          }
          if (/未见明显狭窄/.test(extText)) {
            return {
              model: input.model,
              content: JSON.stringify({
                title: '外院 CTA 未见明显阻塞性狭窄，建议转入非阻塞性病因与鉴别评估',
                explanation: '已采信外院冠脉 CTA 提示各主要冠脉管腔通畅、未见明显阻塞性狭窄，不支持直接确立阻塞性冠心病诊断，建议排查微血管功能障碍、消化道或焦虑相关胸闷等鉴别病因。',
                limitation: '冠脉未见明显狭窄不排除微血管性心绞痛或非心源性病因，仍需结合临床随访。',
                changeReason: '采信外院无明显狭窄冠脉 CTA 后更新为非阻塞性鉴别建议。',
                citedGuidelineIds: [guideId],
              }),
            }
          }
          return {
            model: input.model,
            content: JSON.stringify({
              title: '先核实症状特征与客观检查，不提前确立冠心病结论',
              explanation: '当前仅见活动后胸闷主诉，尚无已采信冠脉解剖证据。',
              limitation: '单凭主诉不可确诊或排除冠心病。',
              changeReason: '首版基于预问诊主诉生成。',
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

    const sharedComplaint = '最近两周快走或上坡时胸口发紧，停下来休息三分钟就缓解了。'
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

    const adviceA = clinicalPromptBundleSchema.parse(await caseA.get(`/api/his/v1/doctor/cases/${caseA.caseId}/clinical-prompts?timing=encounter-open`, caseA.doctor)).adviceHistory![0]!
    const adviceB = clinicalPromptBundleSchema.parse(await caseB.get(`/api/his/v1/doctor/cases/${caseB.caseId}/clinical-prompts?timing=encounter-open`, caseB.doctor)).adviceHistory![0]!

    expect(adviceA.guidance.title).not.toBe(adviceB.guidance.title)
    expect(adviceA.guidance.title).toContain('重度狭窄')
    expect(adviceB.guidance.title).toContain('非阻塞性')
    expect(adviceB.guidance.explanation).toContain('不支持直接确立阻塞性冠心病')
    for (const payload of payloads) {
      expect(JSON.stringify(payload)).not.toMatch(/chest-a|chest-b|caseTruth|hiddenDiagnosis|answerPoints/i)
    }
  }, 60_000)
})
