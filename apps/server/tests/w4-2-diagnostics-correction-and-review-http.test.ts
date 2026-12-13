import { personalItemsResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { PAYMENT_GATE_POLICY_PORT, WorkspaceRepository } from '../src/kernel/index.ts'
import { IDENTITY_PORT } from '../src/modules/identity/ports.ts'
import { CLINICAL_EVIDENCE_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { clinicalDocumentRevisionResponseSchema, scenarioCommandResponseSchema } from '@clinmesh/contracts/his'
import { CARE_TEAM_WRITE_PORT } from '../src/modules/identity/ports.ts'
import { CLOSURE_REVIEW_PORT, CLOSURE_RESOLUTION_PORT } from '../src/modules/longitudinal-care/ports.ts'
import { closureCommandResponseSchema, closureListResponseSchema, reviewResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { randomUUID } from 'node:crypto'
import { rename, rm } from 'node:fs/promises'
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
  diagnosisDraftResponseSchema,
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
import { z } from 'zod'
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

function mutationWithKey(
  cookie: string,
  body: unknown,
  idempotencyKey: string,
  method: 'DELETE' | 'POST' | 'PUT' = 'POST',
) {
  const init = mutation(cookie, body, method)
  return {
    ...init,
    headers: {
      ...init.headers,
      'idempotency-key': idempotencyKey,
    },
  }
}

async function setupFourDiagnosticsVisit(deferReports = false, whiteCellCount = 7.2) {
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
          valueQuantity: { value: whiteCellCount, unit: '10^9/L', system: 'http://unitsofmeasure.org', code: '10*9/L' },
        },
      },
      {
        fullUrl: 'urn:uuid:w4-2-hgb',
        resource: {
          resourceType: 'Observation',
          id: 'w4-2-hgb',
          status: 'final',
          code: { coding: [{ system: 'http://loinc.org', code: '718-7', display: '血红蛋白' }] },
          subject: { reference: 'urn:uuid:patient' },
          encounter: { reference: 'urn:uuid:index-encounter' },
          effectiveDateTime: '2026-06-01T10:10:00+08:00',
          valueQuantity: { value: 132, unit: 'g/L', system: 'http://unitsofmeasure.org', code: 'g/L' },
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
  const hgbConcept = {
    id: 'loinc:synthetic:718-7',
    system: 'http://loinc.org',
    code: '718-7',
    display: '血红蛋白',
    version: '2.83',
    sourceLocator: 'synthetic:loinc:718-7',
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
      results: [
        {
          referenceConcept: concept,
          valueType: 'quantity',
          referenceRange: { low: 4, high: 10, text: '4.0-10.0 x10^9/L' },
          unit: { system: 'http://unitsofmeasure.org', code: '10*9/L', display: '10^9/L' },
        },
        {
          referenceConcept: hgbConcept,
          valueType: 'quantity',
          referenceRange: { low: 115, high: 150, text: '115-150 g/L' },
          unit: { system: 'http://unitsofmeasure.org', code: 'g/L', display: 'g/L' },
        },
      ],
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
  if (!deferReports) while ((await runtime.dispatcher.dispatchOnce()) !== undefined) {}

  const readCase = async (caseId = visit.outpatientCaseId, cookie = visit.doctor) => {
    const res = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, {
      headers: { cookie },
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return doctorCaseDetailSchema.parse(await res.json())
  }

  return {
    assetDirectories: [created.assetDirectory, created.pathologyAssetDirectory],
    adminCookie,
    doctorCookie: visit.doctor,
    patientId: visit.patientId,
    encounterId: visit.encounterId,
    gate,
    examGate,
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
  async function completedVisits(whiteCellCount?: number) {
    return completeVisits(await setupFourDiagnosticsVisit(true, whiteCellCount))
  }

  async function completeVisits(visits: Awaited<ReturnType<typeof setupFourDiagnosticsVisit>>) {
    const documents = new Map<string, { compositionId: string; compositionVersion: string }>()
    const { runtime, doctorCookie, gate, examGate, encounterId, examEncounterId, readCase, outpatientCaseId, examCaseId } = visits
    for (const [id, caseId, basis] of [[encounterId, outpatientCaseId, gate], [examEncounterId, examCaseId, examGate]] as const) {
      const before = await readCase(caseId)
      const versions = async () => ({ [`Encounter/${id}`]: (await readCase(caseId)).encounter.versionId })
      const path = `/api/his/v1/encounters/${id}`
      const draft = await runtime.app.request(`${path}/diagnosis/draft`, mutation(doctorCookie, {
        expectedVersions: await versions(), input: { expectedDraftVersion: before.diagnosis?.draftVersion ?? 0, entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary' }] },
      }, 'PUT'))
      const { data } = diagnosisDraftResponseSchema.parse(await draft.json())
      for (const [action, version] of [['diagnosis/actions/confirm', data.draftVersion], ['medication-conclusion/actions/confirm-no-medication', 0]] as const) {
        const response = await runtime.app.request(`${path}/${action}`, mutation(doctorCookie, { expectedVersions: await versions(), input: { expectedDraftVersion: version } }))
        expect(response.status, await response.clone().text()).toBe(200)
      }
      const revision = await runtime.app.request(`/api/his/v1/clinical-documents/${basis.compositionId}/actions/revise`, mutation(doctorCookie, {
        expectedVersions: { ...(await versions()), [`Composition/${basis.compositionId}`]: basis.compositionVersion },
        input: { document: { ...defaultOutpatientGateDocument, assessment: '流感随诊，检查待回。' }, reason: '完诊前更新病历。' },
      }))
      expect(revision.status, await revision.clone().text()).toBe(200)
      documents.set(id, clinicalDocumentRevisionResponseSchema.parse(await revision.json()).data)
      const completed = await runtime.app.request(`${path}/actions/complete`, mutation(doctorCookie, { expectedVersions: await versions(), input: {} }))
      expect(completed.status, await completed.clone().text()).toBe(200)
    }
    const list = async () => closureListResponseSchema.parse(await (await runtime.app.request('/api/his/v1/longitudinal/closures', { headers: { cookie: doctorCookie } })).json()).closures
    return { ...visits, list, documents }
  }

  it('W4-7b 孤儿认领后可恢复回执，新键重复入站不再标记为孤儿', async () => {
    const { runtime, adminCookie, doctorCookie, encounterId, list } = await completedVisits()
    const { patientId } = (await list()).find(row => row.originEncounterId === encounterId)!
    const admin = await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveRequestActor(new Headers(mutation(adminCookie, {}).headers), 'POST', '/api/his/v1/evidence/external-reports/ingest')
    const ingest = () => runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).ingestExternalReport({
      context: admin, idempotencyKey: randomUUID(), body: { ingestionChannel: 'diagnostic-report-feed', sourceSystem: 'synthetic-lis',
        fillerReportNo: 'SYN-ORPHAN', patientId, category: 'laboratory', reportStatus: 'final', observations: [], conclusionText: '合成回报' },
    }).data
    const receipt = ingest().receipt!
    expect(receipt.orphanQueued).toBe(true)
    const key = randomUUID()
    const claim = () => runtime.app.request('/api/his/v1/longitudinal/closures/claim-orphan',
      mutationWithKey(doctorCookie, { input: { patientId, receiptId: receipt.receiptId } }, key))
    const response = await claim()
    expect(response.status, await response.clone().text()).toBe(200)
    const original = await response.json()
    expect(await (await claim()).json()).toEqual(original)
    const lookup = await runtime.app.request(`/api/his/v1/command-receipts?operationId=longitudinal.closure.claim-orphan&idempotencyKey=${key}`, { headers: { cookie: doctorCookie } })
    expect(await lookup.json()).toMatchObject({ status: 'completed', response: original })
    expect(ingest()).toMatchObject({ outcome: 'duplicate', orphanQueued: false,
      receipt: { receiptId: receipt.receiptId, orphanQueued: false }, headReceipt: { orphanQueued: false } })
    const revision = (reportStatus: 'final' | 'entered-in-error') => runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).ingestExternalReport({
      context: admin, idempotencyKey: randomUUID(), body: { ingestionChannel: 'diagnostic-report-feed', sourceSystem: 'synthetic-lis',
        fillerReportNo: 'SYN-RETRACT', patientId, category: 'laboratory', reportStatus, sourceRevision: reportStatus === 'final' ? '1' : '2',
        observations: [], conclusionText: '撤回合成回报' },
    }).data
    const superseded = revision('final').receipt!
    expect(revision('entered-in-error')).toMatchObject({ orphanQueued: false, headReceipt: { orphanQueued: false } })
    expect(revision('final')).toMatchObject({ outcome: 'duplicate', orphanQueued: false, headReceipt: { orphanQueued: false } })
    const historical = await runtime.app.request(`/api/his/v1/evidence/external-reports?patientId=${patientId}&includeSuperseded=true`, { headers: { cookie: doctorCookie } })
    expect(await historical.json()).toMatchObject({ orphanCount: 0, items: expect.arrayContaining([
      expect.objectContaining({ receiptId: superseded.receiptId, orphanQueued: false }),
    ]) })
    const rejected = await runtime.app.request('/api/his/v1/longitudinal/closures/claim-orphan', mutation(doctorCookie, {
      input: { patientId, receiptId: superseded.receiptId },
    }))
    expect(rejected.status).toBe(409)
  }, 60_000)

  it('W4-7b 完诊后外送危急回报保留外送追踪并只建一次两小时随访', async () => {
    const visits = await setupFourDiagnosticsVisit(true)
    const { runtime, doctorCookie, patientId, encounterId, adminCookie } = visits
    const key = randomUUID()
    const input = { patientId, encounterId, placerOrderNo: 'SYN-HH', service: '合成检查', performer: '合成外院', priority: 'routine' }
    const issue = (token = key, order = input, cookie = doctorCookie) =>
      runtime.app.request('/api/his/v1/longitudinal/closures/issue-external', mutationWithKey(cookie, { input: order }, token))
    const issued = await issue()
    expect(issued.status).toBe(200)
    const original = await issued.json()
    const { data } = z.object({ data: z.object({ serviceRequestId: z.string(), closureId: z.string() }) }).parse(original)
    const { list } = await completeVisits(visits)
    const replay = await issue()
    expect(replay.status, await replay.clone().text()).toBe(200)
    expect(await replay.json()).toEqual(original)
    expect((await issue(key, { ...input, service: '另一检查' })).status).toBe(409)
    expect((await issue(key, { ...input, patientId: randomUUID() })).status).toBe(409)
    expect((await issue(key, { ...input, encounterId: visits.examEncounterId })).status).toBe(409)
    expect((await issue(randomUUID(), { ...input, placerOrderNo: 'SYN-NEW' })).status).toBe(403)
    expect((await issue(key, input, adminCookie)).status).toBe(403)
    const admin = await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveRequestActor(new Headers(mutation(adminCookie, {}).headers), 'POST', '/api/his/v1/evidence/external-reports/ingest')
    const ingest = () => runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).ingestExternalReport({
      context: admin, idempotencyKey: randomUUID(), body: { ingestionChannel: 'diagnostic-report-feed', sourceSystem: 'synthetic-lis',
        fillerReportNo: 'SYN-R-HH', placerOrderNo: 'SYN-HH', patientId, category: 'laboratory', reportStatus: 'final',
        observations: [{ code: 'SYN', display: '合成指标', status: 'final', interpretation: 'HH', valueString: '合成结果' }] },
    }).data
    const due = new Date(Date.parse(runtime.commands.businessClock.now(admin)) + 7200000).toISOString()
    const receipt = ingest().receipt!
    expect(ingest().outcome).toBe('duplicate')
    const rows = await list()
    expect(rows.find(row => row.closureId === data.closureId)).toMatchObject({ status: 'pending-review', escalationDeadlineAt: null })
    const abnormal = rows.filter(row => row.kind === 'abnormal-followup')
    expect(abnormal).toMatchObject([{ escalationDeadlineAt: due, originEncounterId: encounterId,
      reports: [{ receiptId: receipt.receiptId, reportId: receipt.diagnosticReportId, reportVersion: 1, serviceRequestIds: [data.serviceRequestId] }] }])
    expect(runtime.fhir.read(admin, 'Task', abnormal[0]!.taskId)).toMatchObject({ priority: 'urgent', requestedPeriod: { end: due } })
    const reportId = receipt.diagnosticReportId
    const reviewed = await runtime.app.request(`/api/his/v1/longitudinal/closures/${abnormal[0]!.closureId}/actions/review`,
      mutation(doctorCookie, { expectedVersions: { [`DiagnosticReport/${reportId}`]: '1' }, input: { patientId, reportId, reportVersion: 1 } }))
    expect(reviewed.status).toBe(200)
    expect(reviewResponseSchema.parse(await reviewed.json()).data.reportId).toBe(reportId)
    const linked = (await list()).filter(row => row.reports.some(report => report.reportId === reportId))
    expect(linked).toHaveLength(2)
    for (const row of linked) {
      expect(row).toMatchObject({ reviewTasks: [], reports: [{ reportId, pendingReview: false }] })
    }
  }, 60_000)

  it('W4-7b 未建环的在诊报告由责任医生按原申请和当前版本判定异常', async () => {
    const { runtime, readCase, patientId, doctorCookie, adminCookie, encounterId } = await setupFourDiagnosticsVisit()
    const detail = await readCase()
    const lab = detail.laboratoryRequests!.requests[0]!
    const report = lab.report!
    const input = { patientId, serviceRequestId: lab.serviceRequestId, reportId: report.diagnosticReportId,
      reportVersion: Number(report.diagnosticReportVersion), priority: 'high' }
    const follow = (changes = {}, cookie = doctorCookie) => runtime.app.request('/api/his/v1/longitudinal/closures/abnormal-followup',
      mutation(cookie, { input: { ...input, ...changes } }))
    const other = await createActivatedStaffDoctor({ runtime, adminCookie, displayName: '合成医生', email: `other-${randomUUID()}@demo.clinmesh.local`,
      roleAssignment: { roleCode: 'outpatient-doctor', departmentId: 'organization-clinmesh' } })
    expect((await follow({}, other.cookie)).status).toBe(403)
    expect((await follow({ patientId: 'other' })).status).toBe(403)
    expect((await follow({ reportVersion: input.reportVersion + 1 })).status).toBe(409)
    expect((await follow({ serviceRequestId: detail.imagingRequests!.requests[0]!.serviceRequestId })).status).toBe(409)
    const created = await follow()
    expect(created.status, await created.clone().text()).toBe(200)
    const result = z.object({ data: z.object({ closureId: z.string() }) }).parse(await created.json())
    expect(await (await follow()).json()).toMatchObject(result)
    const rows = await runtime.app.request('/api/his/v1/longitudinal/closures', { headers: { cookie: doctorCookie } })
    expect(closureListResponseSchema.parse(await rows.json()).closures).toMatchObject([{
      kind: 'abnormal-followup', closureId: result.data.closureId, patientId, originEncounterId: encounterId,
      reports: [{ reportId: input.reportId, reportVersion: input.reportVersion, serviceRequestIds: [lab.serviceRequestId] }],
    }])
    const correction = await runtime.app.request(`/api/his/v1/laboratory-requests/${lab.id}/reports/${input.reportId}/actions/correct`,
      mutation(adminCookie, {
        expectedVersions: { [`DiagnosticReport/${input.reportId}`]: report.diagnosticReportVersion },
        input: { expectedRequestVersion: lab.version, reason: '合成复查', conclusion: '复查白细胞',
          results: [{ code: '6690-2', value: 8.1 }, { code: '718-7', value: 132 }] },
      }))
    expect(correction.status, await correction.clone().text()).toBe(200)
    const corrected = correctLaboratoryReportResponseSchema.parse(await correction.json())
    expect(corrected.effects).toContainEqual({ kind: 'updated', reference: `Task/${result.data.closureId}`, versionId: '3' })
    const reopened = await runtime.app.request('/api/his/v1/longitudinal/closures', { headers: { cookie: doctorCookie } })
    expect(closureListResponseSchema.parse(await reopened.json()).closures).toMatchObject([{
      closureId: result.data.closureId, status: 'reopened-by-amendment', reviewTasks: [{ reportId: corrected.data.diagnosticReportId }],
    }])
  }, 60_000)

  it('同一医生一次核对完诊后异常报告，两条责任分别保留放行门禁', async () => {
    const { runtime, doctorCookie, encounterId, patientId } = await completedVisits(11.2)
    for (const kind of ['laboratory.accept-request', 'laboratory.start-request', 'laboratory.report-request']) {
      expect((await runtime.dispatcher.dispatchOnce({ kinds: [kind] }))?.status).toBe('completed')
    }
    const base = '/api/his/v1'
    const headers = { cookie: doctorCookie }
    const closures = async () => closureListResponseSchema.parse(
      await (await runtime.app.request(base + '/longitudinal/closures', { headers })).json(),
    ).closures.filter(row => row.originEncounterId === encounterId)
    const items = async () => personalItemsResponseSchema.parse(
      await (await runtime.app.request(base + '/clinical-changesets/my-items', { headers })).json(),
    ).items
    const rows = await closures()
    expect(rows.map(row => row.kind).sort()).toEqual(['abnormal-followup', 'in-flight-encounter'])
    const { reportId, reportVersion } = rows[0]!.reports[0]!
    const target = { reportId, reportVersion }
    expect(reportVersion).toBe(1)
    expect(rows.flatMap(row => row.reviewTasks)).toMatchObject([target])
    const pending = await items()
    expect(pending).toHaveLength(1)
    const source = rows.find(row => row.kind === 'in-flight-encounter')!
    expect(pending).toMatchObject([{
      kind: 'closure-review', target: { reference: source.closureId + '/' + reportId, revision: 1 },
    }])
    const response = await runtime.app.request(base + '/longitudinal/closures/' + source.closureId + '/actions/review',
      mutation(doctorCookie, { expectedVersions: { [`DiagnosticReport/${reportId}`]: '1' }, input: { patientId, ...target } }))
    expect(response.status).toBe(200)
    const { data } = reviewResponseSchema.parse(await response.json())
    expect(await items()).toEqual([])
    const actor = await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveRequestActor(
      new Headers(headers), 'GET', '/api/his/v1/longitudinal/closures')
    const after = await closures()
    expect(after.map(row => row.closureId)).toEqual(rows.map(row => row.closureId))
    for (const { closureId, contact, status } of rows) {
      expect(after.find(row => row.closureId === closureId)).toMatchObject({
        contact, status, reviewTasks: [], reports: [{ ...target, pendingReview: false }],
      })
      expect(() => runtime.moduleHost.ports.resolve(CLOSURE_RESOLUTION_PORT).assertResolvable(actor, {
        closureId, resolution: 'patient-informed-confirmed',
      })).toThrow(expect.objectContaining({ status: 422 }))
      expect(runtime.moduleHost.ports.resolve(CLOSURE_REVIEW_PORT).requireReviewed(actor, {
        closureId, patientId, reports: [target],
      }).reviews).toEqual([{ ...target, reviewedByRoleId: actor.practitionerRoleId, reviewedAt: data.reviewedAt }])
    }
  }, 60_000)

  it('W4-7b 完诊后异常标记自动建立高优先级随访并保留在途责任', async () => {
    const { runtime, encounterId, list } = await completedVisits(14)
    await runtime.dispatchPending()
    const rows = (await list()).filter(row => row.originEncounterId === encounterId)
    const abnormal = rows.filter(row => row.kind === 'abnormal-followup')
    expect(abnormal).toHaveLength(1)
    expect(abnormal[0]!.escalationDeadlineAt).toMatch(/T15:59:59.999Z$/)
    expect(rows.find(row => row.kind === 'in-flight-encounter')!.reports).toContainEqual(abnormal[0]!.reports[0])
  }, 60_000)

  it('W4-7b 责任医生直入回诊并签发外送申请，重复命令不重复建档', async () => {
    const { runtime, adminCookie, doctorCookie, encounterId, outpatientCaseId, list, documents } = await completedVisits()
    const labClosure = (await list()).find(row => row.originEncounterId === encounterId)!
    const other = await createActivatedStaffDoctor({
      runtime, adminCookie, displayName: '非责任医生', email: `other-${randomUUID()}@demo.clinmesh.local`,
      roleAssignment: { roleCode: 'outpatient-doctor', departmentId: 'organization-clinmesh' },
    })
    const returnActor = await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveRequestActor(new Headers({ cookie: doctorCookie }), 'GET', '/api/his/v1/longitudinal/closures')
    const returnVisit = (cookie: string, key = randomUUID()) => runtime.app.request('/api/his/v1/longitudinal/closures/return-visit',
      mutationWithKey(cookie, { input: { closureId: labClosure.closureId, patientId: labClosure.patientId } }, key))
    const key = randomUUID()
    expect((await returnVisit(other.cookie)).status).toBe(403)
    const workspace = new WorkspaceRepository(runtime.database)
    const clock = runtime.commands.businessClock
    const deadline = Date.parse(clock.now(returnActor)) + 72 * 3600000
    clock.advanceTo(returnActor, new Date(deadline).toISOString())
    expect(workspace.markScenarioRunCompleted(returnActor, clock.now(returnActor))).toBe(true)
    const runStatus = () => workspace.getScenarioRunStatus(returnActor.workspaceId, returnActor.epoch, returnActor.scenarioRunId)
    runtime.database.driver.exec(`CREATE TEMP TRIGGER fail_return BEFORE INSERT ON registration
      BEGIN SELECT RAISE(ABORT,'synthetic registration fault'); END`)
    expect((await returnVisit(doctorCookie, key)).status).toBe(500)
    expect(runStatus()).toBe('completed')
    runtime.database.driver.exec('DROP TRIGGER fail_return')
    const returned = await returnVisit(doctorCookie, key)
    expect(returned.status, await returned.clone().text()).toBe(200)
    expect(runStatus()).toBe('active')
    const visit = z.object({ data: z.object({ caseId: z.string(), encounterId: z.string(), intakeSource: z.literal('return-window'),
      originEncounterId: z.literal(encounterId), paymentPolicy: z.literal('waived'), status: z.literal('first-visit') }) }).parse(await returned.json())
    expect(visit.data.caseId).not.toBe(outpatientCaseId)
    const gate = runtime.moduleHost.ports.resolve(PAYMENT_GATE_POLICY_PORT)
    const payment = { workspaceId: returnActor.workspaceId, epoch: returnActor.epoch, patientId: labClosure.patientId,
      encounterId: visit.data.encounterId, caseId: visit.data.caseId, requestKind: 'registration' as const }
    expect(await gate.evaluatePaymentGate(payment)).toMatchObject({ data: { policy: 'waived', gateDecision: 'pass', paymentStatus: 'exempted' } })
    expect(await gate.evaluatePaymentGate({ ...payment, requestKind: 'laboratory' })).toMatchObject({ data: { policy: 'required', gateDecision: 'block' } })
    expect(await gate.evaluatePaymentGate({ ...payment, patientId: 'other' })).toMatchObject({ data: { gateDecision: 'block' } })
    const document = documents.get(encounterId)!
    const edit = await runtime.app.request(`/api/his/v1/clinical-documents/${document.compositionId}/actions/revise`, mutation(doctorCookie, {
      expectedVersions: { [`Encounter/${encounterId}`]: runtime.fhir.read(returnActor, 'Encounter', encounterId).meta!.versionId,
        [`Composition/${document.compositionId}`]: document.compositionVersion },
      input: { document: { ...defaultOutpatientGateDocument, assessment: '回诊后修改旧记录。' }, reason: '验证原就诊写锁。' },
    }))
    expect(edit.status).toBe(409)
    expect(apiErrorSchema.parse(await edit.json()).error.message).toContain('回诊')
    expect(await (await returnVisit(doctorCookie, key)).json()).toMatchObject(visit)
    expect((await returnVisit(doctorCookie)).status).toBe(409)
    clock.advanceTo(returnActor, new Date(deadline + 1).toISOString())
    const expired = await returnVisit(doctorCookie)
    expect(expired.status).toBe(409)
    expect(apiErrorSchema.parse(await expired.json()).error.message).toContain('72')
    expect(await (await returnVisit(doctorCookie, key)).json()).toMatchObject(visit)
    const history = await runtime.app.request(`/api/his/v1/doctor/cases/${visit.data.caseId}/history?source=local-completed&page=1&pageSize=10`, { headers: { cookie: doctorCookie } })
    expect(await history.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ entryId: outpatientCaseId })]) })
    expect(runtime.fhir.read(returnActor, 'Encounter', encounterId).status).toBe('completed')
    expect(runtime.fhir.read(returnActor, 'Encounter', visit.data.encounterId)).toMatchObject({ status: 'in-progress', subject: { reference: `Patient/${labClosure.patientId}` } })
    const issue = () => runtime.app.request('/api/his/v1/longitudinal/closures/issue-external', mutation(doctorCookie, {
      input: { patientId: labClosure.patientId, encounterId: visit.data.encounterId, placerOrderNo: 'SYN-EXT-1',
        service: '合成外送检查', performer: '合成外院', priority: 'urgent' },
    }))
    const issued = await issue()
    expect(issued.status, await issued.clone().text()).toBe(200)
    const external = z.object({ data: z.object({ closureId: z.string(), serviceRequestId: z.string() }) }).parse(await issued.json())
    expect(await (await issue()).json()).toMatchObject(external)
    const due = new Date(Date.parse(runtime.commands.businessClock.now(returnActor)) + 7200000).toISOString()
    expect((await list()).filter(row => row.originEncounterId === visit.data.encounterId)).toMatchObject([{
      kind: 'external-procedure-tracking', escalationDeadlineAt: due, pendingRequestIds: [external.data.serviceRequestId],
    }])
    expect(runtime.fhir.read(returnActor, 'Task', external.data.closureId)).toMatchObject({
      focus: { reference: `ServiceRequest/${external.data.serviceRequestId}` }, requestedPeriod: { end: due },
    })
    const admin = await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveRequestActor(new Headers(mutation(adminCookie, {}).headers), 'POST', '/api/his/v1/evidence/external-reports/ingest')
    const ingest = () => runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).ingestExternalReport({
      context: admin, idempotencyKey: randomUUID(), body: { ingestionChannel: 'diagnostic-report-feed', sourceSystem: 'synthetic-lis',
        fillerReportNo: 'SYN-R1', placerOrderNo: 'SYN-EXT-1', patientId: labClosure.patientId, category: 'laboratory',
        reportStatus: 'final', observations: [], conclusionText: '合成外送结果' },
    })
    const received = ingest().data
    expect(received.receipt?.serviceRequestId).toBe(external.data.serviceRequestId)
    expect(ingest().data.diagnosticReportId).toBe(received.diagnosticReportId)
    expect((await list()).find(row => row.closureId === external.data.closureId)).toMatchObject({
      status: 'pending-review', pendingRequestIds: [], reports: [{ reportId: received.diagnosticReportId, reportVersion: 1 }],
    })
    await runtime.dispatchPending()
    const original = (await list()).find(row => row.closureId === labClosure.closureId)!.reports[0]!
    const follow = (reportVersion: number) => runtime.app.request('/api/his/v1/longitudinal/closures/abnormal-followup', mutation(doctorCookie, {
      input: { patientId: labClosure.patientId, closureId: labClosure.closureId, reportId: original.reportId, reportVersion, priority: 'high' },
    }))
    expect((await follow(original.reportVersion + 1)).status).toBe(409)
    const created = await follow(original.reportVersion)
    expect(created.status, await created.clone().text()).toBe(200)
    const abnormal = z.object({ data: z.object({ closureId: z.string() }) }).parse(await created.json())
    expect(await (await follow(original.reportVersion)).json()).toMatchObject(abnormal)
    expect(runtime.fhir.read(returnActor, 'Task', abnormal.data.closureId)).toMatchObject({
      focus: { reference: `DiagnosticReport/${original.reportId}` }, basedOn: original.serviceRequestIds.map(id => ({ reference: `ServiceRequest/${id}` })),
      output: [{ valueReference: { reference: `DiagnosticReport/${original.reportId}/_history/${original.reportVersion}` } }],
    })
    const reset = await runtime.app.request(`/api/sim/v1/scenario-runs/${returnActor.scenarioRunId}/actions/reset`, mutation(adminCookie, {}))
    expect(scenarioCommandResponseSchema.parse(await reset.json()).data.epoch).not.toBe(returnActor.epoch)
    expect((await returnVisit(doctorCookie, key)).ok).toBe(false)
  }, 60_000)

  it('备班医生签批结束闭环后仅可重读本人的原键回执', async () => {
    const { runtime, adminCookie, doctorCookie, examEncounterId, list } = await completedVisits()
    await runtime.dispatchPending()
    const exam = async () => (await list()).find(row => row.originEncounterId === examEncounterId)!
    const { closureId, patientId, reports } = await exam()
    const { reportId, reportVersion } = reports[0]!
    const backup = await createActivatedStaffDoctor({
      runtime, adminCookie, displayName: '备班医生', email: `backup-${randomUUID()}@demo.clinmesh.local`,
      roleAssignment: { roleCode: 'outpatient-doctor', departmentId: 'organization-clinmesh' },
    })
    const actor = await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveRequestActor(
      new Headers({ cookie: backup.cookie }), 'GET', '/api/his/v1/longitudinal/closures')
    runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
      subjectKind: 'diagnostic-closure', subjectId: closureId, patientId, organizationId: actor.organizationId!,
      practitionerRoleId: backup.practitionerRoleId, sourceReference: `Task/${closureId}`,
    })
    const path = `/api/his/v1/longitudinal/closures/${closureId}`
    const reviewed = await runtime.app.request(path + '/actions/review', mutation(backup.cookie, {
      expectedVersions: { [`DiagnosticReport/${reportId}`]: String(reportVersion) }, input: { patientId, reportId, reportVersion },
    }))
    expect(reviewed.status, await reviewed.clone().text()).toBe(200)
    const rows = await runtime.app.request('/api/his/v1/longitudinal/closures', { headers: { cookie: backup.cookie } })
    const { revision, changeset } = closureListResponseSchema.parse(await rows.json()).closures.find(row => row.closureId === closureId)!
    const target = { patientId, revision, changesetId: changeset!.changesetId, rev: changeset!.rev }
    const edit = await runtime.app.request(path + '/actions/edit', mutation(backup.cookie, { ...target, actions: [
      { kind: 'release', explanation: '无需告知', nextStep: '复诊', reports: [{ reportId, reportVersion }],
        pendingRequestIds: [], needsFollowup: false, notify: false },
    ] }))
    expect(edit.status, await edit.clone().text()).toBe(200)
    const draft = { ...target, rev: target.rev + 1 }
    expect((await runtime.app.request(path + '/actions/preview', mutation(backup.cookie, draft))).status).toBe(200)
    const key = randomUUID()
    const sign = (cookie = backup.cookie, idempotencyKey = key, body = draft) =>
      runtime.app.request(path + '/actions/apply', mutationWithKey(cookie, body, idempotencyKey))
    const signed = await sign()
    expect(signed.status, await signed.clone().text()).toBe(200)
    const receipt = closureCommandResponseSchema.parse(await signed.json())
    const closed = await exam()
    expect(closed.status).toBe('closed')
    const replay = await sign()
    expect(replay.status).toBe(200)
    expect(closureCommandResponseSchema.parse(await replay.json())).toEqual(receipt)
    expect((await sign(backup.cookie, randomUUID())).status).toBe(403)
    expect((await sign(doctorCookie)).status).toBe(403)
    expect((await sign(backup.cookie, key, { ...draft, patientId: randomUUID() })).status).toBe(409)
    expect(await exam()).toEqual(closed)
  }, 60_000)

  it.each([false, true])('四类医技在完诊后真实分批回报，不丢失主诊责任，先结束功能检查 %s', async closeBeforeCorrection => {
    const { assetDirectories, runtime, adminCookie, doctorCookie, encounterId, examEncounterId, readCase, outpatientCaseId, examCaseId, list } = await completedVisits()
    expect((await list()).map(c => c.pendingRequestIds.length).sort()).toEqual([1, 3])
    let partial = false
    while ((await runtime.dispatcher.dispatchOnce()) !== undefined) {
      if ((await list()).some(c => c.status === 'partial-reported' && c.reports.some(r => r.pendingReview))) partial = true
    }
    expect(partial).toBe(true)
    const closures = await list()
    expect(closures.map(c => c.status)).toEqual(['pending-review', 'pending-review'])
    expect(closures.map(c => c.reports.length).sort()).toEqual([1, 3])
    const other = await createActivatedStaffDoctor({
      runtime, adminCookie, displayName: '非责任医生', email: `other-${randomUUID()}@demo.clinmesh.local`,
      roleAssignment: { roleCode: 'outpatient-doctor', departmentId: 'organization-clinmesh' },
    })
    const lab = (await readCase(outpatientCaseId)).laboratoryRequests!.requests[0]!
    const labReport = lab.report!
    const acknowledgeLab = (cookie: string) => runtime.app.request(
      `/api/his/v1/laboratory-requests/${lab.id}/reports/${labReport.diagnosticReportId}/actions/acknowledge`,
      mutation(cookie, { expectedVersions: { [`DiagnosticReport/${labReport.diagnosticReportId}`]: labReport.diagnosticReportVersion },
        input: { expectedRequestVersion: lab.version } }),
    )
    const denied = await acknowledgeLab(other.cookie)
    expect(denied.status).toBe(403)
    expect(apiErrorSchema.parse(await denied.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    const acknowledged = await acknowledgeLab(doctorCookie)
    expect(acknowledged.status, await acknowledged.clone().text()).toBe(200)
    acknowledgeLaboratoryReportResponseSchema.parse(await acknowledged.json())
    const labClosure = (await list()).find(c => c.originEncounterId === encounterId)!
    expect(labClosure.reports.filter(r => !r.pendingReview).map(r => r.reportId)).toEqual([labReport.diagnosticReportId])
    expect(labClosure.reports.filter(r => r.pendingReview)).toHaveLength(2)
    const review = (closure: typeof labClosure, reportId: string, cookie = doctorCookie) => runtime.app.request(
      `/api/his/v1/longitudinal/closures/${closure.closureId}/actions/review`,
      mutation(cookie, { expectedVersions: { [`DiagnosticReport/${reportId}`]: '1' },
        input: { patientId: closure.patientId, reportId, reportVersion: 1 } }))
    expect((await review(labClosure, labReport.diagnosticReportId, other.cookie)).status).toBe(403)
    expect(runtime.database.driver.prepare("SELECT outcome FROM audit_log WHERE operation='longitudinal.closure.review' ORDER BY sequence DESC LIMIT 1").get()).toEqual({ outcome: 'failed' })
    const unreviewed = labClosure.reports.find(r => r.pendingReview)!
    const detailPath = '/api/his/v1/longitudinal/closures/' + labClosure.closureId
    const detail = await runtime.app.request(detailPath, { headers: { cookie: doctorCookie } })
    expect(detail.status, await detail.clone().text()).toBe(200)
    const full = await readCase(outpatientCaseId)
    expect(await detail.json()).toMatchObject({ closure: { reviewTasks: expect.arrayContaining([
      expect.objectContaining({ reportId: labReport.diagnosticReportId, reportVersion: 1, findings: expect.any(Array),
        localReport: full.laboratoryRequests!.requests[0]!.report }),
      expect.objectContaining({ localReport: full.imagingRequests!.requests[0]!.report }),
      expect.objectContaining({ localReport: full.pathologyRequests!.requests[0]!.report }),
    ]) } })
    runtime.database.driver.exec(`CREATE TEMP TRIGGER reject_review BEFORE UPDATE ON diagnostic_closure
      BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END`)
    try {
      expect((await review(labClosure, unreviewed.reportId)).status).toBe(500)
    } finally {
      runtime.database.driver.exec('DROP TRIGGER reject_review')
    }
    const afterRollback = (await list()).find(c => c.closureId === labClosure.closureId)!
    expect(afterRollback).toEqual(labClosure)
    for (const { reportId } of labClosure.reports) {
      const response = await review(labClosure, reportId)
      expect(response.status, await response.clone().text()).toBe(200)
    }
    expect((await list()).find(c => c.closureId === labClosure.closureId)!.reports.every(r => !r.pendingReview)).toBe(true)
    const signedClosure = async () => (await list()).find(row => row.closureId === labClosure.closureId)!
    const batch = async (actions: unknown[], closureId = labClosure.closureId) => {
      const { revision, patientId, changeset } = (await list()).find(row => row.closureId === closureId)!
      const target = { patientId, revision, changesetId: changeset!.changesetId, rev: changeset!.rev }
      const post = ({ stage, ...input }: { stage: string } & Record<string, unknown>, key = randomUUID(), cookie = doctorCookie) => runtime.app.request(
        `/api/his/v1/longitudinal/closures/${closureId}/actions/${stage === 'sign' ? 'apply' : stage}`, mutationWithKey(cookie, input, key))
      const edit = await post({ ...target, stage: 'edit', actions })
      expect(edit.status, await edit.clone().text()).toBe(200)
      const draft = { ...target, rev: target.rev + 1 }
      expect((await post({ ...draft, stage: 'sign' })).status).toBe(409)
      const preview = await post({ ...draft, stage: 'preview' })
      expect(preview.status, await preview.clone().text()).toBe(200)
      const key = randomUUID()
      const sign = { ...draft, stage: 'sign' }
      expect((await post(sign, key, other.cookie)).status).toBe(403)
      const before = await list()
      runtime.database.driver.exec(`CREATE TEMP TRIGGER reject_apply BEFORE UPDATE OF release_events_json ON diagnostic_closure
        BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END`)
      try {
        expect((await post(sign, key)).status).toBe(500)
      } finally { runtime.database.driver.exec('DROP TRIGGER reject_apply') }
      expect(await list()).toEqual(before)
      const signed = await post(sign, key)
      expect(signed.status, await signed.clone().text()).toBe(200)
      const receipt = closureCommandResponseSchema.parse(await signed.json())
      const replay = await post(sign, key)
      expect(replay.status).toBe(200)
      expect(closureCommandResponseSchema.parse(await replay.json())).toEqual(receipt)
      expect(runtime.database.driver.prepare(`SELECT operation, outcome, sequence FROM audit_log WHERE audit_id=?`).get(receipt.auditId))
        .toEqual({ operation: 'longitudinal.action.apply', outcome: 'success', sequence: expect.any(Number) })
      expect(runtime.database.driver.prepare(`SELECT status,command_operation,created_seq,json_extract(receipt_json,'$.auditId') AS auditId
        FROM clinical_changeset_group WHERE changeset_id=? AND execution_idempotency_key=?`).get(target.changesetId, key))
        .toEqual({ status: 'committed', command_operation: 'longitudinal.action.apply', created_seq: expect.any(Number), auditId: receipt.auditId })
      return () => post(sign, key)
    }
    const release = (reportId: string, explanation: string) => ({ kind: 'release', explanation, nextStep: '复诊',
      reports: [{ reportId, reportVersion: 1 }], pendingRequestIds: [], needsFollowup: true, notify: true })
    const clientRes = await runtime.app.request('/api/agent/v1/clients', mutation(adminCookie, { name: '合成放行草稿' }))
    const { agentClientId } = agentClientSchema.parse(await clientRes.json())
    const grant = (operationIds: string[]) => runtime.app.request('/api/agent/v1/grants', mutation(adminCookie, {
      agentClientId, operationIds, practitionerRoleId: labClosure.ownerRoleId, purpose: 'assist', ttlSeconds: 300,
    }))
    expect((await grant(['longitudinal.action.apply'])).status).toBe(403)
    const agent = await grant(['clinical-changeset.propose'])
    expect(agent.status).toBe(200)
    const { token } = await agent.json() as { token: string }
    const propose = async () => {
      const row = await signedClosure()
      return runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: JSON.stringify({ input: { subjectKind: 'diagnostic-closure', subjectId: row.closureId, expectedRev: row.changeset!.rev,
          turnId: randomUUID(), proposals: [{ groupKind: 'longitudinal-action', entries: [{ fieldPath: 'longitudinal.actions',
            value: { revision: row.revision, actions: [release(labReport.diagnosticReportId, '助手建议')] } }] }] } }),
      })
    }
    const suggestion = await propose()
    expect(suggestion.status, await suggestion.clone().text()).toBe(200)
    expect((await signedClosure()).changeset?.draft?.actions).toEqual([release(labReport.diagnosticReportId, '助手建议')])
    expect((await signedClosure()).releases).toEqual([])
    expect((await propose()).status).toBe(409)
    const replayFirst = await batch([release(labReport.diagnosticReportId, '首批说明')])
    await batch([release(unreviewed.reportId, '第二批说明')])
    expect((await signedClosure()).releases?.map(item => item.explanation)).toEqual(['首批说明', '第二批说明'])
    const firstRelease = (await signedClosure()).releases![0]!.releaseId
    await batch([{ kind: 'contact', releaseId: firstRelease, contact: 'phone-verified', note: '合成电话记录' }])
    expect((await signedClosure()).releases?.map(item => item.contact)).toEqual(['phone-verified', 'pending'])
    const authorityDatabasePath = runtime.database.databasePath
    const backupPath = `${authorityDatabasePath}.backup`
    const destinationPath = `${authorityDatabasePath}.restored`
    const backup = await backupDatabase(runtime.database, backupPath)
    expect(await restoreDatabase({ authorityDatabasePath, backupPath, destinationPath, busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })).toEqual(backup)
    const restored = openClinMeshDatabase({ databasePath: destinationPath, busyTimeoutMs: 5000 })
    try {
      expect(canonicalStateHash(restored)).toBe(backup.canonicalStateHash)
      expect(restored.driver.prepare('SELECT count(*) AS n FROM diagnostic_closure').get()).toEqual({ n: 2 })
      expect(restored.driver.prepare("SELECT count(*) AS n FROM diagnostic_closure_report_link WHERE status='reported'").get()).toEqual({ n: 4 })
      expect(restored.driver.pragma('foreign_key_check')).toEqual([])
    } finally { restored.close() }

    const examClosure = closures.find(c => c.originEncounterId === examEncounterId)!
    const originalId = examClosure.reports[0]!.reportId
    const examState = async () => (await list()).find(row => row.closureId === examClosure.closureId)!
    if (closeBeforeCorrection) {
      expect((await review(examClosure, originalId)).status).toBe(200)
      await batch([{ ...release(originalId, '无需告知'), needsFollowup: false, notify: false }], examClosure.closureId)
      expect((await examState()).status).toBe('closed')
      expect((await examState()).changeset).toBeUndefined()
    }
    const exam = (await readCase(examCaseId)).examinationRequests!.requests[0]!
    const original = exam.report!
    const path = `/api/his/v1/examination-requests/${exam.id}/reports`
    const correction = await runtime.app.request(`${path}/${original.diagnosticReportId}/actions/correct`, mutation(adminCookie, {
      expectedVersions: { [`DiagnosticReport/${original.diagnosticReportId}`]: original.diagnosticReportVersion },
      input: { expectedRequestVersion: exam.version, conclusion: '复核后更正心率', reason: '核对原始记录',
        results: [{ code: 'ventricular-rate', display: '心室率', interpretation: 'normal',
          referenceRange: { low: 60, high: 100, text: '60-100 bpm' },
          unit: { code: '/min', display: '次/分', system: 'http://unitsofmeasure.org' }, value: 80 }] },
    }))
    expect(correction.status, await correction.clone().text()).toBe(200)
    const current = correctExaminationReportResponseSchema.parse(await correction.json()).data
    expect((await examState()).changeset?.changesetId).toEqual(expect.any(String))
    if (closeBeforeCorrection) expect((await examState()).changeset?.changesetId).not.toBe(examClosure.changeset?.changesetId)
    else expect((await examState()).changeset?.changesetId).toBe(examClosure.changeset?.changesetId)
    expect((await examState()).releases).toEqual([])
    const reviews = async () => (await list()).find(c => c.closureId === examClosure.closureId)!.reports
    expect((await reviews()).map(r => r.reportId).sort()).toEqual([original.diagnosticReportId, current.diagnosticReportId].sort())
    expect((await reviews()).filter(r => r.pendingReview).map(r => r.reportId)).toEqual([current.diagnosticReportId])
    const actor = await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveRequestActor(new Headers({ cookie: doctorCookie }), 'GET', '/api/his/v1/longitudinal/closures')
    const check = () => runtime.moduleHost.ports.resolve(CLOSURE_RESOLUTION_PORT).assertResolvable(actor, {
      closureId: examClosure.closureId, resolution: 'normal-no-contact-needed',
    })
    const db = runtime.database.driver
    db.prepare(`UPDATE diagnostic_closure_report_link SET events_json=json_insert(events_json,'$[#]',json(?))
      WHERE closure_id=? AND report_id=? AND report_version=1`).run(
      JSON.stringify({ kind: 'disposition', contact: 'not-required', responsibility: 'resolved' }), examClosure.closureId, current.diagnosticReportId,
    )
    expect(check).toThrow(expect.objectContaining({ status: 422, code: 'CLOSURE_RESOLUTION_INVALID' }))
    const confirm = await runtime.app.request(`${path}/${current.diagnosticReportId}/actions/acknowledge`, mutation(doctorCookie, {
      expectedVersions: { [`DiagnosticReport/${current.diagnosticReportId}`]: '1' }, input: { expectedRequestVersion: current.requestVersion },
    }))
    expect(confirm.status, await confirm.clone().text()).toBe(200)
    acknowledgeExaminationReportResponseSchema.parse(await confirm.json())
    expect((await reviews()).filter(r => r.pendingReview)).toEqual([])
    expect(check).not.toThrow()
    expect((await review(examClosure, original.diagnosticReportId)).status).toBe(409)
    const evidence = runtime.moduleHost.ports.resolve(CLOSURE_REVIEW_PORT)
    const target = { closureId: examClosure.closureId, patientId: examClosure.patientId,
      reports: [{ reportId: current.diagnosticReportId, reportVersion: 1 }] }
    const proof = (context: typeof actor) => evidence.requireReviewed(context, target)
    expect(() => proof(actor)).toThrow(expect.objectContaining({ status: 409 }))
    expect((await review(examClosure, current.diagnosticReportId)).status).toBe(200)
    expect(proof(actor)).toMatchObject({ pendingRequestIds: [], reviews: [{ reviewedByRoleId: actor.practitionerRoleId }] })
    expect(() => proof({ ...actor, epoch: 'stale' })).toThrow()
    const backupActor = await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveRequestActor(
      new Headers({ cookie: other.cookie }), 'GET', '/api/his/v1/longitudinal/closures')
    const team = runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
    const reminders = async (cookie: string) => {
      const response = await runtime.app.request('/api/his/v1/clinical-changesets/my-items', { headers: { cookie } })
      return personalItemsResponseSchema.parse(await response.json()).items.flatMap(item =>
        item.kind === 'closure-review' ? [item.target.reference] : [])
    }
    const updatedLab = (await readCase(outpatientCaseId)).laboratoryRequests!.requests[0]!
    const amended = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${lab.id}/reports/${labReport.diagnosticReportId}/actions/correct`,
      mutation(adminCookie, {
        expectedVersions: { [`DiagnosticReport/${labReport.diagnosticReportId}`]: labReport.diagnosticReportVersion },
        input: { expectedRequestVersion: updatedLab.version, reason: '合成复查', conclusion: '复查白细胞',
          results: [{ code: '6690-2', value: 8.1 }, { code: '718-7', value: 132 }] },
      }))
    expect(amended.status, await amended.clone().text()).toBe(200)
    const amendment = correctLaboratoryReportResponseSchema.parse(await amended.json())
    const correctedLab = amendment.data.diagnosticReportId
    const correctionEffect = amendment.effects.find(effect => effect.reference === `Task/${labClosure.taskId}`)
    expect(correctionEffect).toMatchObject({ kind: 'updated', versionId: expect.any(String) })
    const amendedTask = runtime.fhir.vread(actor, 'Task', labClosure.taskId, correctionEffect!.versionId!)
    expect(amendedTask.businessStatus).toEqual({ text: 'reopened-by-amendment' })
    expect(JSON.stringify(amendedTask.note)).toContain(`"releaseId":"${firstRelease}"`.replaceAll('"', '\\"'))
    expect((await signedClosure()).releases?.map(item => item.explanation)).toEqual(['第二批说明'])
    expect((await signedClosure()).status).toBe('reopened-by-amendment')
    expect((await signedClosure()).recalls).toMatchObject([{ releaseId: firstRelease, reportId: labReport.diagnosticReportId }])
    const reference = labClosure.closureId + '/' + correctedLab
    expect(await reminders(doctorCookie)).toEqual([reference])
    expect(await reminders(other.cookie)).toEqual([])
    team.recordBackupDoctorTakeover(backupActor, {
      subjectKind: 'diagnostic-closure', subjectId: labClosure.closureId, patientId: labClosure.patientId,
      organizationId: labClosure.organizationId, practitionerRoleId: backupActor.practitionerRoleId!,
    })
    expect((await replayFirst()).status).toBe(403)
    expect(await reminders(doctorCookie)).toEqual([])
    expect((await reminders(other.cookie)).sort()).toEqual(labClosure.reports.map(r =>
      labClosure.closureId + '/' + (r.reportId === labReport.diagnosticReportId ? correctedLab : r.reportId)).sort())
    expect((await review(labClosure, correctedLab)).status).toBe(403)
    const initial = await readCase(outpatientCaseId)
    const studies = [initial.imagingRequests!.requests[0]!, initial.pathologyRequests!.requests[0]!]
    for (const [index, request] of studies.entries()) {
      const study = await runtime.app.request('/api/his/v1/imaging-studies/' + request.report!.studyId, { headers: { cookie: other.cookie } })
      expect(study.status).toBe(200)
      const directory = assetDirectories[index]!
      await rename(directory, directory + '.offline')
      try {
        const denied = await review(labClosure, request.report!.diagnosticReportId, other.cookie)
        expect(denied.status).toBe(409)
        expect(apiErrorSchema.parse(await denied.json()).error.code).toBe('IMAGING_STUDY_UNAVAILABLE')
      } finally {
        await rename(directory + '.offline', directory)
      }
      expect((await review(labClosure, request.report!.diagnosticReportId, other.cookie)).status).toBe(200)
    }
    const subject = { subjectKind: 'diagnostic-closure', subjectId: examClosure.closureId } as const
    team.recordBackupDoctorTakeover(backupActor, { ...subject, patientId: target.patientId,
      organizationId: examClosure.organizationId, practitionerRoleId: backupActor.practitionerRoleId! })
    expect((await review(examClosure, current.diagnosticReportId)).status).toBe(403)
    expect(() => proof(actor)).toThrow(expect.objectContaining({ status: 403 }))
    expect(() => proof(backupActor)).toThrow(expect.objectContaining({ status: 409 }))
    expect(await reminders(doctorCookie)).toEqual([])
    expect(await reminders(other.cookie)).toContain(examClosure.closureId + '/' + current.diagnosticReportId)
    const takeover = await review(examClosure, current.diagnosticReportId, other.cookie)
    expect(takeover.status, await takeover.clone().text()).toBe(200)
    expect(await reminders(other.cookie)).toEqual([reference])
    expect(proof(backupActor)).toMatchObject({ reviews: [{ reviewedByRoleId: backupActor.practitionerRoleId }] })
    const originalAcknowledgement = db.prepare('SELECT 1 FROM laboratory_report_acknowledgement WHERE diagnostic_report_id=?').get(original.diagnosticReportId)
    if (closeBeforeCorrection) expect(originalAcknowledgement).toEqual({ '1': 1 })
    else expect(originalAcknowledgement).toBeUndefined()
    const remaining = (await signedClosure()).releases![0]!
    expect(new WorkspaceRepository(runtime.database).markScenarioRunCompleted(actor, new Date().toISOString())).toBe(true)
    const issue = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', mutation(other.cookie, {
      input: { scopeKind: 'result', scopeId: `closure/${labClosure.closureId}` },
    }))
    expect(issue.status, await issue.clone().text()).toBe(200)
    const { entryToken } = issueEntryResponseSchema.parse(await issue.json())
    const birthDate = runtime.fhir.read(actor, 'Patient', labClosure.patientId).birthDate
    const exchange = await runtime.app.request('/api/patient-channel/exchange', mutation('', { entryToken, birthDate }))
    expect(exchange.status, await exchange.clone().text()).toBe(200)
    const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!
    const results = await runtime.app.request('/api/patient-channel/results', { headers: { cookie, 'x-patient-page': exchange.headers.get('x-patient-page')! } })
    expect(await results.json()).toMatchObject({ releases: [{ releaseId: remaining.releaseId, confirmed: false }] })
    const request = mutation(cookie, { releaseId: remaining.releaseId, expectedReports: remaining.reports })
    const confirmation = await runtime.app.request('/api/patient-channel/results/confirm', {
      ...request, headers: { ...request.headers, 'x-patient-page': exchange.headers.get('x-patient-page')! },
    })
    expect(confirmation.status, await confirmation.clone().text()).toBe(200)
    expect((await signedClosure()).releases).toMatchObject([{ contact: 'patient-confirmed' }])
  }, 60_000)

  it('四类更正统一产出 corrected 报告、发射同事务钩子、支持连续更正与已阅，并拒绝被取代的旧报告', async () => {
    const { adminCookie, doctorCookie, examCaseId, outpatientCaseId, readCase, runtime } = await setupFourDiagnosticsVisit()
    const publishedHooks: DiagnosticsReportPublishedHookPayload[] = []
    const correctedHooks: Array<{
      payload: DiagnosticsReportCorrectedHookPayload
      observedCurrentReportId: string | null
      observedRequestStatus: string | null
      observedRevisionOfReportId: string | null
      observedProvenanceId: string | null
    }> = []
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
      handler: (payload) => {
        const newReportId = payload.reportReference.split('/')[1]!
        const reqRow = runtime.database.driver.prepare(
          'SELECT diagnostic_report_id, status FROM laboratory_request WHERE request_id = ?',
        ).get(payload.requestId) as { diagnostic_report_id: string | null; status: string } | undefined
        const revRow = runtime.database.driver.prepare(
          'SELECT revision_of_diagnostic_report_id, provenance_id FROM laboratory_report_revision WHERE diagnostic_report_id = ?',
        ).get(newReportId) as { revision_of_diagnostic_report_id: string; provenance_id: string } | undefined
        correctedHooks.push({
          payload,
          observedCurrentReportId: reqRow?.diagnostic_report_id ?? null,
          observedRequestStatus: reqRow?.status ?? null,
          observedRevisionOfReportId: revRow?.revision_of_diagnostic_report_id ?? null,
          observedProvenanceId: revRow?.provenance_id ?? null,
        })
      },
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
              results: [
                { code: '6690-2', value: round === 1 ? 8.1 : 7.8 },
                { code: '718-7', value: 132 },
              ],
            },
          }
        : kind === 'examination'
          ? (() => {
              const unchangedInitialItem = initialRequests.examination.report!.results.find(
                item => item.code !== 'ventricular-rate',
              )!
              return {
                expectedVersions: baseExpectedVersions,
                input: {
                  conclusion: round === 1 ? '第一次更正：窦性心律，心率 78 次/分。' : '第二次更正：窦性心律，偶发房早。',
                  expectedRequestVersion: request.version,
                  reason: round === 1 ? '复核心电图波形第一次更正' : '复核节律条第二次更正',
                  results: [
                    {
                      code: 'ventricular-rate',
                      display: '心室率',
                      interpretation: 'normal' as const,
                      referenceRange: { low: 60, high: 100, text: '60-100 bpm' },
                      unit: { code: '/min', display: '次/分', system: 'http://unitsofmeasure.org' as const },
                      value: round === 1 ? 78 : 82,
                    },
                    unchangedInitialItem,
                    {
                      code: 'pr-interval-supplemental',
                      display: '补充 PR 间期',
                      interpretation: 'normal' as const,
                      referenceRange: { low: 120, high: 200, text: '120-200 ms' },
                      unit: { code: 'ms', display: 'ms', system: 'http://unitsofmeasure.org' as const },
                      value: round === 1 ? 160 : 170,
                    },
                    {
                      code: 'synthetic-rhythm-regular',
                      display: '合成节律规则标志',
                      interpretation: 'normal' as const,
                      referenceRange: { text: '规则' },
                      value: true,
                    },
                    {
                      code: 'synthetic-rhythm-description',
                      display: '合成节律描述',
                      interpretation: 'normal' as const,
                      referenceRange: { text: '窦性心律' },
                      value: round === 1 ? '窦性心律' : '窦性心律伴偶发房早',
                    },
                    {
                      code: 'synthetic-rhythm-code',
                      display: '合成节律编码',
                      interpretation: 'normal' as const,
                      referenceRange: { text: '窦性心律' },
                      value: { system: 'urn:clinmesh:synthetic-rhythm', code: 'sinus', display: '窦性心律' },
                    },
                  ],
                },
              }
            })()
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

    const assertObservationStatuses = async (
      diagnosticReportId: string,
      expected: Record<string, 'final' | 'corrected'>,
    ) => {
      const reportRes = await runtime.app.request(`/fhir/R5/DiagnosticReport/${diagnosticReportId}`, {
        headers: { cookie: doctorCookie },
      })
      expect(reportRes.status).toBe(200)
      const report = fhirResourceSchema.extend({
        result: z.array(z.object({ reference: z.string().startsWith('Observation/') })),
      }).parse(await reportRes.json())
      const observations = new Map<string, ReturnType<typeof fhirResourceSchema.parse>>()
      for (const { reference } of report.result) {
        const obsRes = await runtime.app.request(`/fhir/R5/${reference}`, { headers: { cookie: doctorCookie } })
        expect(obsRes.status, reference).toBe(200)
        const observation = fhirResourceSchema.extend({
          code: z.object({ coding: z.array(z.object({ code: z.string() })).min(1) }),
          status: z.enum(['final', 'corrected']),
        }).parse(await obsRes.json())
        observations.set(observation.code.coding[0]!.code, observation)
      }
      expect(Object.fromEntries([...observations].map(([code, obs]) => [code, obs.status]))).toEqual(expected)
      if ('synthetic-rhythm-code' in expected) {
        expect(observations.get('synthetic-rhythm-regular')?.valueBoolean).toBe(true)
        expect(observations.get('synthetic-rhythm-description')?.valueString).toMatch(/^窦性心律/)
        expect(observations.get('synthetic-rhythm-code')?.valueCodeableConcept).toEqual({
          coding: [{ system: 'urn:clinmesh:synthetic-rhythm', code: 'sinus', display: '窦性心律' }],
        })
      }
    }
    const unchangedExamCode = initialRequests.examination.report!.results.find(
      item => item.code !== 'ventricular-rate',
    )!.code
    const observationStatuses = (kind: 'laboratory' | 'examination', round: 1 | 2) => (
      kind === 'laboratory'
        ? { '6690-2': 'corrected', '718-7': 'final' } as const
        : {
            'ventricular-rate': 'corrected',
            [unchangedExamCode]: 'final',
            'pr-interval-supplemental': round === 1 ? 'final' : 'corrected',
            'synthetic-rhythm-regular': 'final',
            'synthetic-rhythm-description': round === 1 ? 'final' : 'corrected',
            'synthetic-rhythm-code': 'final',
          } as const
    )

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

      // 校验 FHIR Observation.status 语义：值变化的项目写 corrected，未变项目与新增编码写 final
      if (kind === 'laboratory' || kind === 'examination') {
        await assertObservationStatuses(parsed.data.diagnosticReportId, observationStatuses(kind, 1))
      }

      // 校验同事务发布了两个钩子，且订阅方在“报告已更正”钩子回调内已可读到更正后的申请指针与修订链
      expect(publishedHooks).toHaveLength(1)
      expect(publishedHooks[0]).toMatchObject({
        kind,
        caseId: caseIdForKind(kind),
        reportReference: `DiagnosticReport/${parsed.data.diagnosticReportId}/_history/1`,
      })
      expect(correctedHooks).toHaveLength(1)
      expect(correctedHooks[0]).toMatchObject({
        payload: {
          kind,
          requestId: req.id,
          caseId: caseIdForKind(kind),
          previousReportReference: `DiagnosticReport/${req.report!.diagnosticReportId}/_history/${req.report!.diagnosticReportVersion}`,
          reportReference: `DiagnosticReport/${parsed.data.diagnosticReportId}/_history/1`,
          status: 'corrected',
        },
        observedCurrentReportId: parsed.data.diagnosticReportId,
        observedRequestStatus: 'reported',
        observedRevisionOfReportId: req.report!.diagnosticReportId,
        observedProvenanceId: parsed.data.provenanceId,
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
    const v2AckReplayByKind: Record<
      'laboratory' | 'imaging' | 'pathology' | 'examination',
      { body: unknown; idempotencyKey: string }
    > = {
      laboratory: { body: null, idempotencyKey: '' },
      imaging: { body: null, idempotencyKey: '' },
      pathology: { body: null, idempotencyKey: '' },
      examination: { body: null, idempotencyKey: '' },
    }
    for (const kind of ['laboratory', 'imaging', 'pathology', 'examination'] as const) {
      const req = (kind === 'examination' ? afterRound1Exam : afterRound1)[`${kind}Requests`]!.requests[0]!
      expect(req.report?.status, kind).toBe('corrected')
      expect(req.report?.revisionNumber, kind).toBe(2)
      expect(req.report?.revisionOfDiagnosticReportId, kind).toBe(v1ReportIds[kind].id)
      expect(req.previousReports, kind).toHaveLength(1)
      expect(req.previousReports[0]?.status, kind).toBe('final')

      // 被取代的 v1 旧报告不能更正也不能已阅（断言精确错误码与旧报告冲突）
      const staleCorrectRes = await correctOnce(kind, {
        id: req.id,
        version: req.version,
        report: { diagnosticReportId: v1ReportIds[kind].id, diagnosticReportVersion: v1ReportIds[kind].version },
      }, 2)
      expect(staleCorrectRes.status, `${kind} stale correct`).toBe(409)
      expect(apiErrorSchema.parse(await staleCorrectRes.json()).error).toMatchObject({
        code: 'WORKFLOW_CONFLICT',
        conflict: {
          currentStatus: 'superseded',
          resource: `DiagnosticReport/${v1ReportIds[kind].id}`,
        },
      })

      const staleAckRes = await runtime.app.request(
        `/api/his/v1/${kind}-requests/${req.id}/reports/${v1ReportIds[kind].id}/actions/acknowledge`,
        mutation(doctorCookie, {
          expectedVersions: { [`DiagnosticReport/${v1ReportIds[kind].id}`]: v1ReportIds[kind].version },
          input: { expectedRequestVersion: req.version },
        }),
      )
      expect(staleAckRes.status, `${kind} stale ack`).toBe(409)
      const staleAckErr = apiErrorSchema.parse(await staleAckRes.json()).error
      expect(staleAckErr.code, `${kind} stale ack code`).toBe('WORKFLOW_CONFLICT')
      expect(staleAckErr.message, `${kind} stale ack message`).toMatch(/Only the current signed .* report can be acknowledged/)

      // 对 v2 (corrected) 报告可以已阅，且在 v2 仍为当前报告时同幂等键重放返回首次结果
      const v2AckKey = `w4-2-v2-ack-${kind}-${randomUUID()}`
      const v2AckBody = {
        expectedVersions: { [`DiagnosticReport/${req.report!.diagnosticReportId}`]: req.report!.diagnosticReportVersion },
        input: { expectedRequestVersion: req.version },
      }
      v2AckReplayByKind[kind] = { body: v2AckBody, idempotencyKey: v2AckKey }
      const ackRes = await runtime.app.request(
        `/api/his/v1/${kind}-requests/${req.id}/reports/${req.report!.diagnosticReportId}/actions/acknowledge`,
        mutationWithKey(doctorCookie, v2AckBody, v2AckKey),
      )
      expect(ackRes.status, `${kind} v2 ack: ${await ackRes.clone().text()}`).toBe(200)
      const firstV2Ack = ackSchemas[kind].parse(await ackRes.json())

      const replayV2AckWhileCurrent = await runtime.app.request(
        `/api/his/v1/${kind}-requests/${req.id}/reports/${req.report!.diagnosticReportId}/actions/acknowledge`,
        mutationWithKey(doctorCookie, v2AckBody, v2AckKey),
      )
      expect(replayV2AckWhileCurrent.status, `${kind} v2 ack same-key replay while current`).toBe(200)
      expect(ackSchemas[kind].parse(await replayV2AckWhileCurrent.json())).toEqual(firstV2Ack)
    }

    // 3. 连续更正：corrected -> corrected (v3)，且已阅过的 v2 被取代后不能再更正或已阅（含同幂等键重放）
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
      if (kind === 'laboratory' || kind === 'examination') {
        await assertObservationStatuses(parsed.data.diagnosticReportId, observationStatuses(kind, 2))
      }

      // 已阅过的 v2 被取代后不能再已阅（新键与同键重放均返回 409 WORKFLOW_CONFLICT），也不能再更正
      const staleV2Ack = await runtime.app.request(
        `/api/his/v1/${kind}-requests/${latestReq.id}/reports/${v2Report.diagnosticReportId}/actions/acknowledge`,
        mutation(doctorCookie, {
          expectedVersions: { [`DiagnosticReport/${v2Report.diagnosticReportId}`]: v2Report.diagnosticReportVersion },
          input: { expectedRequestVersion: latestReq.version },
        }),
      )
      expect(staleV2Ack.status, `${kind} superseded v2 ack`).toBe(409)
      const staleV2AckErr = apiErrorSchema.parse(await staleV2Ack.json()).error
      expect(staleV2AckErr.code, `${kind} superseded v2 ack code`).toBe('WORKFLOW_CONFLICT')
      expect(staleV2AckErr.message, `${kind} superseded v2 ack message`).toMatch(/Only the current signed .* report can be acknowledged/)

      const staleV2Replay = await runtime.app.request(
        `/api/his/v1/${kind}-requests/${latestReq.id}/reports/${v2Report.diagnosticReportId}/actions/acknowledge`,
        mutationWithKey(doctorCookie, v2AckReplayByKind[kind].body, v2AckReplayByKind[kind].idempotencyKey),
      )
      expect(staleV2Replay.status, `${kind} superseded v2 same-key replay`).toBe(409)
      const staleV2ReplayErr = apiErrorSchema.parse(await staleV2Replay.json()).error
      expect(staleV2ReplayErr.code, `${kind} superseded v2 same-key replay code`).toBe('WORKFLOW_CONFLICT')
      expect(staleV2ReplayErr.message, `${kind} superseded v2 same-key replay message`).toMatch(/Only the current signed .* report can be acknowledged/)

      const staleV2Correct = await correctOnce(kind, {
        id: latestReq.id,
        version: latestReq.version,
        report: v2Report,
      }, 2)
      expect(staleV2Correct.status, `${kind} superseded v2 correct`).toBe(409)
      expect(apiErrorSchema.parse(await staleV2Correct.json()).error).toMatchObject({
        code: 'WORKFLOW_CONFLICT',
        conflict: {
          currentStatus: 'superseded',
          resource: `DiagnosticReport/${v2Report.diagnosticReportId}`,
        },
      })
    }

    // 4. 事实总账把 corrected 报告（含变动项 corrected 与未变项 final Observation）派生为 recordStatus='corrected' 且参与评分与红线
    const ledgerRes = await runtime.app.request(
      `/api/his/v1/outpatient/cases/${outpatientCaseId}/clinical-fact-ledger`,
      { headers: { cookie: doctorCookie } },
    )
    expect(ledgerRes.status, await ledgerRes.clone().text()).toBe(200)
    const ledger = clinicalFactLedgerSchema.parse(await ledgerRes.json())
    const correctedLabFacts = ledger.facts.filter(f => f.itemCode.code === '6690-2' && f.recordStatus === 'corrected')
    expect(correctedLabFacts.length).toBeGreaterThan(0)
    expect(correctedLabFacts.every(f => f.eligibleForScoringAndRedLine)).toBe(true)
    const unchangedLabFactsUnderCorrectedReport = ledger.facts.filter(f => f.itemCode.code === '718-7' && f.recordStatus === 'corrected')
    expect(unchangedLabFactsUnderCorrectedReport.length).toBeGreaterThan(0)
    expect(unchangedLabFactsUnderCorrectedReport.every(f => f.eligibleForScoringAndRedLine)).toBe(true)

    const examLedgerRes = await runtime.app.request(
      `/api/his/v1/outpatient/cases/${examCaseId}/clinical-fact-ledger`,
      { headers: { cookie: doctorCookie } },
    )
    expect(examLedgerRes.status, await examLedgerRes.clone().text()).toBe(200)
    const examLedger = clinicalFactLedgerSchema.parse(await examLedgerRes.json())
    const correctedExamFacts = examLedger.facts.filter(
      f => f.itemCode.code === 'ventricular-rate' && f.recordStatus === 'corrected',
    )
    expect(correctedExamFacts.length).toBeGreaterThan(0)
    expect(correctedExamFacts.every(f => f.eligibleForScoringAndRedLine)).toBe(true)
    for (const code of [unchangedExamCode, 'pr-interval-supplemental', 'synthetic-rhythm-code']) {
      const facts = examLedger.facts.filter(f => f.itemCode.code === code && f.recordStatus === 'corrected')
      expect(facts.length, code).toBeGreaterThan(0)
    }
  })

  it('终态运行仅允许当前 Epoch 迟到更正，普通写入和旧 Epoch 补救不留副作用', async () => {
    const { adminCookie, doctorCookie, examCaseId, readCase, runtime } = await setupFourDiagnosticsVisit()
    const request = (await readCase(examCaseId)).examinationRequests!.requests[0]!
    const diagnosticReportId = request.report!.diagnosticReportId
    const path = `/api/his/v1/examination-requests/${request.id}/reports/${diagnosticReportId}/actions/`
    const identity = runtime.moduleHost.ports.resolve(IDENTITY_PORT)
    const admin = await identity.resolveRequestActor(new Headers(mutation(adminCookie, {}).headers), 'POST', `${path}correct`)
    const doctor = await identity.resolveRequestActor(new Headers(mutation(doctorCookie, {}).headers), 'POST', `${path}acknowledge`)
    const diagnostics = runtime.moduleHost.ports.resolve(DIAGNOSTICS_PORT)
    const workspace = new WorkspaceRepository(runtime.database)
    expect(workspace.markScenarioRunCompleted(admin, new Date().toISOString())).toBe(true)
    const status = () => runtime.database.driver.prepare('SELECT status FROM scenario_run WHERE epoch=? AND scenario_run_id=?').get(admin.epoch, admin.scenarioRunId)
    expect(status()).toEqual({ status: 'completed' })
    const target = { diagnosticReportId, requestId: request.id, expectedRequestVersion: request.version,
      expectedVersions: { [`DiagnosticReport/${diagnosticReportId}`]: request.report!.diagnosticReportVersion } }
    const businessState = () => ['laboratory_request', 'laboratory_report_acknowledgement', 'laboratory_report_revision',
      'diagnostic_closure', 'diagnostic_closure_report_link', 'care_team_assignment', 'outbox_event', 'command_receipt',
      'fhir_resource', 'fhir_history'].map(table => runtime.database.driver.prepare(`SELECT * FROM ${table}${table.startsWith('fhir_') ? " WHERE resource_type <> 'AuditEvent'" : ''}`).all())
    const failedAudit = () => runtime.database.driver.prepare(`SELECT operation FROM audit_log WHERE workspace_id=? AND epoch=?
      AND outcome='failed' ORDER BY sequence DESC LIMIT 1`).get(admin.workspaceId, admin.epoch)
    const before = businessState()
    const inactive = expect.objectContaining({ code: 'CONTEXT_INACTIVE' })
    expect(() => diagnostics.acknowledgeExaminationReport({ ...target, context: doctor, idempotencyKey: randomUUID() })).toThrow(inactive)
    expect(businessState()).toEqual(before)
    expect(failedAudit()).toEqual({ operation: 'examination-report.acknowledge' })
    const correct = () => diagnostics.correctExaminationReport({ ...target, context: admin, idempotencyKey: randomUUID(),
      conclusion: '复核后更正心率', reason: '核对原始记录', results: [{ code: 'ventricular-rate', display: '心室率',
        interpretation: 'normal', referenceRange: { low: 60, high: 100, text: '60-100 bpm' },
        unit: { code: '/min', display: '次/分', system: 'http://unitsofmeasure.org' }, value: 80 }] })
    const corrected = correctExaminationReportResponseSchema.parse(correct()).data
    expect(runtime.fhir.read(admin, 'DiagnosticReport', corrected.diagnosticReportId).status).toBe('corrected')
    expect(status()).toEqual({ status: 'completed' })
    const reset = await runtime.app.request(`/api/sim/v1/scenario-runs/${admin.scenarioRunId}/actions/reset`, mutation(adminCookie, {}))
    expect(reset.status, await reset.clone().text()).toBe(200)
    expect(scenarioCommandResponseSchema.parse(await reset.json()).data.epoch).not.toBe(admin.epoch)
    const after = businessState()
    expect(correct).toThrow(inactive)
    expect(businessState()).toEqual(after)
    expect(failedAudit()).toEqual({ operation: 'examination-report.correct' })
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

    // 4. 新主诊（医生乙，非原开单医生甲）可以已阅，同幂等键重放在仍有权时返回首次回执
    const ackByBKey = `w4-2-doc-b-ack-${randomUUID()}`
    const ackByBBody = {
      expectedVersions: { [`DiagnosticReport/${labReport.diagnosticReportId}`]: labReport.diagnosticReportVersion },
      input: { expectedRequestVersion: labReq.version },
    }
    const ackByB = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${labReq.id}/reports/${labReport.diagnosticReportId}/actions/acknowledge`,
      mutationWithKey(doctorB.cookie, ackByBBody, ackByBKey),
    )
    expect(ackByB.status, await ackByB.clone().text()).toBe(200)
    const firstAck = acknowledgeLaboratoryReportResponseSchema.parse(await ackByB.json())
    expect(firstAck.data.acknowledgedBy).toBe(doctorB.practitionerId)
    expect(firstAck.effects).toHaveLength(1)

    const sameKeyReplayByB = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${labReq.id}/reports/${labReport.diagnosticReportId}/actions/acknowledge`,
      mutationWithKey(doctorB.cookie, ackByBBody, ackByBKey),
    )
    expect(sameKeyReplayByB.status).toBe(200)
    expect(acknowledgeLaboratoryReportResponseSchema.parse(await sameKeyReplayByB.json())).toEqual(firstAck)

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

    // 7. 此时无权岗位（交班只读的医生乙、无关医生丙）重复已阅（含原同幂等键重放）均返回 403 ROLE_NOT_ALLOWED
    const unauthorizedSameKeyReplayB = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${labReq.id}/reports/${labReport.diagnosticReportId}/actions/acknowledge`,
      mutationWithKey(doctorB.cookie, ackByBBody, ackByBKey),
    )
    expect(unauthorizedSameKeyReplayB.status).toBe(403)
    expect(apiErrorSchema.parse(await unauthorizedSameKeyReplayB.json()).error.code).toBe('ROLE_NOT_ALLOWED')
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
    const diagDraftParsed = diagnosisDraftResponseSchema.parse(await diagDraft.json())
    expect((await runtime.app.request(
      `/api/his/v1/encounters/${examEncounterId}/diagnosis/actions/confirm`,
      mutation(doctorCookie, { expectedVersions: await encVer(), input: { expectedDraftVersion: diagDraftParsed.data.draftVersion } }),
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
    const backupAckKey = `w4-2-backup-ack-${randomUUID()}`
    const backupAckBody = {
      expectedVersions: { [`DiagnosticReport/${corrected.diagnosticReportId}`]: '1' },
      input: { expectedRequestVersion: corrected.requestVersion },
    }
    try {
      const allowedBackup = await runtime.app.request(
        `/api/his/v1/examination-requests/${examReq.id}/reports/${corrected.diagnosticReportId}/actions/acknowledge`,
        mutationWithKey(backupDoctor.cookie, backupAckBody, backupAckKey),
      )
      expect(allowedBackup.status, await allowedBackup.clone().text()).toBe(200)
      const ackData = acknowledgeExaminationReportResponseSchema.parse(await allowedBackup.json())
      expect(ackData.data.acknowledgedBy).toBe(backupDoctor.practitionerId)
      expect(ackData.effects).toHaveLength(1)

      // 扩展点仍生效时，备班医生同键重放与新键重复已阅均返回首次结果
      const sameKeyReplayBackup = await runtime.app.request(
        `/api/his/v1/examination-requests/${examReq.id}/reports/${corrected.diagnosticReportId}/actions/acknowledge`,
        mutationWithKey(backupDoctor.cookie, backupAckBody, backupAckKey),
      )
      expect(sameKeyReplayBackup.status).toBe(200)
      expect(acknowledgeExaminationReportResponseSchema.parse(await sameKeyReplayBackup.json())).toEqual(ackData)

      const repeatBackup = await ackCorrected(backupDoctor.cookie, ackData.data.requestVersion)
      expect(repeatBackup.status).toBe(200)
      expect(acknowledgeExaminationReportResponseSchema.parse(await repeatBackup.json())).toMatchObject({
        data: ackData.data,
        effects: [],
      })
    } finally {
      unregisterAuthorizer()
    }

    // 5. 注销扩展点后，同幂等键重放与新键调用均返回 403 ROLE_NOT_ALLOWED
    const deniedSameKeyAfterUnregister = await runtime.app.request(
      `/api/his/v1/examination-requests/${examReq.id}/reports/${corrected.diagnosticReportId}/actions/acknowledge`,
      mutationWithKey(backupDoctor.cookie, backupAckBody, backupAckKey),
    )
    expect(deniedSameKeyAfterUnregister.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedSameKeyAfterUnregister.json()).error.code).toBe('ROLE_NOT_ALLOWED')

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
