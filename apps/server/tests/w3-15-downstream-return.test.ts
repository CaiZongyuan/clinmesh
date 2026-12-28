import { randomUUID } from 'node:crypto'
import { listCareTeamAssignmentsResponseSchema } from '@clinmesh/contracts/care-team'
import { createStaffAccountResponseSchema } from '@clinmesh/contracts/staff-accounts'
import {
  editClinicalChangesetResponseSchema,
  personalItemsResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  readClinicalChangesetResponseSchema,
  recoverClinicalChangesetResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { apiErrorSchema, billingQueueSchema, encounterCompletionPreviewSchema, paymentPreviewResponseSchema, paymentResponseSchema, pharmacyQueueSchema, prescriptionReviewResponseSchema, dispenseResponseSchema, createPatientResponseSchema, directIntakeResponseSchema, registrationCatalogSchema } from '@clinmesh/contracts/his'
import { workspaceEventFrameSchema } from '@clinmesh/contracts/his'
import { afterEach, expect, it } from 'vitest'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/index.ts'
import { DEFAULT_ENABLED_MODULE_IDS } from '../src/kernel/index.ts'
import { commandHeaders, signIn, structuredClinicalDocument } from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const PASSWORD = 'ClinMesh-W3-15-Synthetic-Password-Aa1!'
const runtimes: Awaited<ReturnType<typeof createTestClinMeshRuntime>>[] = []
afterEach(async () => { for (const runtime of runtimes.splice(0)) await runtime.close() })

async function setup() {
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost', authSecret: 'w3-15-test-secret-at-least-thirty-two-characters',
    cursorSecret: 'w3-15-cursor-secret-at-least-thirty-two-characters', databasePath: ':memory:',
    demoPassword: PASSWORD, enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
    migrationMode: 'apply', trustedOrigins: ['http://localhost'], skipStartupExamVerification: true,
  })
  runtimes.push(runtime)
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local', PASSWORD)
  const pharmacist = await signIn(runtime, 'pharmacist@demo.clinmesh.local', PASSWORD)
  const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local', PASSWORD)
  const request = async (cookie: string, path: string, input: unknown, expectedVersions = {}, key = randomUUID()) => runtime.app.request(path, {
    method: 'POST', headers: commandHeaders(cookie, key), body: JSON.stringify(path.includes('/clinical-changesets') ? { input } : { input, expectedVersions }),
  })
  const patientResponse = await request(registrar, '/api/his/v1/patients', {
    birthDate: '1988-06-15', gender: 'male', identifier: `W315-${randomUUID()}`, name: '下游退回合成患者',
  })
  expect(patientResponse.status, await patientResponse.clone().text()).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientResponse.json()).data.patient
  const catalogResponse = await runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: registrar } })
  const catalog = registrationCatalogSchema.parse(await catalogResponse.json())
  const intakeResponse = await request(doctor, '/api/his/v1/outpatient/cases/actions/direct-intake', {
    departmentId: catalog.departments[0]!.id, locationId: catalog.locations[0]!.id, patientId: patient.id,
    visitDate: catalog.virtualDate, visitTypeId: catalog.visitTypes[0]!.id, intakeSource: 'direct-intake', initialStatus: 'first-visit',
  }, { [`Patient/${patient.id}`]: patient.versionId })
  expect(intakeResponse.status, await intakeResponse.clone().text()).toBe(200)
  const encounter = directIntakeResponseSchema.parse(await intakeResponse.json()).data
  const edit = async (expectedRev: number, edits: unknown[]) => {
    const response = await request(doctor, '/api/his/v1/clinical-changesets/actions/edit', {
      subjectKind: 'outpatient', subjectId: encounter.caseId, expectedRev, edits,
    })
    expect(response.status, await response.clone().text()).toBe(200)
    return editClinicalChangesetResponseSchema.parse(await response.json()).data.changeset
  }
  const sign = async (expectedRev: number, selectedGroupIds: string[]) => {
    const preview = await request(doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', {
      subjectKind: 'outpatient', subjectId: encounter.caseId, expectedRev, selectedGroupIds,
    })
    expect(preview.status, await preview.clone().text()).toBe(200)
    const result = previewClinicalChangesetSignResponseSchema.parse(await preview.json())
    const response = await request(doctor, '/api/his/v1/clinical-changesets/actions/sign', {
      subjectKind: 'outpatient', subjectId: encounter.caseId, expectedRev: result.rev, selectedGroupIds, previewDigest: result.payloadDigest,
    })
    expect(response.status, await response.clone().text()).toBe(200)
    return signClinicalChangesetResponseSchema.parse(await response.json()).data
  }
  const read = async () => {
    const response = await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encounter.caseId}`, { headers: { cookie: doctor } })
    expect(response.status, await response.clone().text()).toBe(200)
    return readClinicalChangesetResponseSchema.parse(await response.json()).changeset!
  }
  const fields = {
    chiefComplaint: structuredClinicalDocument.chiefComplaint, presentIllness: structuredClinicalDocument.historyOfPresentIllness,
    pastHistory: '既往体健', allergyHistory: '无药物过敏史', familyHistory: '无特殊',
    physicalExamination: structuredClinicalDocument.physicalExamination, assessment: structuredClinicalDocument.assessment,
    disposition: structuredClinicalDocument.disposition, followUp: structuredClinicalDocument.followUp,
  }
  const rx = [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: {
    catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10, courseDays: 5,
  } }]
  const draft = await edit(0, [
    { groupKind: 'clinical-note', operations: Object.entries(fields).map(([field, value]) => ({ kind: 'set', fieldPath: `clinicalNote.${field}`, value })) },
    { groupKind: 'diagnosis-set', operations: [{ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1', value: { catalogItemId: 'diagnosis-influenza', role: 'primary' } }] },
    { groupKind: 'prescription-sheet', operations: rx },
  ])
  const signed = await sign(draft.rev, draft.groups.map(group => group.groupId))
  const prescription = signed.groups.find(group => group.groupKind === 'prescription-sheet')!
  const receipt = prescription.receipt!
  const prescriptionId = String((((receipt.data as Record<string, unknown>).prescriptions as Array<Record<string, unknown>>)[0]!).id)
  expect(prescriptionId).not.toBe('undefined')
  return { runtime, request, doctor, pharmacist, encounter, read, edit, sign, prescription, prescriptionId, rx }
}

it('诊中处方退回随主诊交班转移，原医生仍可读但不能凭旧事项键进入', async () => {
  const { runtime, doctor, pharmacist, prescriptionId, prescription, encounter, request, read } = await setup()
  const result = await request(pharmacist, `/api/his/v1/prescriptions/${prescriptionId}/actions/return`, { expectedPrescriptionVersion: 1, reason: '核对疗程' })
  expect(result.status).toBe(200)
  const get = (cookie: string, path: string) => runtime.app.request(path, { headers: { cookie } })
  const path = '/api/his/v1/clinical-changesets/my-items'
  const before = personalItemsResponseSchema.parse(await (await get(doctor, path)).json())
  expect(before.items).toMatchObject([{ patientName: '下游退回合成患者', target: { groupId: prescription.groupId } }])
  const admin = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
  const email = 'handoff-doctor@example.test'
  const create = await runtime.app.request('/api/his/v1/identity/staff-accounts', { method: 'POST', headers: commandHeaders(admin),
    body: JSON.stringify({ input: { email, displayName: '合成交班医生', roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: 'organization-clinmesh' }] } }) })
  expect(create.status, await create.clone().text()).toBe(200)
  const created = createStaffAccountResponseSchema.parse(await create.json()).data
  const activation = await runtime.app.request('/api/auth/staff-activation/complete', { method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ activationCode: created.activationCode, password: PASSWORD }) })
  expect(activation.status).toBe(200)
  const next = await signIn(runtime, email, PASSWORD)
  expect(await (await get(next, path)).json()).toEqual({ items: [] })
  const team = await get(doctor, `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${encounter.caseId}`)
  const assignment = listCareTeamAssignmentsResponseSchema.parse(await team.json()).assignments.find(row => row.teamRole === 'outpatient-attending')!
  const transfer = await runtime.app.request('/api/his/v1/care-team/actions/transfer', { method: 'POST', headers: commandHeaders(doctor), body: JSON.stringify({ input: {
    subjectKind: 'outpatient', subjectId: encounter.caseId, expectedAssignmentId: assignment.assignmentId,
    targetPractitionerRoleId: created.roles[0]!.practitionerRoleId, reason: '合成交班',
  } }) })
  expect(transfer.status, await transfer.clone().text()).toBe(200)
  expect((await read()).groups.find(group => group.groupId === prescription.groupId)?.downstreamStatus).toBe('returned')
  expect(await (await get(doctor, path)).json()).toEqual({ items: [] })
  for (const cookie of [doctor, next]) expect((await get(cookie, `${path}?key=${before.items[0]!.key}`)).status).toBe(404)
  expect(await (await get(next, path)).json()).toMatchObject({ items: [{ target: { subjectId: encounter.caseId, groupId: prescription.groupId } }] })
})

async function pay(s: Awaited<ReturnType<typeof setup>>) {
  const completionResponse = await s.runtime.app.request(`/api/his/v1/encounters/${s.encounter.encounterId}/completion`, { headers: { cookie: s.doctor } })
  const completion = encounterCompletionPreviewSchema.parse(await completionResponse.json())
  const completed = await s.request(s.doctor, `/api/his/v1/encounters/${s.encounter.encounterId}/actions/complete`, {}, { [`Encounter/${s.encounter.encounterId}`]: completion.encounterVersion })
  expect(completed.status, await completed.clone().text()).toBe(200)
  const cashier = await signIn(s.runtime, 'cashier@demo.clinmesh.local', PASSWORD)
  const queue = await s.runtime.app.request('/api/his/v1/billing/queue?category=medication&status=pending&pageSize=20', { headers: { cookie: cashier } })
  const charge = billingQueueSchema.parse(await queue.json()).items[0]!
  const versions = { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) }
  const previewResponse = await s.request(cashier, '/api/his/v1/payments/actions/preview', { caseId: s.encounter.caseId, category: 'medication', simulatorRule: 'success' }, versions)
  expect(previewResponse.status, await previewResponse.clone().text()).toBe(200)
  const preview = paymentPreviewResponseSchema.parse(await previewResponse.json()).data
  const payment = await s.request(cashier, `/api/his/v1/payments/${preview.previewId}/actions/confirm`, { commitToken: preview.commitToken }, versions)
  expect(payment.status, await payment.clone().text()).toBe(200)
  paymentResponseSchema.parse(await payment.json())
  const pharmacy = await s.runtime.app.request('/api/his/v1/pharmacy/queue?status=pending&pageSize=20', { headers: { cookie: s.pharmacist } })
  return pharmacyQueueSchema.parse(await pharmacy.json()).items[0]!
}

it.each([
  ['理由为空', 'pharmacist', { expectedPrescriptionVersion: 1, reason: ' ' }, 400],
  ['岗位不符', 'doctor', { expectedPrescriptionVersion: 1, reason: '需核实' }, 403],
  ['版本已变化', 'pharmacist', { expectedPrescriptionVersion: 2, reason: '需核实' }, 409],
] as const)('退回拒绝：%s', async (_label, actor, input, status) => {
  const s = await setup()
  const response = await s.request(actor === 'doctor' ? s.doctor : s.pharmacist, `/api/his/v1/prescriptions/${s.prescriptionId}/actions/return`, input)
  expect(response.status, await response.clone().text()).toBe(status)
  expect((await s.read()).groups.find(group => group.groupId === s.prescription.groupId)?.downstreamStatus).toBeNull()
})

it.each(['previous-failed', 'after-freeze', 'startup', 'replacement-failed'] as const)('替代组未提交时原退回仍待处理：%s', async failure => {
  const s = await setup()
  expect((await s.request(s.pharmacist, `/api/his/v1/prescriptions/${s.prescriptionId}/actions/return`, { expectedPrescriptionVersion: 1, reason: '请重新核对' })).status).toBe(200)
  const current = await s.read(), note = current.groups.find(group => group.groupKind === 'clinical-note')!
  const draft = await s.edit(current.rev, [
    ...(failure === 'previous-failed' ? [{ groupKind: 'clinical-note', operations: Object.entries(note.payload).map(([key, value]) => ({ kind: 'set', fieldPath: `clinicalNote.${key}`, value })) }] : []),
    { groupKind: 'prescription-sheet', operations: s.rx, returnSource: { changesetId: current.changesetId, groupId: s.prescription.groupId, downstreamStatusSeq: 1 } },
  ])
  const replacement = draft.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')!
  const selectedGroupIds = draft.groups.filter(group => group.status === 'draft').map(group => group.groupId)
  const input = { subjectKind: 'outpatient', subjectId: s.encounter.caseId, expectedRev: draft.rev, selectedGroupIds }
  const previewResponse = await s.request(s.doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', input)
  expect(previewResponse.status, await previewResponse.clone().text()).toBe(200)
  const preview = previewClinicalChangesetSignResponseSchema.parse(await previewResponse.json())
  const proposal = s.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
  proposal.setTestHooks?.({
    onAfterFreeze: () => {
      if (failure === 'after-freeze') throw new Error('合成冻结后中断')
      if (failure === 'startup') proposal.recoverExecutingChangesetsOnStartup?.()
    },
    onBeforeClinicalNoteStep: () => { if (failure === 'previous-failed') throw new Error('合成前序组失败') },
    onBeforeGroupCommit: () => { if (failure === 'replacement-failed') throw new Error('合成替代组失败') },
  })
  const response = await s.request(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest })
  proposal.setTestHooks?.(undefined)
  expect(response.status).toBe(failure === 'after-freeze' ? 500 : failure === 'startup' ? 409 : 200)
  if (response.status === 200) expect(signClinicalChangesetResponseSchema.parse(await response.json()).data.outcome).toBe('partial-attention-required')
  else apiErrorSchema.parse(await response.json())
  const after = await s.read()
  expect(after.groups.find(group => group.groupId === s.prescription.groupId)).toMatchObject({ status: 'committed', returnResolution: null, returnResolvedByGroupId: null, returnResolvedAt: null })
  expect(after.groups.find(group => group.groupId === replacement.groupId)?.status).toBe(failure === 'replacement-failed' ? 'failed' : 'draft')
  expect(after).toMatchObject({ status: 'attention-required', attentionReason: failure === 'previous-failed' || failure === 'replacement-failed' ? 'group-failed' : 'downstream-returned' })
  const completion = encounterCompletionPreviewSchema.parse(await (await s.runtime.app.request(`/api/his/v1/encounters/${s.encounter.encounterId}/completion`, { headers: { cookie: s.doctor } })).json())
  expect(completion.items).toContainEqual(expect.objectContaining({ code: 'medication-conclusion-recorded', status: 'incomplete' }))
})

it.each(['review', 'return'] as const)('药师 %s 提交后只向医生发送一次所属完诊病例的失效通知', async action => {
  const s = await setup(), item = await pay(s)
  const headers = new Headers({ cookie: s.doctor, 'X-ClinMesh-Practitioner-Role': 'practitioner-role-outpatient-doctor' })
  const path = '/api/his/v1/workspace/events'
  const actor = await s.runtime.identity.resolveRequestActor(headers, 'GET', path)
  const response = await s.runtime.app.request(path, { headers })
  const reader = response.body!.getReader()
  const next = async () => workspaceEventFrameSchema.parse(JSON.parse(new TextDecoder().decode((await reader.read()).value)))
  try {
    expect(await next()).toMatchObject({ type: 'ready' })
    const versions = Object.fromEntries([[`Encounter/${item.encounterId}`, item.encounterVersion], ...item.medications.map(med => [`MedicationRequest/${med.medicationRequestId}`, med.medicationRequestVersion])])
    const input = action === 'review' ? { note: '审核通过' } : { reason: '重新核对疗程' }
    const result = await s.request(s.pharmacist, `/api/his/v1/prescriptions/${item.prescriptionId}/actions/${action}`,
      { ...input, expectedPrescriptionVersion: item.prescriptionVersion }, action === 'review' ? versions : {})
    expect(result.status, await result.clone().text()).toBe(200)
    const clock = s.runtime.commands.businessClock
    clock.advanceTo(actor, new Date(Date.parse(clock.now(actor)) + 1000).toISOString())
    expect(await next()).toMatchObject({ type: 'invalidate', event: { family: 'outpatient', subjectId: s.encounter.caseId } })
    expect(await next()).toMatchObject({ type: 'invalidate', event: { family: 'clock' } })
  } finally {
    await reader.cancel()
  }
})

it('已收款处方退回保留原款不隐式退款，重复原键返回原回执', async () => {
  const s = await setup(), item = await pay(s)
  const tables = ['collection_transaction', 'collection_tender', 'outpatient_payment_allocation', 'refund_transaction']
  const before = tables.map(table => s.runtime.database.driver.prepare(`SELECT * FROM ${table}`).all())
  const key = randomUUID(), path = `/api/his/v1/prescriptions/${s.prescriptionId}/actions/return`, input = { expectedPrescriptionVersion: item.prescriptionVersion, reason: '收费后核对发现疗程问题' }
  const response = await s.request(s.pharmacist, path, input, {}, key)
  expect(response.status, await response.clone().text()).toBe(200)
  expect(await (await s.request(s.pharmacist, path, input, {}, key)).json()).toEqual(await response.json())
  expect(tables.map(table => s.runtime.database.driver.prepare(`SELECT * FROM ${table}`).all())).toEqual(before)
  expect((await s.read()).status).toBe('closed')
  const reminders = await s.runtime.app.request('/api/his/v1/clinical-changesets/my-items', { headers: { cookie: s.doctor } })
  expect(await reminders.json()).toEqual({ items: [] })
  const pharmacy = await s.runtime.app.request('/api/his/v1/pharmacy/queue?status=pending&pageSize=20', { headers: { cookie: s.pharmacist } })
  expect(pharmacyQueueSchema.parse(await pharmacy.json()).items).toEqual([])
})

it('已发药处方不能退回', async () => {
  const s = await setup(), item = await pay(s)
  const versions = Object.fromEntries([[`Encounter/${item.encounterId}`, item.encounterVersion], ...item.medications.map(med => [`MedicationRequest/${med.medicationRequestId}`, med.medicationRequestVersion])])
  const review = await s.request(s.pharmacist, `/api/his/v1/prescriptions/${item.prescriptionId}/actions/review`, { expectedPrescriptionVersion: item.prescriptionVersion, note: '审方通过' }, versions)
  expect(review.status, await review.clone().text()).toBe(200)
  const reviewed = prescriptionReviewResponseSchema.parse(await review.json()).data
  const dispense = await s.request(s.pharmacist, `/api/his/v1/prescriptions/${item.prescriptionId}/actions/dispense`, { expectedPrescriptionVersion: reviewed.prescriptionVersion,
    lotSelections: item.medications.map(med => ({ lotId: med.lots[0]!.id, expectedVersion: med.lots[0]!.version, quantity: med.quantity })) }, versions)
  expect(dispense.status, await dispense.clone().text()).toBe(200)
  const result = dispenseResponseSchema.parse(await dispense.json()).data
  const response = await s.request(s.pharmacist, `/api/his/v1/prescriptions/${item.prescriptionId}/actions/return`, { expectedPrescriptionVersion: result.prescriptionVersion, reason: '已发药后尝试退回' })
  expect(response.status).toBe(409)
})

it('退回处方重新签批创建新有效处方和新幂等键，并在提交事务中关联原组', async () => {
  const s = await setup()
  const returned = await s.request(s.pharmacist, `/api/his/v1/prescriptions/${s.prescriptionId}/actions/return`, {
    expectedPrescriptionVersion: 1, reason: '请调整疗程',
  })
  expect(returned.status, await returned.clone().text()).toBe(200)
  const current = await s.read()
  const edited = await s.edit(current.rev, [{ groupKind: 'prescription-sheet', operations: s.rx, returnSource: { changesetId: current.changesetId, groupId: s.prescription.groupId, downstreamStatusSeq: 1 } }])
  const replacement = edited.groups.find(group => group.status === 'draft')!
  const signed = await s.sign(edited.rev, [replacement.groupId])
  expect(signed.outcome).toBe('committed')
  expect(signed.changeset.status).toBe('open')
  expect(signed.changeset.groups.find(group => group.groupId === s.prescription.groupId)).toMatchObject({
    status: 'committed', returnResolution: 'resubmitted', returnResolvedByGroupId: replacement.groupId,
  })
  expect(signed.groups[0]!.executionIdempotencyKey).not.toBe(s.prescription.executionIdempotencyKey)
  const data = signed.groups[0]!.receipt!.data as { prescriptions: Array<{ id: string }> }
  expect(data.prescriptions[0]!.id).not.toBe(s.prescriptionId)
})

it('药师可退回未执行处方，原签批不改写，医生仍可编辑并放弃退回', async () => {
  const s = await setup()
  const response = await s.request(s.pharmacist, `/api/his/v1/prescriptions/${s.prescriptionId}/actions/return`, {
    expectedPrescriptionVersion: 1, reason: '请核对用药疗程',
  })
  expect(response.status, await response.clone().text()).toBe(200)
  const returned = await s.read()
  expect(returned).toMatchObject({ status: 'attention-required', attentionReason: 'downstream-returned' })
  expect(returned.groups.find(group => group.groupId === s.prescription.groupId)).toMatchObject({
    status: 'committed', downstreamStatus: 'returned', downstreamSource: 'internal-pharmacist-review', downstreamReason: '请核对用药疗程', returnResolution: null,
  })
  const edited = await s.edit(returned.rev, [{ groupKind: 'prescription-sheet', operations: s.rx }])
  expect(edited.groups.filter(group => group.status === 'draft')).toHaveLength(1)
  const recovered = await s.request(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', {
    subjectKind: 'outpatient', subjectId: s.encounter.caseId, groupId: s.prescription.groupId, expectedGroupStatus: 'committed', action: 'discard',
  })
  expect(recovered.status, await recovered.clone().text()).toBe(200)
  const result = recoverClinicalChangesetResponseSchema.parse(await recovered.json()).data
  expect(result.changeset.status).toBe('open')
  expect(result.changeset.groups.find(group => group.groupId === s.prescription.groupId)).toMatchObject({ status: 'committed', returnResolution: 'abandoned' })
})
