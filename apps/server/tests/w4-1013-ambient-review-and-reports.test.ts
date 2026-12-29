import { updateAfterReport } from './fixtures/visit-reports.ts'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  dismissClinicalChangesetResponseSchema,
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
import { getPresetDefaultEnabledModuleIds } from '../src/kernel/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/ports.ts'
import { BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID } from '../src/modules/identity/ports.ts'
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
import { commandHeaders } from './fixtures/outpatient-workflow-http-helpers.ts'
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

  it('DR-06 普通门诊存在已回报检验报告时，统一开放 viewReport 并在首次病历签署合并完成 Report Acknowledgement，且零检查普通门诊完诊不受影响', async () => {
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
    const draftInputs: unknown[] = []
    const created = await createImagingRuntime([bundleZero, bundleLab], {
      persona: true,
      ambientDraft: payload => {
        draftInputs.push(payload)
        return {
          summaryZh: '检验回报后待核对',
          proposals: ['assessment', 'disposition', 'followUp'].map(field => ({
            field, value: '结合血常规评估并复查', rationale: '核对检验指标',
            sourceKind: 'report', sourceQuote: '白细胞',
          })),
        }
      },
    })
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
    const report = reportedDetail.laboratoryRequests!.requests.find(item => item.id === issued.id)!.report!
    const latestReview = async () => encounterReviewResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${labVisit.outpatientCaseId}/encounter-review`,
      { headers: { cookie: labVisit.doctor } },
    )).json())
    await expect.poll(async () => (await latestReview()).agentWorkLog.find(run =>
      run.triggerKind === 'report-published')?.status).toBe('needs-review')
    const staged = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${labVisit.outpatientCaseId}`,
      { headers: { cookie: labVisit.doctor } },
    )).json()).changeset!.groups.find(group => group.groupKind === 'clinical-note')!
    expect(draftInputs).toContainEqual(expect.objectContaining({
      triggerKind: 'report-published',
      reports: [{
        kind: 'laboratory', title: expect.any(String), summary: expect.stringContaining('白细胞'),
        reportId: report.diagnosticReportId, version: report.diagnosticReportVersion, viewed: false,
      }],
    }))
    expect(staged.reportSummary).toBeUndefined()
    expect(staged.agentDrafts).toEqual(expect.arrayContaining(['assessment', 'disposition', 'followUp'].map(field =>
      expect.objectContaining({ fieldPath: 'clinicalNote.' + field, sourceReferences: [{
        reference: 'DiagnosticReport/' + report.diagnosticReportId, versionId: report.diagnosticReportVersion,
      }] }))))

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
    expect(noteGroup.reportSummary?.status).toBe('suggested')
    expect(noteGroup.payload.auxiliaryExamination).toBeUndefined()
    expect(noteGroup.reportSummary?.sources).toMatchObject([{
      reportId: report.diagnosticReportId, version: String(report.revisionNumber),
    }])

    // 前版已有医生结论，报告起草不会越过医生直接写回。
    const kept = dismissClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/dismiss', mutation(labVisit.doctor, {
        input: { subjectKind: 'outpatient', subjectId: labVisit.outpatientCaseId, expectedRev: changeset.rev,
          mode: 'entries', groupId: noteGroup.groupId, draftIds: noteGroup.agentDrafts.map(draft => draft.draftId) },
      }),
    )).json())
    expect(kept.data.dismissedDraftIds).toHaveLength(3)

    const reviewedRev = await updateAfterReport(runtime, labVisit.doctor, labVisit.outpatientCaseId, kept.data.changeset.rev, noteGroup.groupId)
    // Preview + sign merges Report Acknowledgement atomically
    const previewRes = await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      mutation(labVisit.doctor, {
        input: {
          subjectKind: 'outpatient',
          subjectId: labVisit.outpatientCaseId,
          expectedRev: reviewedRev,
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
          expectedRev: reviewedRev,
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

  it('DR-05 L4 Ambient Trigger 以委托 agent 主体写入 clinical-proposal（零覆写手改、拦截编造查体、单飞取消、暂停与重试），四视图诊疗回顾融合问诊与面对面双人记录', async () => {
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
                    field: 'allergyHistory',
                    value: '引用编号与原话不匹配',
                    rationale: '仅匹配原话但编号错误不可采用',
                    sourceKind: 'consultation',
                    sourceQuote: '我父亲五十四岁做过心脏支架。',
                    sourceReference: 'AmbientScribeSegment/missing.19',
                  },
                  {
                    field: 'pastHistory',
                    value: '未经证实的既往史',
                    rationale: '编造原话不得写入草稿',
                    sourceQuote: '从没有讲过的既往史',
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
    const prepared = authoredCasePackPrepareResponseSchema.parse(await prep.json())

    const waiting = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting', { headers: { cookie: doctor } })).json(),
    )
    const visit = waiting.items.find(item => item.caseId === prepared.data.handoff?.outpatientCaseId)!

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
    expect(draftPaths).not.toContain('clinicalNote.pastHistory')
    expect(draftPaths).not.toContain('clinicalNote.allergyHistory')
    const speech = ambientView.segments.find(segment => segment.speaker === 'patient')!
    expect(noteGroup.agentDrafts.find(d => d.fieldPath === 'clinicalNote.familyHistory')?.sourceReferences)
      .toEqual([{ reference: `AmbientScribeSegment/${speech.sessionId}.${speech.seq}`, versionId: '1' }])

    // Verify unified 4-view Encounter Review endpoint (all 4 views + zero Case Truth leakage)
    const reviewRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.caseId}/encounter-review`,
      { headers: { cookie: doctor } },
    )
    expect(reviewRes.status, await reviewRes.clone().text()).toBe(200)
    const review = encounterReviewResponseSchema.parse(await reviewRes.json())
    expect(review.agentWorkLog).toContainEqual(expect.objectContaining({
      triggerKind: 'ambient-scribe', inputFactVersion: 0, status: 'needs-review',
      toolCalls: expect.arrayContaining([expect.objectContaining({ name: 'submit_ambient_draft', status: 'done' })]),
      output: expect.objectContaining({ summaryZh: '根据最新问诊与面对面记录整理现病史与家族史待核对建议' }),
    }))
    expect(ambientView.segments.map(segment => segment.recordedAt)).toEqual([scenario.virtualTime, scenario.virtualTime])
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
    expect(deferredReview.agentWorkLog[0]!.status).toBe('deferred')
    expect(deferredReview.agentWorkLog[0]!.outcome).toBe('deferred-doctor-edit')
    expect(deferredReview.agentWorkLog[0]!.summary).toContain('暂缓')
    expect(deferredReview.agentWorkLog[0]!.summary).not.toContain('诊疗回顾重试')

    // 诊断草稿组只剩助手建议、医生未动过时，不算医生正在编辑，后台病历整理照常写入。
    const discardDxRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', post(doctor, {
      input: {
        subjectKind: 'outpatient',
        subjectId: visit.caseId,
        expectedRev: revAfterDefer,
        edits: [{ groupKind: 'diagnosis-set', action: 'discard-group' }],
      },
    }))
    expect(discardDxRes.status, await discardDxRes.clone().text()).toBe(200)
    const doctorContext = await runtime.identity.resolveActorContext(
      new Headers(commandHeaders(doctor)),
      'clinical-changeset.edit',
    )
    const assistantDx = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT).propose({
      context: {
        ...doctorContext,
        actorId: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID,
        actorKind: 'agent',
        delegatingActorId: doctorContext.actorId,
      },
      idempotencyKey: randomUUID(),
      body: {
        subjectKind: 'outpatient',
        subjectId: visit.caseId,
        expectedRev: revAfterDefer + 1,
        turnId: 'advice-only-diagnosis',
        proposals: [{
          groupKind: 'diagnosis-set',
          entries: [{
            fieldPath: 'diagnosis.items',
            operation: 'list-add',
            sourceReferences: [],
            value: { rowId: 'dx-advice-only', catalogItemId: 'dx-coronary-heart-disease', role: 'primary' },
          }],
        }],
      },
    }).data.changeset
    const adviceOnlyGroup = assistantDx.groups.find(group => group.groupKind === 'diagnosis-set' && group.status === 'draft')!
    expect(adviceOnlyGroup.agentDrafts).toHaveLength(1)
    expect(adviceOnlyGroup.payload).toEqual({})

    const adviceOnlySegRes = await runtime.app.request(
      '/api/his/v1/voice/ambient-scribe/manual-segment',
      post(doctor, { input: { caseId: visit.caseId, speaker: 'patient', text: '上两层楼也会有点闷。' } }),
    )
    expect(adviceOnlySegRes.status, await adviceOnlySegRes.clone().text()).toBe(200)
    await runtime.agentRuntime.ambientTrigger?.waitForIdle({ workspaceId: 'workspace-demo', epoch: scenario.epoch }, visit.caseId)
    const afterAdviceOnly = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`,
        { headers: { cookie: doctor } },
      )).json(),
    ).changeset!
    expect(afterAdviceOnly.rev).toBeGreaterThan(assistantDx.rev)
    const adviceOnlyReview = encounterReviewResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/encounter-review`, { headers: { cookie: doctor } })).json(),
    )
    expect(adviceOnlyReview.agentWorkLog[0]).toMatchObject({ status: 'needs-review' })
    expect(adviceOnlyReview.agentWorkLog[0]!.summary).not.toContain('暂缓')
    const adviceOnlyNoteGroup = afterAdviceOnly.groups.find(group => group.groupKind === 'clinical-note' && group.status === 'draft')!
    expect(adviceOnlyNoteGroup.agentDrafts.some(draft => draft.turnId === `ambient-trigger:${adviceOnlyReview.agentWorkLog[0]!.runId}`)).toBe(true)

    // 关闭期间中断的整理不能在下一次读取时仍显示为运行中。
    blockFirstAmbient = true
    const blocked = new Promise<void>(resolve => { firstBlockedStarted = resolve })
    const retry = await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/ambient-trigger/retry`, post(doctor, {}))
    const interrupted = ambientTriggerActionResponseSchema.parse(await retry.json()).run!
    await blocked
    runtime.agentRuntime.ambientTrigger!.stopAll()
    const stopped = encounterReviewResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.caseId}/encounter-review`, { headers: { cookie: doctor } },
    )).json())
    expect(stopped.agentWorkLog.find(run => run.runId === interrupted.runId)).toMatchObject({
      status: 'failed', canRetry: true, errorMessage: '后台整理服务已停止',
    })

  }, 60_000)

  it('DR-07 签署后读取回顾不触发模型，字段来源元数据区分未改 AI / 改过 AI / 医生手写，清空最后一项不回填旧来源，锁定字段不绕过手改保护，且签署后不按提交组顺序错配', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-w4-1013-provenance-'))
    let modelCalls = 0
    let ambientRound = 0
    let wall = Date.parse('2026-08-24T01:00:00Z')
    const runtime = await createTestClinMeshRuntime({
      businessNow: () => new Date(wall),
      consultationModel: 'controlled-provenance',
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          modelCalls += 1
          if (input.schemaName === 'background_draft') {
            ambientRound += 1
            if (ambientRound === 1) {
              return {
                model: input.model,
                content: JSON.stringify({
                  summaryZh: '首轮后台整理现病史与家族史',
                  proposals: [
                    {
                      field: 'presentIllness',
                      value: '快步走后胸口发紧3周，每次约3-5分钟。',
                      rationale: '整合首轮问诊信息',
                      sourceQuote: '快步走后胸口发紧大概三周',
                      sourceKind: 'consultation',
                    },
                    {
                      field: 'familyHistory',
                      value: '父亲54岁有冠心病史。',
                      rationale: '整合首轮家族史陈述',
                      sourceQuote: '我父亲54岁有心脏病。',
                      sourceKind: 'consultation',
                    },
                  ],
                }),
              }
            }
            return {
              model: input.model,
              content: JSON.stringify({
                summaryZh: '第二轮补充现病史阴性症状与家族史支架细节',
                proposals: [
                  {
                    field: 'presentIllness',
                    value: '快步走或上坡时胸骨后发紧3周，休息3-5分钟缓解，无放射痛及大汗。',
                    rationale: '增量整合患者补充的阴性症状',
                    sourceQuote: '没有放射到肩膀，也没有出冷汗',
                    sourceKind: 'consultation',
                  },
                  {
                    field: 'familyHistory',
                    value: '父亲54岁曾行冠脉支架植入术。',
                    rationale: '补充父亲支架治疗细节',
                    sourceQuote: '父亲当年放过支架。',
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
                title: '评估劳力性胸闷',
                explanation: '劳力性胸闷持续数分钟，休息缓解。',
                limitation: '仍需结合本院检验检查综合判断。',
                changeReason: '首版生成',
                guidelineClauses: [],
              }),
            }
          }
          return {
            model: input.model,
            content: JSON.stringify({ reply: '没有放射到肩膀，也没有出冷汗。' }),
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
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    const admin = await signIn(runtime)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    wall += 375
    const scenario = scenarioStateSchema.parse(
      await (await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: admin } })).json(),
    )
    expect(scenario.virtualTime).toBe('2026-08-24T01:00:00.375Z')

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

    const waiting = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting', { headers: { cookie: doctor } })).json(),
    )
    const visit = waiting.items[0]!
    expect((await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/ambient-trigger/pause`, post(doctor, { paused: true }))).status).toBe(200)
    expect((await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/actions/start-first-visit`,
      post(doctor, {
        expectedVersions: {
          [`Encounter/${visit.encounterId}`]: visit.encounterVersion,
          [`Task/${visit.taskId}`]: visit.taskVersion,
        },
        input: {},
      }),
    )).status).toBe(200)
    expect((await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/ambient-trigger/pause`, post(doctor, { paused: false }))).status).toBe(200)

    // 先验证清空最后一项字段来源后，SQL 不会回填旧来源
    const seedManualRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', post(doctor, {
      input: {
        subjectKind: 'outpatient',
        subjectId: visit.caseId,
        expectedRev: 0,
        edits: [{
          groupKind: 'clinical-note',
          operations: [{ kind: 'set', fieldPath: 'clinicalNote.assessment', value: '临时评估草稿' }],
        }],
      },
    }))
    expect(seedManualRes.status, await seedManualRes.clone().text()).toBe(200)
    const csSeeded = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`, { headers: { cookie: doctor } })).json(),
    ).changeset!
    expect(csSeeded.groups.find(g => g.groupKind === 'clinical-note')?.fieldOrigins?.['clinicalNote.assessment']?.adoptionMode).toBe('manual')
    const clearLastRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', post(doctor, {
      input: {
        subjectKind: 'outpatient',
        subjectId: visit.caseId,
        expectedRev: csSeeded.rev,
        edits: [{
          groupKind: 'clinical-note',
          operations: [{ kind: 'clear', fieldPath: 'clinicalNote.assessment' }],
        }],
      },
    }))
    expect(clearLastRes.status, await clearLastRes.clone().text()).toBe(200)
    const csCleared = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`, { headers: { cookie: doctor } })).json(),
    ).changeset!
    expect(csCleared.groups.find(g => g.groupKind === 'clinical-note')?.fieldOrigins).toBeUndefined()

    // Round 1 ambient trigger
    expect((await runtime.app.request(
      '/api/his/v1/voice/ambient-scribe/manual-segment',
      post(doctor, { input: { caseId: visit.caseId, speaker: 'patient', text: '快步走后胸口发紧大概三周，我父亲54岁有心脏病。' } }),
    )).status).toBe(200)
    await runtime.agentRuntime.ambientTrigger?.waitForIdle({ workspaceId: 'workspace-demo', epoch: scenario.epoch }, visit.caseId)

    const cs1 = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`, { headers: { cookie: doctor } })).json(),
    ).changeset!
    const group1 = cs1.groups.find(g => g.groupKind === 'clinical-note')!
    const hpiDraft1 = group1.agentDrafts.find(d => d.fieldPath === 'clinicalNote.presentIllness')!
    const famDraft1 = group1.agentDrafts.find(d => d.fieldPath === 'clinicalNote.familyHistory')!
    expect(hpiDraft1.kind).toBe('fill')
    expect(famDraft1.kind).toBe('fill')

    // Adopt both AI drafts verbatim -> fieldOrigins = ai-adopted
    const adoptRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', post(doctor, {
      input: {
        subjectKind: 'outpatient',
        subjectId: visit.caseId,
        expectedRev: cs1.rev,
        scope: 'section', draftIds: [hpiDraft1.draftId, famDraft1.draftId],
        groupId: group1.groupId,
      },
    }))
    expect(adoptRes.status, await adoptRes.clone().text()).toBe(200)

    const csAfterAdopt = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`, { headers: { cookie: doctor } })).json(),
    ).changeset!
    const adoptedGroup = csAfterAdopt.groups.find(g => g.groupKind === 'clinical-note')!
    expect(adoptedGroup.fieldOrigins?.['clinicalNote.presentIllness']?.adoptionMode).toBe('ai-adopted')
    expect(adoptedGroup.fieldOrigins?.['clinicalNote.familyHistory']?.adoptionMode).toBe('ai-adopted')

    // Doctor manually edits ONLY familyHistory (turns into ai-edited) + writes manual assessment
    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', post(doctor, {
      input: {
        subjectKind: 'outpatient',
        subjectId: visit.caseId,
        expectedRev: csAfterAdopt.rev,
        edits: [{
          groupKind: 'clinical-note',
          operations: [
            { kind: 'set', fieldPath: 'clinicalNote.familyHistory', value: '父亲54岁曾患心梗，母亲有高血压病史。' },
            { kind: 'set', fieldPath: 'clinicalNote.assessment', value: '劳力性胸闷待查，拟排除稳定性冠心病。' },
          ],
        }],
      },
    }))
    expect(editRes.status, await editRes.clone().text()).toBe(200)

    const csAfterEdit = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`, { headers: { cookie: doctor } })).json(),
    ).changeset!
    const editedGroup = csAfterEdit.groups.find(g => g.groupKind === 'clinical-note')!
    expect(editedGroup.fieldOrigins?.['clinicalNote.presentIllness']?.adoptionMode).toBe('ai-adopted')
    expect(editedGroup.fieldOrigins?.['clinicalNote.familyHistory']?.adoptionMode).toBe('ai-edited')
    expect(editedGroup.fieldOrigins?.['clinicalNote.assessment']?.adoptionMode).toBe('manual')

    // Active draft encounter-review attributes ai-adopted / ai-edited / manual accurately
    const draftReview = encounterReviewResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/encounter-review`, { headers: { cookie: doctor } })).json(),
    )
    expect(draftReview.recordChanges.find(item => item.field === 'presentIllness')).toMatchObject({
      status: 'adopted',
      sourceKind: 'ambient-trigger',
      actorLabel: '采纳后台整理',
    })
    expect(draftReview.recordChanges.find(item => item.field === 'familyHistory')).toMatchObject({
      status: 'adopted',
      sourceKind: 'ambient-trigger',
      actorLabel: '基于助手建议修改',
    })
    expect(draftReview.recordChanges.find(item => item.field === 'assessment')).toMatchObject({
      status: 'manual',
      sourceKind: 'doctor-edit',
      actorLabel: '医生手写',
    })

    // Unified businessClock injection: ambient work log timestamps match virtual clock (not wall clock)
    expect(draftReview.agentWorkLog.length).toBeGreaterThanOrEqual(1)
    expect(Date.parse(draftReview.agentWorkLog[0]!.startedAt)).toBe(Date.parse(scenario.virtualTime))

    // Round 2 ambient trigger -> locked fields MUST BOTH emit kind: 'suggestion' (no origin-based lock bypass)
    expect((await runtime.app.request(
      '/api/his/v1/voice/ambient-scribe/manual-segment',
      post(doctor, { input: { caseId: visit.caseId, speaker: 'patient', text: '没有放射到肩膀，也没有出冷汗，父亲当年放过支架。' } }),
    )).status).toBe(200)
    await runtime.agentRuntime.ambientTrigger?.waitForIdle({ workspaceId: 'workspace-demo', epoch: scenario.epoch }, visit.caseId)

    const cs2 = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`, { headers: { cookie: doctor } })).json(),
    ).changeset!
    const group2 = cs2.groups.find(g => g.groupKind === 'clinical-note')!
    const hpiDraft2 = group2.agentDrafts.find(d => d.fieldPath === 'clinicalNote.presentIllness')!
    const famDraft2 = group2.agentDrafts.find(d => d.fieldPath === 'clinicalNote.familyHistory')!
    expect(hpiDraft2.kind).toBe('suggestion')
    expect(famDraft2.kind).toBe('suggestion')
    expect(group2.payload.presentIllness).toBe('快步走后胸口发紧3周，每次约3-5分钟。')
    expect(group2.payload.familyHistory).toBe('父亲54岁曾患心梗，母亲有高血压病史。')

    const kept = dismissClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
      '/api/his/v1/clinical-changesets/actions/dismiss', post(doctor, {
        input: { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: cs2.rev,
          mode: 'entries', groupId: group2.groupId, draftIds: [hpiDraft2.draftId, famDraft2.draftId] },
      }),
    )).json())
    expect(kept.data.dismissedDraftIds.sort()).toEqual([hpiDraft2.draftId, famDraft2.draftId].sort())

    // Fill remaining required fields and sign -> signed revision diff does NOT pair by committed group index
    expect((await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', post(doctor, {
      input: {
        subjectKind: 'outpatient',
        subjectId: visit.caseId,
        expectedRev: kept.data.changeset.rev,
        edits: [{
          groupKind: 'clinical-note',
          operations: [
            { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: '劳力性胸闷3周' },
            { kind: 'set', fieldPath: 'clinicalNote.physicalExamination', value: '双肺呼吸音清，心律齐。' },
            { kind: 'set', fieldPath: 'clinicalNote.disposition', value: '完善心电图及血脂评估。' },
            { kind: 'set', fieldPath: 'clinicalNote.followUp', value: '静息胸痛立即急诊。' },
          ],
        }],
      },
    }))).status).toBe(200)

    const csReady = readClinicalChangesetResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`, { headers: { cookie: doctor } })).json(),
    ).changeset!
    const readyNote = csReady.groups.find(g => g.groupKind === 'clinical-note')!
    const previewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', post(doctor, {
      input: {
        subjectKind: 'outpatient',
        subjectId: visit.caseId,
        expectedRev: csReady.rev,
        selectedGroupIds: [readyNote.groupId],
      },
    }))
    expect(previewRes.status, await previewRes.clone().text()).toBe(200)
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())
    const signRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', post(doctor, {
      input: {
        subjectKind: 'outpatient',
        subjectId: visit.caseId,
        expectedRev: csReady.rev,
        selectedGroupIds: [readyNote.groupId],
        previewDigest: preview.payloadDigest,
      },
    }))
    expect(signRes.status, await signRes.clone().text()).toBe(200)

    const callsBeforeReview = modelCalls
    const review = encounterReviewResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/encounter-review`, { headers: { cookie: doctor } })).json(),
    )
    expect(modelCalls).toBe(callsBeforeReview)
    expect(review.recordChanges.filter(item => item.groupId === readyNote.groupId && item.id.startsWith('signed:')))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ field: 'familyHistory', actorLabel: '医生签署 · 第 1 版 · 基于助手建议修改' }),
        expect.objectContaining({ field: 'assessment', actorLabel: '医生签署 · 第 1 版 · 医生手写' }),
      ]))
    const signedHpi = review.recordChanges.find(item => item.field === 'presentIllness' && item.id.startsWith('signed:'))
    expect(signedHpi).toMatchObject({
      status: 'adopted',
      sourceKind: 'ambient-trigger',
      groupId: readyNote.groupId,
      actorLabel: '医生签署 · 第 1 版 · 采纳后台整理',
    })

    // Timeline timestamps must be monotonically non-decreasing numerically
    const timelineMs = review.timeline.map(entry => Date.parse(entry.at))
    for (let i = 1; i < timelineMs.length; i += 1) {
      expect(timelineMs[i]).toBeGreaterThanOrEqual(timelineMs[i - 1]!)
    }
  }, 60_000)

  it('诊疗回顾时间线按数值时间戳排序，跨时区偏移（+08:00 与 Z）不按字典序错排', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-w4-1013-tz-sort-'))
    const runtime = await createTestClinMeshRuntime({
      consultationModel: 'controlled-tz',
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          return {
            model: input.model,
            content: JSON.stringify({ reply: '合成患者回复。' }),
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
          participation: 'ai',
          handoff: 'automatic',
        },
      },
    }))
    expect(prep.status, await prep.clone().text()).toBe(200)
    const waiting = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting', { headers: { cookie: doctor } })).json(),
    )
    const visit = waiting.items[0]!
    expect((await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/actions/start-first-visit`,
      post(doctor, {
        expectedVersions: {
          [`Encounter/${visit.encounterId}`]: visit.encounterVersion,
          [`Task/${visit.taskId}`]: visit.taskVersion,
        },
        input: {},
      }),
    )).status).toBe(200)
    const caseId = visit.caseId
    const detail1 = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie: doctor } })).json(),
    )

    // 先推进到 +08:00 时刻写入第一条文本问诊（此时时间戳形如 ...T09:05:00+08:00）
    const baseMs = Date.parse(scenario.virtualTime)
    const earlierSh = new Date(baseMs + 5 * 60_000 + 8 * 60 * 60_000).toISOString().replace('Z', '+08:00')
    const laterUtc = new Date(baseMs + 30 * 60_000).toISOString() // UTC Z 字典序早于 +08:00，但绝对时间更晚 25 分钟
    expect(laterUtc.localeCompare(earlierSh)).toBeLessThan(0)
    expect(Date.parse(laterUtc)).toBeGreaterThan(Date.parse(earlierSh))

    const adv1 = await runtime.app.request(`/api/sim/v1/scenario-runs/${scenario.scenarioRunId}/actions/advance-time`, post(admin, {
      input: {
        expectedVirtualTime: scenario.virtualTime,
        targetVirtualTime: earlierSh,
      },
    }))
    expect(adv1.status, await adv1.clone().text()).toBe(200)
    const ask1 = await runtime.app.request(`/api/his/v1/encounters/${detail1.encounter.id}/actions/ask-consultation-question`, post(doctor, {
      expectedVersions: {
        [`Encounter/${detail1.encounter.id}`]: detail1.encounter.versionId,
        [`Task/${detail1.taskId}`]: detail1.taskVersion,
      },
      input: {
        expectedConsultationVersion: detail1.consultation?.version ?? 1,
        message: '第一问（+08:00 较早时刻）',
      },
    }))
    expect(ask1.status, await ask1.clone().text()).toBe(200)

    // 再推进到更晚的 UTC Z 时刻写入第二条文本问诊
    const adv2 = await runtime.app.request(`/api/sim/v1/scenario-runs/${scenario.scenarioRunId}/actions/advance-time`, post(admin, {
      input: {
        expectedVirtualTime: earlierSh,
        targetVirtualTime: laterUtc,
      },
    }))
    expect(adv2.status, await adv2.clone().text()).toBe(200)
    const detail2 = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie: doctor } })).json(),
    )
    const ask2 = await runtime.app.request(`/api/his/v1/encounters/${detail2.encounter.id}/actions/ask-consultation-question`, post(doctor, {
      expectedVersions: {
        [`Encounter/${detail2.encounter.id}`]: detail2.encounter.versionId,
        [`Task/${detail2.taskId}`]: detail2.taskVersion,
      },
      input: {
        expectedConsultationVersion: detail2.consultation?.version ?? 1,
        message: '第二问（UTC Z 较晚时刻）',
      },
    }))
    expect(ask2.status, await ask2.clone().text()).toBe(200)

    const review = encounterReviewResponseSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/encounter-review`, { headers: { cookie: doctor } })).json(),
    )
    const doctorQuestions = review.timeline
      .filter(entry => entry.body.startsWith('第一问') || entry.body.startsWith('第二问'))
      .map(entry => entry.body)
    expect(doctorQuestions).toEqual(['第一问（+08:00 较早时刻）', '第二问（UTC Z 较晚时刻）'])
    // 验证时间线全量按数值时间戳单调非递减
    const timelineMs = review.timeline.map(entry => Date.parse(entry.at))
    for (let i = 1; i < timelineMs.length; i += 1) {
      expect(timelineMs[i]).toBeGreaterThanOrEqual(timelineMs[i - 1]!)
    }
  }, 60_000)

  it('裁剪装配未启用 diagnostics 模块时，agent-runtime 不注册报告已阅钩子且正常启动', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-trimmed-no-diag-'))
    const enabledModules = getPresetDefaultEnabledModuleIds({ preset: 'specialist-lite' })
    expect(enabledModules).toContain('agent-runtime')
    expect(enabledModules).not.toContain('diagnostics')

    const runtime = await createClinMeshRuntime({
      assembly: {
        preset: 'specialist-lite',
        enabledModules,
      },
      authBaseUrl: 'http://localhost',
      authSecret: 'synthetic-auth-key-at-least-32-characters',
      cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
      databasePath: join(root, 'trimmed.sqlite'),
      demoPassword: 'Synthetic-Demo-Password-2026!',
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    expect(runtime.moduleHost.bootedModules).toContain('agent-runtime')
    expect(runtime.moduleHost.bootedModules).not.toContain('diagnostics')
    const signInRes = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        email: 'admin@demo.clinmesh.local',
        password: 'Synthetic-Demo-Password-2026!',
      }),
    })
    expect(signInRes.status).toBe(200)
    const admin = (signInRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const scenario = scenarioStateSchema.parse(
      await (await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: admin } })).json(),
    )
    expect(scenario.virtualTime).toBeTruthy()
  }, 60_000)
})
