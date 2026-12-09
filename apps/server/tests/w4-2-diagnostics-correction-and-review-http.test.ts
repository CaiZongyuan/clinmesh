import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { agentClientSchema } from '@clinmesh/contracts/agent'
import {
  listCareTeamAssignmentsResponseSchema,
  transferCareTeamResponseSchema,
} from '@clinmesh/contracts/care-team'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  acknowledgeExaminationReportResponseSchema,
  acknowledgeImagingReportResponseSchema,
  acknowledgeLaboratoryReportResponseSchema,
  acknowledgePathologyReportResponseSchema,
  apiErrorSchema,
  correctExaminationReportResponseSchema,
  correctImagingReportResponseSchema,
  correctLaboratoryReportResponseSchema,
  correctPathologyReportResponseSchema,
  doctorCaseDetailSchema,
  examinationRequestDraftResponseSchema,
  imagingRequestDraftResponseSchema,
  issueExaminationRequestResponseSchema,
  issueImagingRequestResponseSchema,
  issueLaboratoryRequestResponseSchema,
  issuePathologyRequestResponseSchema,
  laboratoryRequestDraftResponseSchema,
  laboratoryServiceSnapshotSchema,
  pathologyRequestDraftResponseSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import {
  inpatientInvestigationResponseSchema,
  inpatientInvestigationsSchema,
} from '@clinmesh/contracts/inpatient-investigations'
import {
  createStaffAccountResponseSchema,
  staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DIAGNOSTICS_PORT,
  DIAGNOSTICS_REPORT_CORRECTED_HOOK,
  DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  type DiagnosticsReportCorrectedHookPayload,
  type DiagnosticsReportPublishedHookPayload,
} from '../src/modules/diagnostics/ports.ts'
import { installSyntheticImagingAssets } from './fixtures/imaging-catalog.ts'
import {
  acuteBronchitis,
  caseBundle,
  createImagingRuntime,
  generateCase,
  mutation,
  prepareImaging,
  signIn,
  snomed,
  startConsultation,
} from './fixtures/imaging-scenario.ts'
import { addSecondaryInpatientWard } from './fixtures/inpatient-secondary-ward.ts'
import { defaultOutpatientGateDocument, satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { installSyntheticPathologySlides } from './fixtures/pathology-catalog.ts'
import { breastCaseBundle, preparePathology } from './fixtures/pathology-scenario.ts'
import { payOutpatientInvestigation } from './fixtures/pay-outpatient-investigation.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup()
  }
})

