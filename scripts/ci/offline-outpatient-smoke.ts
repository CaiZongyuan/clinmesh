import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'
import type { z } from 'zod'
import { editClinicalChangesetResponseSchema, readClinicalChangesetResponseSchema } from '../../packages/contracts/src/clinical-proposal.ts'
import { diseasePackCatalogListSchema } from '../../packages/contracts/src/disease-pack.ts'
import {
  PRACTITIONER_ROLE_HEADER,
  sameVisitReportViewResponseSchema,
  billingCaseSchema,
  caseLaboratoryCatalogSearchSchema,
  clinicalCatalogSchema,
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  confirmDiagnosisResponseSchema,
  commandResponseSchema,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  issueLaboratoryRequestResponseSchema,
  issuePrescriptionResponseSchema,
  laboratoryRequestDraftResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  prescriptionDraftResponseSchema,
  registrationCatalogSchema,
  scenarioStateSchema,
  sessionContextSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '../../packages/contracts/src/his.ts'
import { pciCaseSourceResponseSchema } from '../../packages/contracts/src/inpatient-pci-data.ts'
import { startSyntheticCaseResultSchema } from '../../packages/contracts/src/scenario.ts'
import { referenceDiagnosisCatalogSearchSchema, referenceLaboratoryCatalogSearchSchema, referenceMedicationCatalogSearchSchema } from '../../packages/contracts/src/reference-data.ts'
import { capabilityMatrixResponseSchema } from '../../packages/contracts/src/runtime-assembly.ts'
import { offlineOutpatientCase } from './offline-outpatient-case.ts'

interface Session {
  readonly cookie: string
  readonly roleId?: string
}

export async function runOfflineOutpatientSmoke(origin: string, password: string, send: typeof fetch = fetch) {
  async function request(path: string, init: RequestInit = {}) {
    const method = init.method ?? 'GET'
    const response = await send(new URL(path, origin), { ...init, signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${await response.text()}`)
    return response
  }

  async function login(role: string): Promise<Session> {
    const loginResponse = await request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email: `${role}@demo.clinmesh.local`, password }),
    })
    const cookie = loginResponse.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    assert.ok(cookie, `缺少 ${role} 会话 Cookie`)
    const session = await read({ cookie }, '/api/auth/context', sessionContextSchema)
    const roleId = session.actor.practitionerRoleId
    return { cookie, ...(roleId === undefined ? {} : { roleId }) }
  }

  async function read<T>(session: Session, path: string, schema: z.ZodType<T>): Promise<T> {
    return schema.parse(await (await request(path, { headers: { cookie: session.cookie } })).json())
  }

  async function command<T>(
    session: Session, path: string, schema: z.ZodType<{ data: T }>,
    input: unknown, expectedVersions?: Record<string, string>, method = 'POST',
  ): Promise<T> {
    const headers = new Headers({
      'content-type': 'application/json', cookie: session.cookie, origin, 'idempotency-key': randomUUID(),
    })
    if (session.roleId !== undefined) headers.set(PRACTITIONER_ROLE_HEADER, session.roleId)
    const response = await request(path, { method, headers, body: JSON.stringify({ input, expectedVersions }) })
    return schema.parse(await response.json()).data
  }

  const admin = await login('admin')
  const doctor = await login('doctor')
  const capabilities = await read(admin, '/api/assembly/v1/capabilities', capabilityMatrixResponseSchema)
  assert.equal(capabilities.referenceDataLevel, 'builtin-seed')
  assert.equal(capabilities.guidelineVerificationLevel, 'anchor-fingerprint')
  const packs = await read(admin, '/api/his/v1/catalogs/disease-packs', diseasePackCatalogListSchema)
  const official = packs.items.filter(pack => pack.trustLevel === 'builtin')
  assert.deepEqual(official.map(pack => pack.id).toSorted(), [
    'coronary-cad', 'familial-hypercholesterolemia', 't2dm-renal-care',
  ])
  const { diagnosis, laboratory, medication } = offlineOutpatientCase
  const referenceBase = '/api/his/v1/reference-catalogs'
  const diagnoses = await read(doctor, `${referenceBase}/diagnoses?query=${diagnosis.code}`, referenceDiagnosisCatalogSearchSchema)
  assert.ok(diagnoses.items.some(item => item.code === diagnosis.code))
  const laboratories = await read(doctor, `${referenceBase}/laboratory?query=${laboratory.referenceCode}`, referenceLaboratoryCatalogSearchSchema)
  assert.ok(laboratories.items.some(item => item.code === laboratory.referenceCode))
  const medications = await read(doctor, `${referenceBase}/medications?query=${medication.referenceCode}`, referenceMedicationCatalogSearchSchema)
  assert.ok(medications.items.some(item => item.code === medication.referenceCode))

  const { epoch } = await read(admin, '/api/sim/v1/scenario-runs/current', scenarioStateSchema)
  const { case: source } = await command(admin, '/api/sim/v1/synthetic-cases/pci/prepare', pciCaseSourceResponseSchema, { expectedEpoch: epoch })
  const registrar = await login('registrar')
  const registration = await read(registrar, '/api/his/v1/catalogs/registration', registrationCatalogSchema)
  const startResponse = await request(`/api/his/v1/synthetic-cases/${source.caseId}/actions/start-outpatient-visit`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', cookie: registrar.cookie, origin,
      'idempotency-key': randomUUID(),
      ...(registrar.roleId === undefined ? {} : { [PRACTITIONER_ROLE_HEADER]: registrar.roleId }),
    },
    body: JSON.stringify({
      activeBriefRevision: source.activeBriefRevision, expectedCaseRevision: source.revision,
      departmentId: 'department-general-medicine', locationId: 'location-outpatient',
      visitDate: registration.virtualDate, visitTypeId: 'visit-general',
    }),
  })
  const { encounterId, queueTaskId } = commandResponseSchema(startSyntheticCaseResultSchema).parse(await startResponse.json()).data
  const encounter = `Encounter/${encounterId}`
  const encounterPath = `/api/his/v1/encounters/${encounterId}`
  const triage = await command(await login('triage'), `${encounterPath}/actions/record-triage`, triageResponseSchema, {
    acuityCode: 'level-3', bloodPressure: { diastolicMmHg: 76, systolicMmHg: 118 },
    chiefComplaint: '活动后胸闷', oxygenSaturationPct: 98, pulseBpm: 76, respirationBpm: 18, temperatureC: 36.6,
  }, { [encounter]: '1', [`Task/${queueTaskId}`]: '1' })
  const queue = await read(doctor, '/api/his/v1/doctor/queue', doctorQueueSchema)
  const currentCase = queue.items.find(item => item.encounterId === encounterId)
  assert.ok(currentCase, '分诊后未进入医生队列')
  const caseId = currentCase.caseId
  const casePath = `/api/his/v1/doctor/cases/${caseId}`
  const started = await command(doctor, `${encounterPath}/actions/start-first-visit`, startVisitResponseSchema, {}, {
    [encounter]: triage.encounterVersion, [`Task/${triage.doctorTaskId}`]: currentCase.taskVersion,
  })
  let versions = { [encounter]: started.encounterVersion }
  const document = {
    chiefComplaint: '活动后胸闷', historyOfPresentIllness: '合成患者诉活动时胸闷，休息后缓解。',
    physicalExamination: '神志清，心律齐，双肺呼吸音清。', assessment: '记录冠心病诊断，核对基线肾功能。',
    disposition: '合成门诊处方及随访。', followUp: '持续胸痛或出现呼吸困难时立即就诊。',
  }
  const documentDraft = await command(doctor, `${encounterPath}/clinical-document/draft`, clinicalDocumentDraftResponseSchema,
    { document, expectedDraftVersion: 0 }, versions, 'PUT')
  const preview = await command(doctor, `${encounterPath}/clinical-document/actions/preview-sign`, clinicalDocumentSignPreviewResponseSchema,
    { expectedDraftVersion: documentDraft.draftVersion }, versions)
  await command(doctor, `${encounterPath}/clinical-document/actions/sign`, clinicalDocumentSignResponseSchema,
    { previewId: preview.previewId, commitToken: preview.commitToken }, versions)
  const diagnosisDraft = await command(doctor, `${encounterPath}/diagnosis/draft`, diagnosisDraftResponseSchema, {
    entries: [{ catalogItemId: diagnosis.catalogId, role: 'primary' }], expectedDraftVersion: 0,
  }, versions, 'PUT')
  const confirmed = await command(doctor, `${encounterPath}/diagnosis/actions/confirm`, confirmDiagnosisResponseSchema,
    { expectedDraftVersion: diagnosisDraft.draftVersion }, versions)
  versions = { [encounter]: confirmed.encounterVersion }

  const catalog = await read(doctor, `${casePath}/reference-catalogs/laboratory?query=${laboratory.referenceCode}`, caseLaboratoryCatalogSearchSchema)
  const orderedLaboratory = catalog.items.find(item => item.referenceConcept.code === laboratory.referenceCode)
  assert.ok(orderedLaboratory, '未找到种子发布的可开立检验')
  assert.equal(orderedLaboratory.referenceReleaseId, laboratories.releaseId)
  const labDraft = await command(doctor, `${encounterPath}/laboratory-request/draft`, laboratoryRequestDraftResponseSchema,
    { catalogItemId: orderedLaboratory.id, expectedDraftVersion: 0, indicationCode: 'clinical-evaluation' }, versions, 'PUT')
  const lab = await command(doctor, `${encounterPath}/laboratory-request/actions/issue`, issueLaboratoryRequestResponseSchema,
    { expectedDraftVersion: labDraft.draftVersion }, versions)
  const cashier = await login('cashier')
  const bill = await read(cashier, `/api/his/v1/billing/cases/${caseId}`, billingCaseSchema)
  const charge = bill.charges.find(item => item.requestId === lab.request.id)
  assert.ok(charge, '检验申请未产生收费项目')
  const chargeVersion = { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) }
  const payment = await command(cashier, '/api/his/v1/payments/actions/preview', paymentPreviewResponseSchema,
    { caseId, category: 'laboratory', chargeItemId: charge.chargeItemId, simulatorRule: 'success' }, chargeVersion)
  const paid = await command(cashier, `/api/his/v1/payments/${payment.previewId}/actions/confirm`, paymentResponseSchema,
    { commitToken: payment.commitToken }, chargeVersion)
  assert.equal(paid.outcome, 'success')

  const readCase = () => read(doctor, casePath, doctorCaseDetailSchema)
  const deadline = Date.now() + 30_000
  for (;;) {
    const detail = await readCase()
    const labRequest = detail.laboratoryRequests?.requests.find(item => item.id === lab.request.id)
    assert.ok(labRequest, '门诊病例缺少已开立的检验申请')
    if (labRequest.report !== undefined) {
      const { diagnosticReportId, diagnosticReportVersion } = labRequest.report
      await command(doctor, `${encounterPath}/reports/actions/view`, sameVisitReportViewResponseSchema,
        { reportId: diagnosticReportId, version: diagnosticReportVersion }, {})
      break
    }
    assert.ok(Date.now() < deadline, `未生成检验报告，最后状态 ${labRequest.status}`)
    await setTimeout(250)
  }

  versions = { [encounter]: (await readCase()).encounter.versionId }
  const clinical = await read(doctor, '/api/his/v1/catalogs/clinical', clinicalCatalogSchema)
  if (!clinical.prescriptionConclusionSupported) throw new Error('门诊处方目录不可用')
  const drug = clinical.medications.find(item => item.id === medication.catalogId)
  assert.ok(drug, '未找到合成门诊处方药品')
  const prescription = await command(doctor, `${encounterPath}/prescription/draft`, prescriptionDraftResponseSchema, {
    expectedDraftVersion: 0, items: [{
      catalogItemId: drug.id, courseDays: drug.defaultCourseDays, doseText: drug.defaultDoseText,
      frequencyCode: drug.defaultFrequencyCode, routeCode: drug.defaultRouteCode, quantity: drug.defaultQuantity,
    }],
  }, versions, 'PUT')
  await command(doctor, `${encounterPath}/prescription/actions/issue`, issuePrescriptionResponseSchema,
    { expectedDraftVersion: prescription.draftVersion }, versions)
  // 此旅程已签正式病历，医生明确放弃本次自动整理的修订，仅在完诊时复核报告。
  const { changeset } = await read(doctor, `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`,
    readClinicalChangesetResponseSchema)
  const note = changeset?.groups.find(group => group.groupKind === 'clinical-note' && group.status === 'draft' && group.reportSummary)
  if (changeset && note) {
    await command(doctor, '/api/his/v1/clinical-changesets/actions/edit', editClinicalChangesetResponseSchema, {
      subjectKind: 'outpatient', subjectId: caseId, expectedRev: changeset.rev,
      edits: [{ groupKind: note.groupKind, groupId: note.groupId, action: 'discard-group' }],
    })
  }
  const completion = await read(doctor, `${encounterPath}/completion`, encounterCompletionPreviewSchema)
  assert.ok(completion.canComplete, JSON.stringify(completion))
  versions = { [encounter]: (await readCase()).encounter.versionId }
  const finished = await command(doctor, `${encounterPath}/actions/complete`, encounterCompletionResponseSchema, {}, versions)
  assert.equal(finished.status, 'completed')
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const origin = `http://127.0.0.1:${process.env.CLINMESH_PORT ?? '51868'}`
  const serverPid = Number(process.argv[2])
  assert.ok(Number.isSafeInteger(serverPid) && serverPid > 0, '缺少裸环境服务端 PID')
  const assertServerRunning = () => {
    try {
      process.kill(serverPid, 0)
    } catch (cause) {
      throw new Error(`裸环境服务端在启动期间退出 (PID ${serverPid})`, { cause })
    }
  }
  const deadline = Date.now() + 90_000
  for (;;) {
    assertServerRunning()
    const health = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2_000) }).catch(() => undefined)
    assertServerRunning()
    if (health?.ok) break
    assert.ok(Date.now() < deadline, '等待裸环境服务启动超时')
    await setTimeout(250)
  }
  const { CLINMESH_DEMO_PASSWORD: password } = parseEnv(await readFile('.data/development.env', 'utf8'))
  assert.ok(password, '缺少开发自举口令')
  await runOfflineOutpatientSmoke(origin, password)
  console.log('裸环境门诊闭环通过')
}
