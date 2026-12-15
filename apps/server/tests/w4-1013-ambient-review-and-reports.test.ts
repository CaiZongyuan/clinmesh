import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  previewClinicalChangesetSignResponseSchema,
  readClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import {
  ambientTriggerActionResponseSchema,
  encounterReviewResponseSchema,
} from '@clinmesh/contracts/encounter-review'
import {
  clinicalCatalogSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  encounterCompletionResponseSchema,
  issueLaboratoryRequestResponseSchema,
  scenarioStateSchema,
} from '@clinmesh/contracts/his'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { ambientViewSchema } from '@clinmesh/contracts/voice'
import { afterEach, describe, expect, it } from 'vitest'
import { useSyntheticLaboratoryCatalog } from './fixtures/consultation.ts'
import {
  createImagingRuntime,
  generateCase,
  mutation,
  signIn,
  startConsultation,
} from './fixtures/imaging-scenario.ts'
import {
  confirmPrimaryOutpatientDiagnosis,
  signInitialOutpatientDocument,
} from './fixtures/outpatient-order-gate.ts'
import { breastCaseBundle, lumpectomy } from './fixtures/pathology-scenario.ts'
import { payOutpatientInvestigation } from './fixtures/pay-outpatient-investigation.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

function post(cookie: string, body: unknown, method: 'POST' | 'PUT' = 'POST') {
  return {
    method,
    headers: {
      'content-type': 'application/json',
      cookie,
      origin: 'http://localhost',
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify(body),
  }
}

describe('W4 #1013 统一全门诊报告复核、L4 Ambient Trigger 与四视图诊疗回顾', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('普通门诊存在已回报检验报告时，统一开放 viewReport 并在首次病历签署合并完成 Report Acknowledgement，且零检查普通门诊完诊不受影响', async () => {
    const bundleZero = breastCaseBundle({
      name: '合成普通门诊零检查患者',
      procedures: [lumpectomy],
    })
    const bundleLab = breastCaseBundle({
      name: '合成普通门诊统一复核患者',
      procedures: [lumpectomy],
    })
    bundleLab.entry.push(
      {
        fullUrl: 'urn:uuid:index-wbc',
        resource: {
          code: { coding: [{ code: '6690-2', display: '白细胞计数', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'iwtest',
          interpretation: [{ coding: [{ code: 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 9.5 }, low: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 3.5 }, text: '3.5-9.5 x10^9/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 6.8 },
        } as never,
      },
      {
        fullUrl: 'urn:uuid:index-hgb',
        resource: {
          code: { coding: [{ code: '718-7', display: '血红蛋白', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'ihtest',
          interpretation: [{ coding: [{ code: 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 150 }, low: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 115 }, text: '115-150 g/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 132 },
        } as never,
      },
      {
        fullUrl: 'urn:uuid:index-plt',
        resource: {
          code: { coding: [{ code: '777-3', display: '血小板计数', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: 'iptest',
          interpretation: [{ coding: [{ code: 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 350 }, low: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 125 }, text: '125-350 x10^9/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 210 },
        } as never,
      },
    )
    const created = await createImagingRuntime([bundleZero, bundleLab], { persona: true })
    cleanups.push(async () => {
      await created.runtime.close()
      await rm(created.directory, { recursive: true, force: true })
    })
    const { runtime } = created
    useSyntheticLaboratoryCatalog(runtime)
    runtime.database.driver.prepare("UPDATE outpatient_catalog SET price_fen = 1800 WHERE item_id = 'lab-cbc'").run()
    const admin = await signIn(runtime)

    // 1. General outpatient ZERO-investigation completion still works cleanly
    const syntheticZeroId = await generateCase(runtime, admin)
    const zeroVisit = await startConsultation(runtime, admin, syntheticZeroId)
    await signInitialOutpatientDocument(runtime, zeroVisit.doctor, zeroVisit.outpatientCaseId)
    await confirmPrimaryOutpatientDiagnosis(runtime, zeroVisit.doctor, zeroVisit.outpatientCaseId)
    const zeroDetail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${zeroVisit.outpatientCaseId}`, {
        headers: { cookie: zeroVisit.doctor },
      })).json(),
    )
    expect(zeroDetail.sameVisitReportViews).toEqual([])
    expect((await runtime.app.request(
      `/api/his/v1/encounters/${zeroVisit.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      mutation(zeroVisit.doctor, {
        expectedVersions: { [`Encounter/${zeroVisit.encounterId}`]: zeroDetail.encounter.versionId },
        input: { expectedDraftVersion: zeroDetail.medicationConclusion?.draftVersion ?? 0 },
      }),
    )).status).toBe(200)
    const afterNoMed = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${zeroVisit.outpatientCaseId}`, {
        headers: { cookie: zeroVisit.doctor },
      })).json(),
    )
    const completeRes = await runtime.app.request(
      `/api/his/v1/encounters/${zeroVisit.encounterId}/actions/complete`,
      mutation(zeroVisit.doctor, {
        expectedVersions: { [`Encounter/${zeroVisit.encounterId}`]: afterNoMed.encounter.versionId },
        input: {},
      }),
    )
    expect(completeRes.status, await completeRes.clone().text()).toBe(200)
    encounterCompletionResponseSchema.parse(await completeRes.json())

    // 2. General outpatient WITH reported lab uses unified Report View + merged Report Acknowledgement on sign
    const syntheticLabId = await generateCase(runtime, admin)
    const labVisit = await startConsultation(runtime, admin, syntheticLabId)
    await signInitialOutpatientDocument(runtime, labVisit.doctor, labVisit.outpatientCaseId, {
      auxiliaryExamination: '暂无辅助检查结果。',
    })
    const { encounterVersion } = await confirmPrimaryOutpatientDiagnosis(runtime, labVisit.doctor, labVisit.outpatientCaseId)
    const clinicalCatalog = clinicalCatalogSchema.parse(
      await (await runtime.app.request('/api/his/v1/catalogs/clinical', {
        headers: { cookie: labVisit.doctor },
      })).json(),
    )
    const lab = clinicalCatalog.laboratory.find(item => item.id === 'lab-cbc')!
    expect((await runtime.app.request(
      `/api/his/v1/encounters/${labVisit.encounterId}/laboratory-request/draft`,
      mutation(labVisit.doctor, {
        expectedVersions: { [`Encounter/${labVisit.encounterId}`]: encounterVersion },
        input: { catalogItemId: lab.id, expectedDraftVersion: 0, indicationCode: lab.allowedIndicationCodes[0]! },
      }, 'PUT'),
    )).status).toBe(200)

    const issuedRes = await runtime.app.request(
      `/api/his/v1/encounters/${labVisit.encounterId}/laboratory-request/actions/issue`,
      mutation(labVisit.doctor, {
        expectedVersions: { [`Encounter/${labVisit.encounterId}`]: encounterVersion },
        input: { expectedDraftVersion: 1 },
      }),
    )
    expect(issuedRes.status).toBe(200)
    const issued = issueLaboratoryRequestResponseSchema.parse(await issuedRes.json()).data.request
    await payOutpatientInvestigation(runtime, {
      caseId: labVisit.outpatientCaseId,
      category: 'laboratory',
      chargeItemId: issued.billing!.chargeItemId,
    })
    while ((await runtime.dispatcher.dispatchOnce()) !== undefined) {
      // drain synthetic lab outbox
    }

    const reportedDetail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${labVisit.outpatientCaseId}`, {
        headers: { cookie: labVisit.doctor },
      })).json(),
    )
    const report = reportedDetail.laboratoryRequests!.requests[0]!.report!
    expect(report.acknowledgement).toBeUndefined()

    // Doctor opens report -> records Report View on GENERAL outpatient visit (previously 403!)
    const viewRes = await runtime.app.request(
      `/api/his/v1/encounters/${labVisit.encounterId}/reports/actions/view`,
      mutation(labVisit.doctor, {
        input: { reportId: report.diagnosticReportId, version: report.diagnosticReportVersion },
      }),
    )
    expect(viewRes.status, await viewRes.clone().text()).toBe(200)

    // Objective report summary is automatically staged in clinical-note changeset
    const changeset = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${labVisit.outpatientCaseId}`,
        { headers: { cookie: labVisit.doctor } },
      )).json(),
    ).changeset!
    const noteGroup = changeset.groups.find(group => group.groupKind === 'clinical-note')!
    expect(noteGroup.reportSummary?.status).toBe('applied')

    // Preview + sign merges Report Acknowledgement atomically
    const previewRes = await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      mutation(labVisit.doctor, {
        input: {
          subjectKind: 'outpatient',
          subjectId: labVisit.outpatientCaseId,
          expectedRev: changeset.rev,
          selectedGroupIds: [noteGroup.groupId],
        },
      }),
    )
    expect(previewRes.status, await previewRes.clone().text()).toBe(200)
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())
    expect(preview.reportReview?.reports).toHaveLength(1)

    const signRes = await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/sign',
      mutation(labVisit.doctor, {
        input: {
          subjectKind: 'outpatient',
          subjectId: labVisit.outpatientCaseId,
          expectedRev: changeset.rev,
          selectedGroupIds: [noteGroup.groupId],
          previewDigest: preview.payloadDigest,
          confirmReportReview: true,
        },
      }),
    )
    expect(signRes.status, await signRes.clone().text()).toBe(200)

    const afterSign = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${labVisit.outpatientCaseId}`, {
        headers: { cookie: labVisit.doctor },
      })).json(),
    )
    expect(afterSign.laboratoryRequests!.requests[0]!.report?.acknowledgement).toBeDefined()
  }, 60_000)

  it('L4 Ambient Trigger 以委托 agent 主体写入 clinical-proposal（零覆写手改、拦截编造查体、单飞取消、暂停与重试），四视图诊疗回顾融合问诊与面对面双人记录', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-w4-1013-ambient-'))
    let ambientCalls = 0
    let failNextAmbient = false
    let blockFirstAmbient = false
    let releaseBlockedAmbient: (() => void) | undefined
    let firstBlockedStarted: (() => void) | undefined
    const firstBlockedPromise = new Promise<void>(resolve => { firstBlockedStarted = resolve })
    let seenBackgroundUsageActor: string | undefined

    const runtime = await createTestClinMeshRuntime({
      consultationModel: 'controlled-ambient',
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          if (input.schemaName === 'background_draft') {
            ambientCalls += 1
            seenBackgroundUsageActor = input.usageContext?.actorId
            if (blockFirstAmbient) {
              blockFirstAmbient = false
              firstBlockedStarted?.()
              await new Promise<void>((resolve, reject) => {
                releaseBlockedAmbient = resolve
                input.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
              })
            }
            if (failNextAmbient) {
              failNextAmbient = false
              throw new Error('upstream-model-timeout')
            }
            return {
              model: input.model,
              content: JSON.stringify({
                summaryZh: '根据最新问诊与面对面记录整理现病史与家族史待核对建议',
                proposals: [
                  {
                    field: 'presentIllness',
                    value: '快步走或上坡时胸骨后发紧约五分钟，休息缓解，近两周无静息发作，无大汗或晕厥。',
                    rationale: '整合患者补充问诊原话并保留否认语义',
                    sourceQuote: '休息时没有胸闷，也没有大汗或晕厥。',
                    sourceKind: 'consultation',
                  },
                  {
                    field: 'familyHistory',
                    value: '父亲 54 岁有冠心病史。',
                    rationale: '整合患者口述早发冠心病家族史',
                    sourceQuote: '我父亲五十四岁做过心脏支架。',
                    sourceKind: 'consultation',
                  },
                  {
                    field: 'physicalExamination',
                    value: '双肺呼吸音清，心律齐。',
                    rationale: '试图编造查体（必须被拦截）',
                    sourceQuote: '无',
                    sourceKind: 'consultation',
                  },
                ],
              }),
            }
          }
          if (input.schemaName === 'outpatient_advice') {
            return {
              model: input.model,
              content: JSON.stringify({
                title: '评估劳力性胸闷与外院冠脉证据',
                explanation: '患者劳力性胸闷持续约五分钟，休息缓解，建议核实外院资料并完善心电图及血脂评估。',
                limitation: '仍需结合医生当面查体及本院检验检查综合判断。',
                changeReason: '接诊初始化生成首版循证建议',
                guidelineClauses: ['CSC-CCS-2024 §3.1'],
              }),
            }
          }
          return {
            model: input.model,
            content: JSON.stringify({ reply: '休息时没有胸闷，也没有大汗或晕厥。我父亲五十四岁做过心脏支架。' }),
          }
        },
      },
      authBaseUrl: 'http://localhost',
      authSecret: 'synthetic-auth-key-at-least-32-characters',
      cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
      databasePath: join(root, 'test.sqlite'),
      demoPassword: 'Synthetic-Demo-Password-2026!',
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(async () => {
      releaseBlockedAmbient?.()
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    const admin = await signIn(runtime)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const scenario = scenarioStateSchema.parse(
      await (await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: admin } })).json(),
    )

    const prep = await runtime.app.request('/api/sim/v1/synthetic-cases/golden-pack/prepare', post(doctor, {
      input: {
        expectedEpoch: scenario.epoch,
        journey: 'coronary-outpatient',
        selection: {
          draftId: 'chest-a',
          version: '2026-12-15.r1',
          runId: randomUUID(),
          previsitMode: 'human',
          participation: 'human',
          handoff: 'automatic',
        },
      },
    }))
    expect(prep.status, await prep.clone().text()).toBe(200)
    authoredCasePackPrepareResponseSchema.parse(await prep.json())

    const waiting = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting', { headers: { cookie: doctor } })).json(),
    )
    const visit = waiting.items[0]!

    // Pause automatic trigger first so we can verify pause/resume + doctor manual edit protection deterministically
    const pauseRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.caseId}/ambient-trigger/pause`,
      post(doctor, { paused: true }),
    )
    expect(pauseRes.status).toBe(200)
    expect(ambientTriggerActionResponseSchema.parse(await pauseRes.json()).paused).toBe(true)

    const startRes = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/actions/start-first-visit`,
      post(doctor, {
        expectedVersions: {
          [`Encounter/${visit.encounterId}`]: visit.encounterVersion,
          [`Task/${visit.taskId}`]: visit.taskVersion,
        },
        input: {},
      }),
    )
    expect(startRes.status).toBe(200)
    expect(ambientCalls).toBe(0)

    // Doctor manually writes presentIllness in clinical-proposal
    const editRes = await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/edit',
      post(doctor, {
        input: {
          subjectKind: 'outpatient',
          subjectId: visit.caseId,
          expectedRev: 0,
          edits: [{
            groupKind: 'clinical-note',
            operations: [
              { kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '医生手写现病史：活动后胸闷三周，待核实细节。' },
            ],
          }],
        },
      }),
    )
    expect(editRes.status, await editRes.clone().text()).toBe(200)

    // Resume automatic trigger & test single-flight cancellation + consecutive dual-speaker manual recording
    expect((await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.caseId}/ambient-trigger/pause`,
      post(doctor, { paused: false }),
    )).status).toBe(200)

    blockFirstAmbient = true
    const seg1Res = await runtime.app.request(
      '/api/his/v1/voice/ambient-scribe/manual-segment',
      post(doctor, { input: { caseId: visit.caseId, speaker: 'doctor', text: '最近休息时有没有胸闷？' } }),
    )
    expect(seg1Res.status, await seg1Res.clone().text()).toBe(200)
    await firstBlockedPromise

    const seg2Res = await runtime.app.request(
      '/api/his/v1/voice/ambient-scribe/manual-segment',
      post(doctor, { input: { caseId: visit.caseId, speaker: 'patient', text: '休息时没有胸闷，也没有大汗或晕厥。我父亲五十四岁做过心脏支架。' } }),
    )
    expect(seg2Res.status, await seg2Res.clone().text()).toBe(200)
    const ambientView = ambientViewSchema.parse((await seg2Res.json()).data)
    expect(ambientView.segments).toHaveLength(2)

    await runtime.agentRuntime.ambientTrigger?.waitForIdle({ workspaceId: 'workspace-demo', epoch: scenario.epoch }, visit.caseId)

    // Verify manual doctor oral exam segment (`examLane: true`) satisfies SQLite CHECK and persists as citable (`timing: 'known'`).
    const segExamRes = await runtime.app.request(
      '/api/his/v1/voice/ambient-scribe/manual-segment',
      post(doctor, { input: { caseId: visit.caseId, speaker: 'doctor', text: '双肺呼吸音清，心律齐，未闻及病理性杂音。', examLane: true } }),
    )
    expect(segExamRes.status, await segExamRes.clone().text()).toBe(200)
    const ambientExamView = ambientViewSchema.parse((await segExamRes.json()).data)
    expect(ambientExamView.segments).toHaveLength(3)
    expect(ambientExamView.segments[2]?.examLane).toBe(true)
    expect(ambientExamView.segments[2]?.timing.status).toBe('known')
    await runtime.agentRuntime.ambientTrigger?.waitForIdle({ workspaceId: 'workspace-demo', epoch: scenario.epoch }, visit.caseId)

    expect(seenBackgroundUsageActor).toBe('actor-clinician-assistant')

    // Verify L3 clinical-proposal state: doctor's manual edit ZERO OVERWRITTEN, agentDrafts has HPI + familyHistory, fabricated physicalExamination DROPPED!
    const changeset = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`,
        { headers: { cookie: doctor } },
      )).json(),
    ).changeset!
    const noteGroup = changeset.groups.find(g => g.groupKind === 'clinical-note')!
    expect(noteGroup.payload.presentIllness).toBe('医生手写现病史：活动后胸闷三周，待核实细节。')
    const draftPaths = noteGroup.agentDrafts.map(d => d.fieldPath)
    expect(draftPaths).toContain('clinicalNote.presentIllness')
    expect(draftPaths).toContain('clinicalNote.familyHistory')
    expect(draftPaths).not.toContain('clinicalNote.physicalExamination')

    // Verify unified 4-view Encounter Review endpoint (all 4 views + zero Case Truth leakage)
    const reviewRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.caseId}/encounter-review`,
      { headers: { cookie: doctor } },
    )
    expect(reviewRes.status, await reviewRes.clone().text()).toBe(200)
    const review = encounterReviewResponseSchema.parse(await reviewRes.json())
    expect(review.timeline.some(item => item.category === 'ambient-scribe' && item.body.includes('心脏支架'))).toBe(true)
    expect(review.recordChanges.some(item => item.field === 'familyHistory' && item.status === 'pending-review' && item.draftId)).toBe(true)
    expect(review.agentWorkLog.some(item => item.status === 'superseded')).toBe(true)
    expect(review.agentWorkLog.some(item => item.status === 'needs-review' && item.toolCalls.some(t => t.name === 'clinical_changeset_propose'))).toBe(true)
    expect(JSON.stringify(review)).not.toMatch(/caseTruth|hiddenDiagnosis|answerPoints/i)

    // Test non-blocking failure & manual retry
    failNextAmbient = true
    const retryFailRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.caseId}/ambient-trigger/retry`,
      post(doctor, {}),
    )
    expect(retryFailRes.status).toBe(200)
    await runtime.agentRuntime.ambientTrigger?.waitForIdle({ workspaceId: 'workspace-demo', epoch: scenario.epoch }, visit.caseId)
    const failedReview = encounterReviewResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/encounter-review`, { headers: { cookie: doctor } })).json(),
    )
    expect(failedReview.activeTriggerStatus).toBe('failed')
    expect(failedReview.agentWorkLog[0]!.canRetry).toBe(true)

    // Verify automatic ambient trigger yields when clinician has active non-note draft (diagnosis/orders)
    // so background LLM completions never bump changeset rev or disrupt active signing/editing.
    failNextAmbient = false
    const beforeDeferChangeset = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`,
        { headers: { cookie: doctor } },
      )).json(),
    ).changeset!
    const dxEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', post(doctor, {
      input: {
        subjectKind: 'outpatient',
        subjectId: visit.caseId,
        expectedRev: beforeDeferChangeset.rev,
        edits: [{
          groupKind: 'diagnosis-set',
          operations: [{
            kind: 'upsert-row',
            fieldPath: 'diagnosis.items',
            rowId: 'dx-defer-check',
            value: {
              rowId: 'dx-defer-check',
              catalogItemId: 'dx-coronary-heart-disease',
              role: 'primary',
              verificationStatus: 'provisional',
            },
          }],
        }],
      },
    }))
    expect(dxEditRes.status, await dxEditRes.clone().text()).toBe(200)
    const revWithDxDraft = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`,
        { headers: { cookie: doctor } },
      )).json(),
    ).changeset!.rev

    // Emit another finalized ambient segment to trigger automatic ambient run while diagnosis draft is open
    const deferSegRes = await runtime.app.request(
      '/api/his/v1/voice/ambient-scribe/manual-segment',
      post(doctor, { input: { caseId: visit.caseId, speaker: 'patient', text: '最近爬三层楼也会闷。' } }),
    )
    expect(deferSegRes.status, await deferSegRes.clone().text()).toBe(200)
    await runtime.agentRuntime.ambientTrigger?.waitForIdle({ workspaceId: 'workspace-demo', epoch: scenario.epoch }, visit.caseId)

    const revAfterDefer = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`,
        { headers: { cookie: doctor } },
      )).json(),
    ).changeset!.rev
    expect(revAfterDefer).toBe(revWithDxDraft)
    const deferredReview = encounterReviewResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/encounter-review`, { headers: { cookie: doctor } })).json(),
    )
    expect(deferredReview.agentWorkLog[0]!.status).toBe('completed')
    expect(deferredReview.agentWorkLog[0]!.summary).toContain('暂缓')
  }, 60_000)
})