async function setupFourDiagnosticsVisit() {
  const source = breastCaseBundle({ name: '四类医技更正合成患者' })
  const examBundle = caseBundle({
    gender: 'male',
    index: [{ ...acuteBronchitis, resourceType: 'Condition' }],
    name: '功能检查更正合成患者',
  })
  examBundle.entry = examBundle.entry.filter(entry => entry.resource.id !== 'prior-fact-0')
  const created = await createImagingRuntime([{
    ...source,
    entry: [
      ...source.entry,
      {
        fullUrl: 'urn:uuid:w4-2-fever',
        resource: {
          resourceType: 'Condition',
          id: 'w4-2-fever',
          code: { coding: [{ system: snomed, code: '386661006', display: '发热' }] },
          encounter: { reference: 'urn:uuid:index-encounter' },
          subject: { reference: 'urn:uuid:patient' },
          recordedDate: '2026-06-01T10:05:00+08:00',
        },
      },
      {
        fullUrl: 'urn:uuid:w4-2-wbc',
        resource: {
          resourceType: 'Observation',
          id: 'w4-2-wbc',
          status: 'final',
          code: { coding: [{ system: 'http://loinc.org', code: '6690-2', display: '白细胞计数' }] },
          subject: { reference: 'urn:uuid:patient' },
          encounter: { reference: 'urn:uuid:index-encounter' },
          effectiveDateTime: '2026-06-01T10:10:00+08:00',
          valueQuantity: { value: 7.2, unit: '10^9/L', system: 'http://unitsofmeasure.org', code: '10*9/L' },
        },
      },
    ],
  }, examBundle], { persona: true })
  const { runtime } = created
  cleanups.push(async () => {
    await runtime.close()
    await rm(created.directory, { recursive: true, force: true })
  })

  await installSyntheticImagingAssets({
    assetDirectory: created.assetDirectory,
    catalogDirectory: created.catalogDirectory,
    assets: [{ assetId: 'w4-2-radiograph', examCode: 'chest-radiograph', reportRevisions: 3 }],
    matching: {
      codeSystem: snomed,
      ruleVersion: 1,
      schemaVersion: 1,
      sourceExamCodes: {},
      uncoveredConditions: [],
      profiles: [{
        ageRange: [18, 90],
        indexConditionCodes: ['386661006'],
        finding: 'negative',
        sex: 'female',
        id: 'w4-2-chest',
        label: '合成四类更正胸片',
        assets: { 'chest-radiograph': 'w4-2-radiograph' },
      }],
    },
  })
  await installSyntheticPathologySlides({
    assetDirectory: created.pathologyAssetDirectory,
    catalogDirectory: created.pathologyCatalogDirectory,
    slides: [{ assetId: 'w4-2-slide', reportRevisions: 3 }],
  })

  const adminCookie = await signIn(runtime)
  const ctxRes = await runtime.app.request('/api/auth/context', { headers: { cookie: adminCookie } })
  expect(ctxRes.status).toBe(200)
  const actor = sessionContextSchema.parse(await ctxRes.json()).actor
  const concept = {
    id: 'loinc:synthetic:6690-2',
    system: 'http://loinc.org',
    code: '6690-2',
    display: '白细胞计数',
    version: '2.83',
    sourceLocator: 'synthetic:loinc:6690-2',
  }
  const laboratoryService = laboratoryServiceSnapshotSchema.parse({
    id: 'synthetic-w4-2-wbc',
    version: 1,
    serviceKind: 'laboratory',
    doctorOrderable: true,
    localCode: 'SYN-W4-2-WBC',
    nameZh: '合成白细胞计数',
    referenceConcept: concept,
    referenceReleaseId: 'synthetic-w4-2-release',
    componentServiceIds: [],
    executingDepartmentId: 'department-laboratory',
    allowedIndicationCodes: ['clinical-assessment'],
    specimen: { code: '119297000', display: '血液标本' },
    tatMinutes: 20,
    priceFen: 800,
    outpatientBilling: {
      id: 'synthetic-w4-2-wbc-price',
      version: 1,
      priceFen: 800,
      currency: 'CNY',
      unit: '项目',
      source: 'synthetic-w4-2-fixture',
      effectiveOn: '2026-08-24',
    },
    reportDefinition: {
      conclusionTemplate: '白细胞计数结果已完成。',
      results: [{
        referenceConcept: concept,
        valueType: 'quantity',
        referenceRange: { low: 4, high: 10, text: '4.0-10.0 x10^9/L' },
        unit: { system: 'http://unitsofmeasure.org', code: '10*9/L', display: '10^9/L' },
      }],
    },
  })
  runtime.database.driver.prepare(`
    INSERT INTO hospital_service_catalog
      (workspace_id, epoch, service_id, code, name_zh, name_en, version, active, config_json)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)
  `).run(
    actor.workspaceId,
    actor.epoch,
    laboratoryService.id,
    laboratoryService.localCode,
    laboratoryService.nameZh,
    laboratoryService.nameZh,
    JSON.stringify({ laboratoryService, availableScopes: ['outpatient'] }),
  )

  const sourceCaseId = await generateCase(runtime, adminCookie)
  const examSourceCaseId = await generateCase(runtime, adminCookie)
  await prepareImaging(runtime, adminCookie, [sourceCaseId])
  await preparePathology(runtime, adminCookie, [sourceCaseId])
  const visit = await startConsultation(runtime, adminCookie, sourceCaseId)
  const examVisit = await startConsultation(runtime, adminCookie, examSourceCaseId)
  const gate = await satisfyOutpatientOrderPrerequisites(runtime, visit.doctor, visit.outpatientCaseId)
  const examGate = await satisfyOutpatientOrderPrerequisites(runtime, examVisit.doctor, examVisit.outpatientCaseId)
  const expectedVersions = { [`Encounter/${visit.encounterId}`]: gate.encounterVersion }
  const examExpectedVersions = { [`Encounter/${examVisit.encounterId}`]: examGate.encounterVersion }

  const kinds = ['laboratory', 'imaging', 'pathology', 'examination'] as const
  for (const kind of kinds) {
    const targetVisit = kind === 'examination' ? examVisit : visit
    const targetExpectedVersions = kind === 'examination' ? examExpectedVersions : expectedVersions
    const input = kind === 'laboratory'
      ? { catalogItemId: laboratoryService.id, indicationCode: 'clinical-assessment', expectedDraftVersion: 0 }
      : kind === 'imaging'
        ? { serviceId: 'imaging-chest-radiograph', indication: '合成更正闭环验证', expectedDraftVersion: 0 }
        : kind === 'examination'
          ? { serviceId: 'examination-ecg-12-lead', indication: '合成心电图更正验证', expectedDraftVersion: 0 }
          : {
              serviceId: 'pathology-breast-slide-consultation',
              sourceProcedureReference: 'urn:uuid:procedure-0',
              purpose: '合成既往切片复核更正验证',
              expectedDraftVersion: 0,
            }
    const draftRes = await runtime.app.request(
      `/api/his/v1/encounters/${targetVisit.encounterId}/${kind}-request/draft`,
      mutation(targetVisit.doctor, { expectedVersions: targetExpectedVersions, input }, 'PUT'),
    )
    expect(draftRes.status, await draftRes.clone().text()).toBe(200)
    const draftSchema = {
      laboratory: laboratoryRequestDraftResponseSchema,
      imaging: imagingRequestDraftResponseSchema,
      pathology: pathologyRequestDraftResponseSchema,
      examination: examinationRequestDraftResponseSchema,
    }[kind]
    const { draftVersion } = draftSchema.parse(await draftRes.json()).data
    const issueRes = await runtime.app.request(
      `/api/his/v1/encounters/${targetVisit.encounterId}/${kind}-request/actions/issue`,
      mutation(targetVisit.doctor, { expectedVersions: targetExpectedVersions, input: { expectedDraftVersion: draftVersion } }),
    )
    expect(issueRes.status, await issueRes.clone().text()).toBe(200)
    const issueSchema = {
      laboratory: issueLaboratoryRequestResponseSchema,
      imaging: issueImagingRequestResponseSchema,
      pathology: issuePathologyRequestResponseSchema,
      examination: issueExaminationRequestResponseSchema,
    }[kind]
    const { request } = issueSchema.parse(await issueRes.json()).data
    await payOutpatientInvestigation(runtime, {
      caseId: targetVisit.outpatientCaseId,
      category: kind,
      chargeItemId: request.billing!.chargeItemId,
    })
  }
  while ((await runtime.dispatcher.dispatchOnce()) !== undefined) {}

  const readCase = async (caseId = visit.outpatientCaseId, cookie = visit.doctor) => {
    const res = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, {
      headers: { cookie },
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return doctorCaseDetailSchema.parse(await res.json())
  }

  return {
    adminCookie,
    doctorCookie: visit.doctor,
    encounterId: visit.encounterId,
    examCaseId: examVisit.outpatientCaseId,
    examCompositionId: examGate.compositionId,
    examCompositionVersion: examGate.compositionVersion,
    examEncounterId: examVisit.encounterId,
    outpatientCaseId: visit.outpatientCaseId,
    readCase,
    runtime,
  }
}

describe('Preview W4-2｜四类医技更正、同事务钩子与功能检查更正', () => {
  it('四类更正统一产出 corrected 报告、发射同事务钩子、支持连续更正与已阅，并拒绝被取代的旧报告', async () => {
    const { adminCookie, doctorCookie, examCaseId, outpatientCaseId, readCase, runtime } = await setupFourDiagnosticsVisit()
    const publishedHooks: DiagnosticsReportPublishedHookPayload[] = []
    const correctedHooks: DiagnosticsReportCorrectedHookPayload[] = []
    runtime.commands.inTransactionHooks.declareModule({
      id: 'lakehouse',
      layer: 4,
      subscribesHooks: [DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REPORT_CORRECTED_HOOK],
    })
    const unregisterPublished = runtime.commands.inTransactionHooks.register(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
      subscriberModuleId: 'lakehouse',
      handler: (payload) => { publishedHooks.push(payload) },
    })
    const unregisterCorrected = runtime.commands.inTransactionHooks.register(DIAGNOSTICS_REPORT_CORRECTED_HOOK, {
      subscriberModuleId: 'lakehouse',
      handler: (payload) => { correctedHooks.push(payload) },
    })
    cleanups.push(async () => {
      unregisterPublished()
      unregisterCorrected()
    })

    const initialDetail = await readCase(outpatientCaseId)
    const initialExamDetail = await readCase(examCaseId)
    const caseIdForKind = (kind: 'laboratory' | 'imaging' | 'pathology' | 'examination') => (
      kind === 'examination' ? examCaseId : outpatientCaseId
    )
    const initialRequests = {
      laboratory: initialDetail.laboratoryRequests!.requests[0]!,
      imaging: initialDetail.imagingRequests!.requests[0]!,
      pathology: initialDetail.pathologyRequests!.requests[0]!,
      examination: initialExamDetail.examinationRequests!.requests[0]!,
    }
    for (const kind of ['laboratory', 'imaging', 'pathology', 'examination'] as const) {
      expect(initialRequests[kind].report?.status, kind).toBe('final')
    }

    const correctOnce = async (
      kind: 'laboratory' | 'imaging' | 'pathology' | 'examination',
      request: { id: string; version: number; report: { diagnosticReportId: string; diagnosticReportVersion: string } },
      round: 1 | 2,
      cookie = adminCookie,
    ) => {
      const baseExpectedVersions = {
        [`DiagnosticReport/${request.report.diagnosticReportId}`]: request.report.diagnosticReportVersion,
      }
      const body = kind === 'laboratory'
        ? {
            expectedVersions: baseExpectedVersions,
            input: {
              conclusion: round === 1 ? '第一次更正：白细胞复核为 8.1。' : '第二次更正：白细胞复核为 7.8。',
              expectedRequestVersion: request.version,
              reason: round === 1 ? '仪器校准后第一次更正' : '复查标本后第二次更正',
              results: [{ code: '6690-2', value: round === 1 ? 8.1 : 7.8 }],
            },
          }
        : kind === 'examination'
          ? {
              expectedVersions: baseExpectedVersions,
              input: {
                conclusion: round === 1 ? '第一次更正：窦性心律，心率 78 次/分。' : '第二次更正：窦性心律，偶发房早。',
                expectedRequestVersion: request.version,
                reason: round === 1 ? '复核心电图波形第一次更正' : '复核节律条第二次更正',
                results: [{
                  code: 'ventricular-rate',
                  display: '心室率',
                  interpretation: 'normal' as const,
                  referenceRange: { low: 60, high: 100, text: '60-100 bpm' },
                  unit: { code: '/min', display: '次/分', system: 'http://unitsofmeasure.org' as const },
                  value: round === 1 ? 78 : 82,
                }],
              },
            }
          : {
              expectedVersions: baseExpectedVersions,
              input: {
                expectedRequestVersion: request.version,
                reason: round === 1 ? '复核诊断措辞第一次更正' : '复核诊断措辞第二次更正',
                reportRevision: round + 1,
              },
            }
      return runtime.app.request(
        `/api/his/v1/${kind}-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/correct`,
        mutation(cookie, body),
      )
    }

    const correctSchemas = {
      laboratory: correctLaboratoryReportResponseSchema,
      imaging: correctImagingReportResponseSchema,
      pathology: correctPathologyReportResponseSchema,
      examination: correctExaminationReportResponseSchema,
    }
    const ackSchemas = {
      laboratory: acknowledgeLaboratoryReportResponseSchema,
      imaging: acknowledgeImagingReportResponseSchema,
      pathology: acknowledgePathologyReportResponseSchema,
      examination: acknowledgeExaminationReportResponseSchema,
    }

    // 1. 四类首次更正：final -> corrected
    const v1ReportIds: Record<'laboratory' | 'imaging' | 'pathology' | 'examination', { id: string; version: string; reqId: string }> = {
      laboratory: {
        id: initialRequests.laboratory.report!.diagnosticReportId,
        version: initialRequests.laboratory.report!.diagnosticReportVersion,
        reqId: initialRequests.laboratory.id,
      },
      imaging: {
        id: initialRequests.imaging.report!.diagnosticReportId,
        version: initialRequests.imaging.report!.diagnosticReportVersion,
        reqId: initialRequests.imaging.id,
      },
      pathology: {
        id: initialRequests.pathology.report!.diagnosticReportId,
        version: initialRequests.pathology.report!.diagnosticReportVersion,
        reqId: initialRequests.pathology.id,
      },
      examination: {
        id: initialRequests.examination.report!.diagnosticReportId,
        version: initialRequests.examination.report!.diagnosticReportVersion,
        reqId: initialRequests.examination.id,
      },
    }

    for (const kind of ['laboratory', 'imaging', 'pathology', 'examination'] as const) {
      publishedHooks.length = 0
      correctedHooks.length = 0
      const req = initialRequests[kind]
      const res = await correctOnce(kind, { id: req.id, version: req.version, report: req.report! }, 1)
      expect(res.status, `${kind} round 1: ${await res.clone().text()}`).toBe(200)
      const parsed = correctSchemas[kind].parse(await res.json())
      expect(parsed.data.previousDiagnosticReportId).toBe(req.report!.diagnosticReportId)
      expect(parsed.data.status).toBe('reported')

      // 校验 FHIR DiagnosticReport 状态为 corrected
      const fhirReportRes = await runtime.app.request(
        `/fhir/R5/DiagnosticReport/${parsed.data.diagnosticReportId}`,
        { headers: { cookie: doctorCookie } },
      )
      expect(fhirReportRes.status).toBe(200)
      const fhirReport = fhirResourceSchema.parse(await fhirReportRes.json())
      expect(fhirReport.status).toBe('corrected')

      // 校验同事务发布了两个钩子
      expect(publishedHooks).toHaveLength(1)
      expect(publishedHooks[0]).toMatchObject({
        kind,
        caseId: caseIdForKind(kind),
        reportReference: `DiagnosticReport/${parsed.data.diagnosticReportId}/_history/1`,
      })
      expect(correctedHooks).toHaveLength(1)
      expect(correctedHooks[0]).toMatchObject({
        kind,
        requestId: req.id,
        caseId: caseIdForKind(kind),
        previousReportReference: `DiagnosticReport/${req.report!.diagnosticReportId}/_history/${req.report!.diagnosticReportVersion}`,
        reportReference: `DiagnosticReport/${parsed.data.diagnosticReportId}/_history/1`,
        status: 'corrected',
      })

      // 校验 Provenance 记录修订链
      const provRes = await runtime.app.request(
        `/fhir/R5/Provenance/${parsed.data.provenanceId}`,
        { headers: { cookie: doctorCookie } },
      )
      expect(provRes.status).toBe(200)
      const prov = fhirResourceSchema.parse(await provRes.json())
      expect(prov.entity).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'revision',
            what: { reference: `DiagnosticReport/${req.report!.diagnosticReportId}` },
          }),
        ]),
      )
    }

    // 2. 读病例详情：四类当前报告均为 corrected (revisionNumber=2)，previousReports 包含 v1 (final)
    const afterRound1 = await readCase(outpatientCaseId)
    const afterRound1Exam = await readCase(examCaseId)
    for (const kind of ['laboratory', 'imaging', 'pathology', 'examination'] as const) {
      const req = (kind === 'examination' ? afterRound1Exam : afterRound1)[`${kind}Requests`]!.requests[0]!
      expect(req.report?.status, kind).toBe('corrected')
      expect(req.report?.revisionNumber, kind).toBe(2)
      expect(req.report?.revisionOfDiagnosticReportId, kind).toBe(v1ReportIds[kind].id)
      expect(req.previousReports, kind).toHaveLength(1)
      expect(req.previousReports[0]?.status, kind).toBe('final')

      // 被取代的 v1 旧报告不能更正也不能已阅
      const staleCorrectRes = await correctOnce(kind, {
        id: req.id,
        version: req.version,
        report: { diagnosticReportId: v1ReportIds[kind].id, diagnosticReportVersion: v1ReportIds[kind].version },
      }, 2)
      expect(staleCorrectRes.status, `${kind} stale correct`).toBe(409)

      const staleAckRes = await runtime.app.request(
        `/api/his/v1/${kind}-requests/${req.id}/reports/${v1ReportIds[kind].id}/actions/acknowledge`,
        mutation(doctorCookie, {
          expectedVersions: { [`DiagnosticReport/${v1ReportIds[kind].id}`]: v1ReportIds[kind].version },
          input: { expectedRequestVersion: req.version },
        }),
      )
      expect(staleAckRes.status, `${kind} stale ack`).toBe(409)

      // 对 v2 (corrected) 报告可以已阅
      const ackRes = await runtime.app.request(
        `/api/his/v1/${kind}-requests/${req.id}/reports/${req.report!.diagnosticReportId}/actions/acknowledge`,
        mutation(doctorCookie, {
          expectedVersions: { [`DiagnosticReport/${req.report!.diagnosticReportId}`]: req.report!.diagnosticReportVersion },
          input: { expectedRequestVersion: req.version },
        }),
      )
      expect(ackRes.status, `${kind} v2 ack: ${await ackRes.clone().text()}`).toBe(200)
      ackSchemas[kind].parse(await ackRes.json())
    }

    // 3. 连续更正：corrected -> corrected (v3)，且已阅过的 v2 被取代后不能再更正或已阅
    const afterAckV2 = await readCase(outpatientCaseId)
    const afterAckV2Exam = await readCase(examCaseId)
    for (const kind of ['laboratory', 'imaging', 'pathology', 'examination'] as const) {
      const req = (kind === 'examination' ? afterAckV2Exam : afterAckV2)[`${kind}Requests`]!.requests[0]!
      const v2Report = req.report!
      const res = await correctOnce(kind, { id: req.id, version: req.version, report: v2Report }, 2)
      expect(res.status, `${kind} round 2: ${await res.clone().text()}`).toBe(200)
      const parsed = correctSchemas[kind].parse(await res.json())
      expect(parsed.data.previousDiagnosticReportId).toBe(v2Report.diagnosticReportId)

      const afterRound2 = await readCase(caseIdForKind(kind))
      const latestReq = afterRound2[`${kind}Requests`]!.requests[0]!
      expect(latestReq.report?.status, kind).toBe('corrected')
      expect(latestReq.report?.revisionNumber, kind).toBe(3)
      expect(latestReq.previousReports.map(item => item.status)).toEqual(['final', 'corrected'])

      // 已阅过的 v2 被取代后不能再已阅，也不能再更正
      const staleV2Ack = await runtime.app.request(
        `/api/his/v1/${kind}-requests/${latestReq.id}/reports/${v2Report.diagnosticReportId}/actions/acknowledge`,
        mutation(doctorCookie, {
          expectedVersions: { [`DiagnosticReport/${v2Report.diagnosticReportId}`]: v2Report.diagnosticReportVersion },
          input: { expectedRequestVersion: latestReq.version },
        }),
      )
      expect(staleV2Ack.status, `${kind} superseded v2 ack`).toBe(409)

      const staleV2Correct = await correctOnce(kind, {
        id: latestReq.id,
        version: latestReq.version,
        report: v2Report,
      }, 2)
      expect(staleV2Correct.status, `${kind} superseded v2 correct`).toBe(409)
    }

    // 4. 事实总账把 corrected 报告派生为 recordStatus='corrected' 且参与评分与红线
    const ledgerRes = await runtime.app.request(
      `/api/his/v1/outpatient/cases/${outpatientCaseId}/clinical-fact-ledger`,
      { headers: { cookie: doctorCookie } },
    )
    expect(ledgerRes.status, await ledgerRes.clone().text()).toBe(200)
    const ledger = clinicalFactLedgerSchema.parse(await ledgerRes.json())
    const correctedLabFacts = ledger.facts.filter(f => f.itemCode.code === '6690-2' && f.recordStatus === 'corrected')
    expect(correctedLabFacts.length).toBeGreaterThan(0)
    expect(correctedLabFacts.every(f => f.eligibleForScoringAndRedLine)).toBe(true)
  })

  it('examination-report.correct 仅允许人类管理员按报告编号调用，拒绝其他岗位、智能体与不匹配报告编号', async () => {
    const { adminCookie, doctorCookie, examCaseId, readCase, runtime } = await setupFourDiagnosticsVisit()
    const detail = await readCase(examCaseId)
    const examReq = detail.examinationRequests!.requests[0]!
    expect(examReq.status, JSON.stringify(examReq)).toBe('reported')
    const report = examReq.report!
    const correctBody = {
      expectedVersions: { [`DiagnosticReport/${report.diagnosticReportId}`]: report.diagnosticReportVersion },
      input: {
        conclusion: '更正后功能检查结论。',
        expectedRequestVersion: examReq.version,
        reason: '核对原始记录后更正',
        results: [{
          code: 'ventricular-rate',
          display: '心室率',
          interpretation: 'normal' as const,
          referenceRange: { low: 60, high: 100, text: '60-100 bpm' },
          unit: { code: '/min', display: '次/分', system: 'http://unitsofmeasure.org' as const },
          value: 74,
        }],
      },
    }

    // 1. 门诊医生被拒 403 ROLE_NOT_ALLOWED
    const doctorRes = await runtime.app.request(
      `/api/his/v1/examination-requests/${examReq.id}/reports/${report.diagnosticReportId}/actions/correct`,
      mutation(doctorCookie, correctBody),
    )
    expect(doctorRes.status).toBe(403)
    expect(apiErrorSchema.parse(await doctorRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 2. 管理员调用不存在/不匹配的报告编号被任务关联裁决拒绝 403 ROLE_NOT_ALLOWED
    const wrongReportRes = await runtime.app.request(
      `/api/his/v1/examination-requests/${examReq.id}/reports/non-existent-report/actions/correct`,
      mutation(adminCookie, {
        ...correctBody,
        expectedVersions: { 'DiagnosticReport/non-existent-report': '1' },
      }),
    )
    expect(wrongReportRes.status).toBe(403)
    expect(apiErrorSchema.parse(await wrongReportRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 3. 智能体 assist Grant 调用 examination-report.correct 被拒（拒绝签发或调用）
    const clientRes = await runtime.app.request('/api/agent/v1/clients', mutation(adminCookie, {
      name: 'w4-2-assist-agent',
    }))
    expect(clientRes.status, await clientRes.clone().text()).toBe(200)
    const { agentClientId } = agentClientSchema.parse(await clientRes.json())
    const grantRes = await runtime.app.request('/api/agent/v1/grants', mutation(adminCookie, {
      agentClientId,
      operationIds: ['examination-report.correct'],
      practitionerRoleId: 'practitioner-role-administrator',
      purpose: 'assist',
      ttlSeconds: 300,
    }))
    expect(grantRes.status, await grantRes.clone().text()).toBe(403)
    expect(apiErrorSchema.parse(await grantRes.json()).error.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')
  })
})

async function createActivatedStaffDoctor(input: {
  readonly runtime: Awaited<ReturnType<typeof createImagingRuntime>>['runtime']
  readonly adminCookie: string
  readonly displayName: string
  readonly email: string
  readonly roleAssignment:
    | { readonly roleCode: 'outpatient-doctor'; readonly departmentId: string }
    | { readonly roleCode: 'inpatient-doctor'; readonly departmentId: string; readonly wardId: string }
}) {
  const password = 'Synthetic-Demo-Password-2026!'
  const createRes = await input.runtime.app.request('/api/his/v1/identity/staff-accounts', mutation(input.adminCookie, {
    input: {
      displayName: input.displayName,
      email: input.email,
      roleAssignments: [input.roleAssignment],
    },
  }))
  expect(createRes.status, await createRes.clone().text()).toBe(200)
  const created = createStaffAccountResponseSchema.parse(await createRes.json()).data
  const activateRes = await input.runtime.app.request('/api/auth/staff-activation/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({
      activationCode: created.activationCode,
      password,
    }),
  })
  expect(activateRes.status, await activateRes.clone().text()).toBe(200)
  staffActivationCompleteResponseSchema.parse(await activateRes.json())
  const cookie = await signIn(input.runtime, input.email)
  const ctxRes = await input.runtime.app.request('/api/auth/context', { headers: { cookie } })
  expect(ctxRes.status).toBe(200)
  const actor = sessionContextSchema.parse(await ctxRes.json()).actor
  return {
    actor,
    cookie,
    practitionerId: actor.practitionerId!,
    practitionerRoleId: created.roles[0]!.practitionerRoleId,
  }
}

describe('Preview W4-2｜已阅权限改为访问裁决、复核授权扩展点与重复已阅幂等', () => {
  it('门诊转交后由当前生效主诊已阅、交班只读原主诊与其他医生返回 403，且任何有权岗位重复已阅返回首次结果', async () => {
    const { adminCookie, doctorCookie: doctorACookie, outpatientCaseId, readCase, runtime } = await setupFourDiagnosticsVisit()
    const doctorB = await createActivatedStaffDoctor({
      runtime,
      adminCookie,
      displayName: '门诊接力医生乙',
      email: `w4-2-doc-b-${randomUUID().slice(0, 8)}@demo.clinmesh.local`,
      roleAssignment: { roleCode: 'outpatient-doctor', departmentId: 'organization-clinmesh' },
    })
    const doctorC = await createActivatedStaffDoctor({
      runtime,
      adminCookie,
      displayName: '门诊无关医生丙',
      email: `w4-2-doc-c-${randomUUID().slice(0, 8)}@demo.clinmesh.local`,
      roleAssignment: { roleCode: 'outpatient-doctor', departmentId: 'organization-clinmesh' },
    })

    const detailBefore = await readCase(outpatientCaseId, doctorACookie)
    const labReq = detailBefore.laboratoryRequests!.requests[0]!
    const labReport = labReq.report!
    const ackLab = (cookie: string, expectedRequestVersion: number) => runtime.app.request(
      `/api/his/v1/laboratory-requests/${labReq.id}/reports/${labReport.diagnosticReportId}/actions/acknowledge`,
      mutation(cookie, {
        expectedVersions: { [`DiagnosticReport/${labReport.diagnosticReportId}`]: labReport.diagnosticReportVersion },
        input: { expectedRequestVersion },
      }),
    )

    // 1. 转交前：非当前主诊（医生乙、医生丙）均返回 403 ROLE_NOT_ALLOWED
    const preTransferB = await ackLab(doctorB.cookie, labReq.version)
    expect(preTransferB.status).toBe(403)
    expect(apiErrorSchema.parse(await preTransferB.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    const preTransferC = await ackLab(doctorC.cookie, labReq.version)
    expect(preTransferC.status).toBe(403)
    expect(apiErrorSchema.parse(await preTransferC.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 2. 转交主诊：医生甲 -> 医生乙
    const assignmentsRes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${outpatientCaseId}`,
      { headers: { cookie: doctorACookie } },
    )
    expect(assignmentsRes.status).toBe(200)
    const activeAttendingA = listCareTeamAssignmentsResponseSchema.parse(await assignmentsRes.json())
      .assignments.find(item => item.teamRole === 'outpatient-attending' && item.status === 'active')!
    const transferAtoB = await runtime.app.request('/api/his/v1/care-team/actions/transfer', mutation(doctorACookie, {
      input: {
        subjectKind: 'outpatient',
        subjectId: outpatientCaseId,
        expectedAssignmentId: activeAttendingA.assignmentId,
        targetPractitionerRoleId: doctorB.practitionerRoleId,
        reason: '交班给医生乙复核检查报告',
      },
    }))
    expect(transferAtoB.status, await transferAtoB.clone().text()).toBe(200)
    const transferredToB = transferCareTeamResponseSchema.parse(await transferAtoB.json()).data

    // 3. 转交后：原主诊（交班只读）与医生丙均返回 403 ROLE_NOT_ALLOWED
    const handoffA = await ackLab(doctorACookie, labReq.version)
    expect(handoffA.status).toBe(403)
    expect(apiErrorSchema.parse(await handoffA.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    const outsiderC = await ackLab(doctorC.cookie, labReq.version)
    expect(outsiderC.status).toBe(403)
    expect(apiErrorSchema.parse(await outsiderC.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 4. 新主诊（医生乙，非原开单医生甲）可以已阅
    const ackByB = await ackLab(doctorB.cookie, labReq.version)
    expect(ackByB.status, await ackByB.clone().text()).toBe(200)
    const firstAck = acknowledgeLaboratoryReportResponseSchema.parse(await ackByB.json())
    expect(firstAck.data.acknowledgedBy).toBe(doctorB.practitionerId)
    expect(firstAck.effects).toHaveLength(1)

    // 5. 医生乙使用新幂等键重复已阅返回首次结果且不新建记录
    const repeatByB = await ackLab(doctorB.cookie, firstAck.data.requestVersion)
    expect(repeatByB.status, await repeatByB.clone().text()).toBe(200)
    const repeatByBBody = acknowledgeLaboratoryReportResponseSchema.parse(await repeatByB.json())
    expect(repeatByBBody.data).toEqual(firstAck.data)
    expect(repeatByBBody.effects).toEqual([])

    // 6. 再次转交回医生甲后，医生甲（有权新主诊、不同已阅人）重复已阅仍返回医生乙的首次结果，不再报冲突
    const transferBtoA = await runtime.app.request('/api/his/v1/care-team/actions/transfer', mutation(doctorB.cookie, {
      input: {
        subjectKind: 'outpatient',
        subjectId: outpatientCaseId,
        expectedAssignmentId: transferredToB.activeAssignment.assignmentId,
        targetPractitionerRoleId: activeAttendingA.practitionerRoleId!,
        reason: '交回医生甲继续处置',
      },
    }))
    expect(transferBtoA.status, await transferBtoA.clone().text()).toBe(200)

    const repeatByA = await ackLab(doctorACookie, firstAck.data.requestVersion)
    expect(repeatByA.status, await repeatByA.clone().text()).toBe(200)
    const repeatByABody = acknowledgeLaboratoryReportResponseSchema.parse(await repeatByA.json())
    expect(repeatByABody.data).toEqual(firstAck.data)
    expect(repeatByABody.effects).toEqual([])

    // 7. 此时无权岗位（交班只读的医生乙、无关医生丙）重复已阅返回 403 ROLE_NOT_ALLOWED
    const unauthorizedRepeatB = await ackLab(doctorB.cookie, firstAck.data.requestVersion)
    expect(unauthorizedRepeatB.status).toBe(403)
    expect(apiErrorSchema.parse(await unauthorizedRepeatB.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    const unauthorizedRepeatC = await ackLab(doctorC.cookie, firstAck.data.requestVersion)
    expect(unauthorizedRepeatC.status).toBe(403)
    expect(apiErrorSchema.parse(await unauthorizedRepeatC.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 确认已阅表仅有一条记录
    const ackCountRow = runtime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM laboratory_report_acknowledgement WHERE diagnostic_report_id = ?',
    ).get(labReport.diagnosticReportId) as { cnt: number }
    expect(ackCountRow.cnt).toBe(1)
  })

  it('经复核授权扩展点放行后，门诊完诊后才回来的更正报告可被授权医生已阅；未放行返回 403', async () => {
    const {
      adminCookie,
      doctorCookie,
      examCaseId,
      examCompositionId,
      examCompositionVersion,
      examEncounterId,
      readCase,
      runtime,
    } = await setupFourDiagnosticsVisit()
    const backupDoctor = await createActivatedStaffDoctor({
      runtime,
      adminCookie,
      displayName: '备班复核医生',
      email: `w4-2-backup-${randomUUID().slice(0, 8)}@demo.clinmesh.local`,
      roleAssignment: { roleCode: 'outpatient-doctor', departmentId: 'organization-clinmesh' },
    })

    // 1. 先已阅初始 ECG 报告并完诊，使门诊照护团队进入 completed（不再可写）
    const before = await readCase(examCaseId, doctorCookie)
    const examReq = before.examinationRequests!.requests[0]!
    const initialReport = examReq.report!
    const ack1 = await runtime.app.request(
      `/api/his/v1/examination-requests/${examReq.id}/reports/${initialReport.diagnosticReportId}/actions/acknowledge`,
      mutation(doctorCookie, {
        expectedVersions: { [`DiagnosticReport/${initialReport.diagnosticReportId}`]: initialReport.diagnosticReportVersion },
        input: { expectedRequestVersion: examReq.version },
      }),
    )
    expect(ack1.status, await ack1.clone().text()).toBe(200)

    const encVer = async () => ({ [`Encounter/${examEncounterId}`]: (await readCase(examCaseId, doctorCookie)).encounter.versionId })
    const diagDraft = await runtime.app.request(
      `/api/his/v1/encounters/${examEncounterId}/diagnosis/draft`,
      mutation(doctorCookie, {
        expectedVersions: await encVer(),
        input: { expectedDraftVersion: before.diagnosis?.draftVersion ?? 0, entries: [{ catalogItemId: 'diagnosis-hypertension', role: 'primary' }] },
      }, 'PUT'),
    )
    expect(diagDraft.status, await diagDraft.clone().text()).toBe(200)
    expect((await runtime.app.request(
      `/api/his/v1/encounters/${examEncounterId}/diagnosis/actions/confirm`,
      mutation(doctorCookie, { expectedVersions: await encVer(), input: { expectedDraftVersion: (await diagDraft.json()).data.draftVersion } }),
    )).status).toBe(200)
    expect((await runtime.app.request(
      `/api/his/v1/encounters/${examEncounterId}/medication-conclusion/actions/confirm-no-medication`,
      mutation(doctorCookie, { expectedVersions: await encVer(), input: { expectedDraftVersion: 0 } }),
    )).status).toBe(200)
    const reviseRes = await runtime.app.request(
      `/api/his/v1/clinical-documents/${examCompositionId}/actions/revise`,
      mutation(doctorCookie, {
        expectedVersions: { ...(await encVer()), [`Composition/${examCompositionId}`]: examCompositionVersion },
        input: {
          document: { ...defaultOutpatientGateDocument, assessment: '心电图正常，高血压随诊。' },
          reason: '完诊前更新病历。',
        },
      }),
    )
    expect(reviseRes.status, await reviseRes.clone().text()).toBe(200)
    const completeRes = await runtime.app.request(
      `/api/his/v1/encounters/${examEncounterId}/actions/complete`,
      mutation(doctorCookie, { expectedVersions: await encVer(), input: {} }),
    )
    expect(completeRes.status, await completeRes.clone().text()).toBe(200)

    // 2. 完诊后管理员更正功能检查报告，产出新的 corrected 报告（状态回到 reported）
    const currentReqRow = runtime.database.driver.prepare(
      'SELECT version FROM laboratory_request WHERE request_id = ?',
    ).get(examReq.id) as { version: number }
    const postCompleteCorrect = await runtime.app.request(
      `/api/his/v1/examination-requests/${examReq.id}/reports/${initialReport.diagnosticReportId}/actions/correct`,
      mutation(adminCookie, {
        expectedVersions: { [`DiagnosticReport/${initialReport.diagnosticReportId}`]: initialReport.diagnosticReportVersion },
        input: {
          conclusion: '完诊后复核更正：窦性心律，轻度 ST 段压低。',
          expectedRequestVersion: currentReqRow.version,
          reason: '完诊后心电图室复核更正',
          results: [{
            code: 'ventricular-rate',
            display: '心室率',
            interpretation: 'normal' as const,
            referenceRange: { low: 60, high: 100, text: '60-100 bpm' },
            unit: { code: '/min', display: '次/分', system: 'http://unitsofmeasure.org' as const },
            value: 80,
          }],
        },
      }),
    )
    expect(postCompleteCorrect.status, await postCompleteCorrect.clone().text()).toBe(200)
    const corrected = correctExaminationReportResponseSchema.parse(await postCompleteCorrect.json()).data

    const ackCorrected = (cookie: string, expectedRequestVersion: number) => runtime.app.request(
      `/api/his/v1/examination-requests/${examReq.id}/reports/${corrected.diagnosticReportId}/actions/acknowledge`,
      mutation(cookie, {
        expectedVersions: { [`DiagnosticReport/${corrected.diagnosticReportId}`]: '1' },
        input: { expectedRequestVersion },
      }),
    )

    // 3. 未注入复核授权扩展点时：原主诊与备班医生均返回 403 ROLE_NOT_ALLOWED（完诊后不可写）
    const deniedOriginal = await ackCorrected(doctorCookie, corrected.requestVersion)
    expect(deniedOriginal.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedOriginal.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    const deniedBackup = await ackCorrected(backupDoctor.cookie, corrected.requestVersion)
    expect(deniedBackup.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedBackup.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 4. 注入报告复核授权扩展点：对目标申请放行备班医生
    const diagnosticsPort = runtime.moduleHost.ports.resolve(DIAGNOSTICS_PORT)
    const unregisterAuthorizer = diagnosticsPort.registerReportReviewAuthorizer!((input) => (
      input.requestKind === 'examination'
      && input.requestId === examReq.id
      && input.context.practitionerRoleId === backupDoctor.practitionerRoleId
    ))
    try {
      const allowedBackup = await ackCorrected(backupDoctor.cookie, corrected.requestVersion)
      expect(allowedBackup.status, await allowedBackup.clone().text()).toBe(200)
      const ackData = acknowledgeExaminationReportResponseSchema.parse(await allowedBackup.json())
      expect(ackData.data.acknowledgedBy).toBe(backupDoctor.practitionerId)
      expect(ackData.effects).toHaveLength(1)

      // 备班医生重复已阅返回首次结果且不新建记录
      const repeatBackup = await ackCorrected(backupDoctor.cookie, ackData.data.requestVersion)
      expect(repeatBackup.status).toBe(200)
      expect(acknowledgeExaminationReportResponseSchema.parse(await repeatBackup.json())).toMatchObject({
        data: ackData.data,
        effects: [],
      })
    } finally {
      unregisterAuthorizer()
    }

    // 5. 注销扩展点后再次调用返回 403 ROLE_NOT_ALLOWED
    const deniedAfterUnregister = await ackCorrected(backupDoctor.cookie, corrected.requestVersion + 1)
    expect(deniedAfterUnregister.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedAfterUnregister.json()).error.code).toBe('ROLE_NOT_ALLOWED')
  })

  it('住院已阅按病区单元池写权限裁决，同病区其他住院医生可已阅与重复已阅，外病区与护士返回 403', async () => {
    const base = caseBundle({
      gender: 'male',
      index: [{ ...acuteBronchitis, resourceType: 'Condition' }],
      name: '合成住院已阅裁决患者',
    })
    const created = await createImagingRuntime([{
      ...base,
      entry: [
        ...base.entry,
        {
          fullUrl: 'urn:uuid:w4-2-ip-wbc',
          resource: {
            resourceType: 'Observation',
            id: 'w4-2-ip-wbc',
            status: 'final',
            code: { coding: [{ system: 'http://loinc.org', code: '6690-2', display: '白细胞计数' }] },
            subject: { reference: 'urn:uuid:patient' },
            encounter: { reference: 'urn:uuid:index-encounter' },
            effectiveDateTime: '2026-06-01T10:10:00+08:00',
            valueQuantity: { value: 7.2, unit: '10^9/L', system: 'http://unitsofmeasure.org', code: '10*9/L' },
          },
        },
      ],
    }], { persona: true })
    const { runtime } = created
    await addSecondaryInpatientWard(runtime)
    cleanups.push(async () => {
      await runtime.close()
      await rm(created.directory, { recursive: true, force: true })
    })

    const adminCookie = await signIn(runtime)
    const ctx = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: adminCookie } })).json(),
    ).actor
    const concept = {
      id: 'loinc:synthetic:6690-2',
      system: 'http://loinc.org',
      code: '6690-2',
      display: '白细胞计数',
      version: '2.83',
      sourceLocator: 'synthetic:loinc:6690-2',
    }
    const service = laboratoryServiceSnapshotSchema.parse({
      id: 'synthetic-w4-2-ip-wbc',
      version: 1,
      serviceKind: 'laboratory',
      doctorOrderable: true,
      localCode: 'SYN-W4-2-IP-WBC',
      nameZh: '合成住院白细胞计数',
      referenceConcept: concept,
      referenceReleaseId: 'synthetic-w4-2-ip-release',
      componentServiceIds: [],
      executingDepartmentId: 'department-laboratory',
      allowedIndicationCodes: ['clinical-assessment'],
      specimen: { code: '119297000', display: '血液标本' },
      tatMinutes: 20,
      priceFen: 800,
      reportDefinition: {
        conclusionTemplate: '住院白细胞计数结果已完成。',
        results: [{
          referenceConcept: concept,
          valueType: 'quantity',
          referenceRange: { low: 4, high: 10, text: '4.0-10.0 x10^9/L' },
          unit: { system: 'http://unitsofmeasure.org', code: '10*9/L', display: '10^9/L' },
        }],
      },
    })
    runtime.database.driver.prepare(`
      INSERT INTO hospital_service_catalog
        (workspace_id, epoch, service_id, code, name_zh, name_en, version, active, config_json)
      VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)
    `).run(
      ctx.workspaceId,
      ctx.epoch,
      service.id,
      service.localCode,
      service.nameZh,
      service.nameZh,
      JSON.stringify({
        laboratoryService: service,
        billingUnit: { display: '项目' },
        availableScopes: ['outpatient', 'inpatient'],
        chargeDefinition: { id: 'synthetic-w4-2-ip-wbc-charge', currency: 'CNY', priceFen: 800 },
      }),
    )

    const sourceCase = await generateCase(runtime, adminCookie)
    const visit = await startConsultation(runtime, adminCookie, sourceCase)
    const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const wardADoctor1 = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local')
    const wardADoctor1Actor = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: wardADoctor1 } })).json(),
    ).actor
    const wardANurse = await signIn(runtime, 'ward-nurse@demo.clinmesh.local')
    const wardADoctor2 = await createActivatedStaffDoctor({
      runtime,
      adminCookie,
      displayName: '本病区住院医生二',
      email: `w4-2-ip-a2-${randomUUID().slice(0, 8)}@demo.clinmesh.local`,
      roleAssignment: {
        roleCode: 'inpatient-doctor',
        departmentId: wardADoctor1Actor.organizationId!,
        wardId: wardADoctor1Actor.locationId!,
      },
    })
    const wardBDoctor = (await createActivatedStaffDoctor({
      runtime,
      adminCookie,
      displayName: '外病区住院医生',
      email: `w4-2-ip-b-${randomUUID().slice(0, 8)}@demo.clinmesh.local`,
      roleAssignment: { roleCode: 'inpatient-doctor', departmentId: 'organization-inpatient-surgery', wardId: 'ward-surgery' },
    })).cookie

    const patient = fhirResourceSchema.parse(
      await (await runtime.app.request(`/fhir/R5/Patient/${visit.patientId}`, { headers: { cookie: registrar } })).json(),
    )
    const regRes = await runtime.app.request('/api/his/v1/inpatient/admissions', mutation(registrar, {
      input: {
        expectedEpoch: 'epoch-1',
        patientId: patient.id,
        patientVersion: patient.meta!.versionId,
        admissionRoute: 'direct',
        wardId: 'ward-general',
        depositFen: 100000,
      },
    }))
    expect(regRes.status, await regRes.clone().text()).toBe(200)
    const registered = inpatientCommandResponseSchema.parse(await regRes.json()).data.admission
    const admPath = `/api/his/v1/inpatient/admissions/${registered.id}`
    const receiveRes = await runtime.app.request(`${admPath}/receive`, mutation(wardANurse, {
      input: { encounterVersion: registered.versionId, bedId: 'bed-general-1' },
    }))
    expect(receiveRes.status, await receiveRes.clone().text()).toBe(200)
    const admission = inpatientCommandResponseSchema.parse(await receiveRes.json()).data.admission

    // 开立并由护士送检
    const issueRes = await runtime.app.request(`${admPath}/investigations/issue`, mutation(wardADoctor1, {
      input: {
        encounterVersion: admission.versionId,
        catalogVersion: 1,
        selection: { kind: 'laboratory', catalogItemId: service.id, indicationCode: 'clinical-assessment' },
      },
    }))
    expect(issueRes.status, await issueRes.clone().text()).toBe(200)
    const issued = inpatientInvestigationResponseSchema.parse(await issueRes.json()).data.laboratoryRequests[0]!
    const sendRes = await runtime.app.request(`${admPath}/investigations/send`, mutation(wardANurse, {
      input: {
        requestId: issued.id,
        expectedRequestVersion: issued.version,
        serviceRequestVersion: issued.serviceRequestVersion,
        taskVersion: issued.taskVersion,
      },
    }))
    expect(sendRes.status, await sendRes.clone().text()).toBe(200)
    while ((await runtime.dispatcher.dispatchOnce()) !== undefined) {}

    const reportedSnap = inpatientInvestigationsSchema.parse(
      await (await runtime.app.request(`${admPath}/investigations`, { headers: { cookie: wardADoctor1 } })).json(),
    )
    const reportedReq = reportedSnap.laboratoryRequests[0]!
    expect(reportedReq.report?.status).toBe('final')

    // 管理员更正住院报告 -> corrected
    const correctRes = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${reportedReq.id}/reports/${reportedReq.report!.diagnosticReportId}/actions/correct`,
      mutation(adminCookie, {
        expectedVersions: {
          [`DiagnosticReport/${reportedReq.report!.diagnosticReportId}`]: reportedReq.report!.diagnosticReportVersion,
        },
        input: {
          conclusion: '住院更正后白细胞计数正常。',
          expectedRequestVersion: reportedReq.version,
          reason: '住院复核更正检验结果',
          results: [{ code: '6690-2', value: 6.8 }],
        },
      }),
    )
    expect(correctRes.status, await correctRes.clone().text()).toBe(200)

    const correctedSnap = inpatientInvestigationsSchema.parse(
      await (await runtime.app.request(`${admPath}/investigations`, { headers: { cookie: wardADoctor1 } })).json(),
    )
    const correctedReq = correctedSnap.laboratoryRequests[0]!
    expect(correctedReq.report?.status).toBe('corrected')

    const ackInpatient = (cookie: string, reqState: typeof correctedReq) => runtime.app.request(
      `${admPath}/investigations/acknowledge`,
      mutation(cookie, {
        input: {
          requestId: reqState.id,
          expectedRequestVersion: reqState.version,
          serviceRequestVersion: reqState.serviceRequestVersion,
          taskVersion: reqState.taskVersion,
          diagnosticReportId: reqState.report!.diagnosticReportId,
          diagnosticReportVersion: reqState.report!.diagnosticReportVersion,
        },
      }),
    )

    // 1. 外病区医生与本病区护士均返回 403 ROLE_NOT_ALLOWED
    const deniedWardB = await ackInpatient(wardBDoctor, correctedReq)
    expect(deniedWardB.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedWardB.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    const deniedNurse = await ackInpatient(wardANurse, correctedReq)
    expect(deniedNurse.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedNurse.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 2. 本病区单元池另一名住院医生（医生二）可以已阅 corrected 报告
    const ackByDoc2 = await ackInpatient(wardADoctor2.cookie, correctedReq)
    expect(ackByDoc2.status, await ackByDoc2.clone().text()).toBe(200)
    const doc2Body = inpatientInvestigationResponseSchema.parse(await ackByDoc2.json())
    const firstAck = doc2Body.data.laboratoryRequests[0]!.report!.acknowledgement!
    expect(firstAck.acknowledgedBy).toBe(wardADoctor2.practitionerId)
    expect(doc2Body.effects).toHaveLength(1)

    // 3. 本病区医生一重复已阅返回医生二的首次已阅结果，不新建记录
    const ackByDoc1 = await ackInpatient(wardADoctor1, doc2Body.data.laboratoryRequests[0]!)
    expect(ackByDoc1.status, await ackByDoc1.clone().text()).toBe(200)
    const doc1Body = inpatientInvestigationResponseSchema.parse(await ackByDoc1.json())
    expect(doc1Body.data.laboratoryRequests[0]!.report!.acknowledgement).toEqual(firstAck)
    expect(doc1Body.effects).toEqual([])

    // 4. 外病区医生重复已阅仍返回 403 ROLE_NOT_ALLOWED
    const repeatDeniedWardB = await ackInpatient(wardBDoctor, doc2Body.data.laboratoryRequests[0]!)
    expect(repeatDeniedWardB.status).toBe(403)
    expect(apiErrorSchema.parse(await repeatDeniedWardB.json()).error.code).toBe('ROLE_NOT_ALLOWED')
  })
})
