import { randomUUID } from 'node:crypto'
import { editClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema, readClinicalChangesetResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { createPatientResponseSchema } from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import { inpatientFullCatalogSchema, inpatientFullClinicalResponseSchema, inpatientFullClinicalSchema, inpatientOrderReturnResponseSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientDischargeResponseSchema, inpatientSettlementPreviewSchema, inpatientSettlementResponseSchema } from '@clinmesh/contracts/inpatient-discharge'
import { inpatientTransferResponseSchema } from '@clinmesh/contracts/inpatient-transfer'
import { afterEach, expect, it } from 'vitest'
import { PHARMACY_PORT } from '../src/modules/pharmacy/index.ts'
import { DEFAULT_ENABLED_MODULE_IDS } from '../src/kernel/index.ts'
import { commandHeaders, signIn } from './fixtures/outpatient-workflow-http-helpers.ts'
import { addSecondaryInpatientWard } from './fixtures/inpatient-secondary-ward.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const PASSWORD = 'ClinMesh-W3-15-Synthetic-Password-Aa1!'
const runtimes: Awaited<ReturnType<typeof createTestClinMeshRuntime>>[] = []
afterEach(async () => { for (const runtime of runtimes.splice(0)) await runtime.close() })

async function setup() {
  const runtime = await createTestClinMeshRuntime({ authBaseUrl: 'http://localhost', authSecret: 'w3-15-test-secret-at-least-thirty-two-characters',
    cursorSecret: 'w3-15-cursor-secret-at-least-thirty-two-characters', databasePath: ':memory:', demoPassword: PASSWORD,
    enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'], migrationMode: 'apply', trustedOrigins: ['http://localhost'], skipStartupExamVerification: true })
  runtimes.push(runtime)
  const doctor = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', PASSWORD)
  const nurse = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', PASSWORD)
  const pharmacist = await signIn(runtime, 'pharmacist@demo.clinmesh.local', PASSWORD)
  const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local', PASSWORD)
  const post = async (cookie: string, path: string, input: unknown, key = randomUUID()) => runtime.app.request(path, {
    method: 'POST', headers: commandHeaders(cookie, key), body: JSON.stringify({ input }),
  })
  const patientResponse = await runtime.app.request('/api/his/v1/patients', { method: 'POST', headers: commandHeaders(registrar), body: JSON.stringify({ expectedVersions: {},
    input: { birthDate: '1968-07-15', gender: 'male', identifier: `W315-IP-${randomUUID()}`, name: '住院退回合成患者' } }) })
  expect(patientResponse.status).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientResponse.json()).data.patient
  const admittedResponse = await post(registrar, '/api/his/v1/inpatient/admissions', {
    expectedEpoch: 'epoch-1', patientId: patient.id, patientVersion: patient.versionId, admissionRoute: 'direct', wardId: 'ward-general', depositFen: 200_000,
  })
  expect(admittedResponse.status, await admittedResponse.clone().text()).toBe(200)
  let admission = inpatientCommandResponseSchema.parse(await admittedResponse.json()).data.admission
  const base = `/api/his/v1/inpatient/admissions/${admission.id}`
  const received = await post(nurse, `${base}/receive`, { encounterVersion: admission.versionId, bedId: 'bed-general-1' })
  expect(received.status, await received.clone().text()).toBe(200)
  admission = inpatientCommandResponseSchema.parse(await received.json()).data.admission
  const catalogResponse = await runtime.app.request('/api/his/v1/inpatient/clinical-catalog', { headers: { cookie: doctor } })
  const catalog = inpatientFullCatalogSchema.parse(await catalogResponse.json())
  const confirmed = await post(doctor, `${base}/diagnoses/confirm`, { encounterVersion: admission.versionId, expectedRevision: 0,
    entries: [{ catalogItemId: 'diagnosis-hypertension', role: 'primary', admissionCondition: '1' }] })
  expect(confirmed.status, await confirmed.clone().text()).toBe(200)
  const medication = catalog.medications.find(item => item.id === 'medication-amlodipine')!
  const payload = { kind: 'medication', duration: 'temporary', catalogItemId: medication.id, catalogVersion: medication.version,
    doseText: medication.doses[0]!.doseText, doseQuantity: medication.doses[0]!.quantity, frequencyCode: 'ONCE', routeCode: medication.defaultRouteCode }
  const edited = await post(doctor, '/api/his/v1/clinical-changesets/actions/edit', { subjectKind: 'inpatient', subjectId: admission.id, expectedRev: 0,
    edits: [{ groupKind: 'inpatient-order', orderAction: 'issue', operations: Object.entries(payload).map(([key, value]) => ({ kind: 'set', fieldPath: `inpatientOrder.${key}`, value })) }] })
  expect(edited.status, await edited.clone().text()).toBe(200)
  const draft = editClinicalChangesetResponseSchema.parse(await edited.json()).data.changeset
  const preview = await post(doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', { subjectKind: 'inpatient', subjectId: admission.id,
    expectedRev: draft.rev, selectedGroupIds: [draft.groups[0]!.groupId] })
  expect(preview.status, await preview.clone().text()).toBe(200)
  const checked = previewClinicalChangesetSignResponseSchema.parse(await preview.json())
  const signed = await post(doctor, '/api/his/v1/clinical-changesets/actions/sign', { subjectKind: 'inpatient', subjectId: admission.id,
    expectedRev: checked.rev, selectedGroupIds: checked.selectedGroupIds, previewDigest: checked.payloadDigest })
  expect(signed.status, await signed.clone().text()).toBe(200)
  const result = signClinicalChangesetResponseSchema.parse(await signed.json()).data
  expect(result.outcome, JSON.stringify(result.groups)).toBe('committed')
  const clinical = async () => inpatientFullClinicalSchema.parse(await (await runtime.app.request(`${base}/clinical`, { headers: { cookie: doctor } })).json())
  const read = async () => readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=inpatient&subjectId=${admission.id}`, { headers: { cookie: doctor } })).json()).changeset!
  const order = (await clinical()).orders[0]!
  return { runtime, doctor, nurse, pharmacist, medication, post, clinical, read, order, admission, base }
}

it('退回并放弃的终态医嘱不阻断转科交接、出区和结算', async () => {
  const s = await setup()
  const returned = await s.post(s.nurse, `${s.base}/orders/return`, { orderId: s.order.id, expectedOrderVersion: s.order.version, reason: '无需执行' })
  expect(returned.status).toBe(200)
  const original = (await s.read()).groups[0]!
  expect((await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', { subjectKind: 'inpatient', subjectId: s.admission.id, groupId: original.groupId, expectedGroupStatus: 'committed', action: 'discard' })).status).toBe(200)
  expect(s.runtime.moduleHost.ports.resolve(PHARMACY_PORT).listPendingInpatientOrders({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, s.admission.id)).toEqual([])
  await addSecondaryInpatientWard(s.runtime)
  const encounterVersion = (await s.clinical()).encounterVersion
  const requested = await s.post(s.doctor, `${s.base}/transfers/request`, { encounterVersion, targetWardId: 'ward-surgery', reason: '合成转科' })
  expect(requested.status, await requested.clone().text()).toBe(200)
  const transfer = inpatientTransferResponseSchema.parse(await requested.json()).data.transfers[0]!
  const handed = await s.post(s.nurse, `${s.base}/transfers/handover`, { encounterVersion, transferId: transfer.id, expectedTransferVersion: transfer.version })
  expect(handed.status, await handed.clone().text()).toBe(200)
  const handover = inpatientTransferResponseSchema.parse(await handed.json()).data.transfers[0]!
  const cancelled = await s.post(s.doctor, `${s.base}/transfers/cancel`, { encounterVersion, transferId: transfer.id, expectedTransferVersion: handover.version })
  expect(cancelled.status, await cancelled.clone().text()).toBe(200)
  const issued = await s.post(s.doctor, `${s.base}/discharge/issue`, { encounterVersion, reason: '合成治疗完成' })
  expect(issued.status, await issued.clone().text()).toBe(200)
  const admission = inpatientDischargeResponseSchema.parse(await issued.json()).data.admission
  const departed = await s.post(s.nurse, `${s.base}/discharge/depart`, { encounterVersion: admission.versionId, reason: '核对完成', departureMethod: 'home' })
  expect(departed.status, await departed.clone().text()).toBe(200)
  inpatientDischargeResponseSchema.parse(await departed.json())
  const cashier = await signIn(s.runtime, 'cashier@demo.clinmesh.local', PASSWORD)
  const preview = inpatientSettlementPreviewSchema.parse(await (await s.runtime.app.request(`${s.base}/discharge/preview`, { headers: { cookie: cashier } })).json())
  const settled = await s.post(cashier, `${s.base}/discharge/settle`, { encounterVersion: preview.encounterVersion, fingerprint: preview.fingerprint, expectedChargesFen: preview.chargesFen, expectedBalanceFen: preview.balanceFen })
  expect(settled.status, await settled.clone().text()).toBe(200)
  inpatientSettlementResponseSchema.parse(await settled.json())
  expect((await s.clinical()).orders[0]!.state).toBe('returned')
})

it('住院原组退回后以新组重签，重签关联可刷新读取且原医嘱保持终态', async () => {
  const s = await setup(), before = await s.read(), original = before.groups[0]!
  const returned = await s.post(s.nurse, `${s.base}/orders/return`, { orderId: s.order.id, expectedOrderVersion: s.order.version, reason: '请调整说明' })
  expect(returned.status).toBe(200)
  const current = await s.read(), replacementId = `return-${original.createdSeq}-1`
  const edited = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/edit', { subjectKind: 'inpatient', subjectId: s.admission.id, expectedRev: current.rev,
    edits: [{ groupId: replacementId, groupKind: 'inpatient-order', orderAction: 'issue', operations: Object.entries({ ...original.payload, reason: '已核对说明' }).map(([key, value]) => ({ kind: 'set', fieldPath: `inpatientOrder.${key}`, value })) }] })
  expect(edited.status, await edited.clone().text()).toBe(200)
  const draft = editClinicalChangesetResponseSchema.parse(await edited.json()).data.changeset
  const input = { subjectKind: 'inpatient', subjectId: s.admission.id, expectedRev: draft.rev, selectedGroupIds: [replacementId] }
  const previewResponse = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', input)
  const preview = previewClinicalChangesetSignResponseSchema.parse(await previewResponse.json())
  const signedResponse = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest })
  expect(signedResponse.status, await signedResponse.clone().text()).toBe(200)
  expect(signClinicalChangesetResponseSchema.parse(await signedResponse.json()).data.outcome).toBe('committed')
  expect((await s.read()).groups.find(group => group.groupId === original.groupId)).toMatchObject({ status: 'committed', returnResolution: 'resubmitted', returnResolvedByGroupId: replacementId })
  expect((await s.clinical()).orders.find(order => order.id === s.order.id)?.state).toBe('returned')
})

it('住院药师已发药后不能退回原医嘱，空理由与错误岗位同样拒绝', async () => {
  const s = await setup()
  const empty = await s.post(s.nurse, `${s.base}/orders/return`, { orderId: s.order.id, expectedOrderVersion: s.order.version, reason: ' ' })
  expect(empty.status).toBe(400)
  const wrong = await s.post(s.doctor, `${s.base}/orders/return`, { orderId: s.order.id, expectedOrderVersion: s.order.version, reason: '需核实' })
  expect(wrong.status).toBe(403)
  const verified = await s.post(s.nurse, `${s.base}/orders/verify`, { orderId: s.order.id, expectedOrderVersion: s.order.version })
  const data = inpatientFullClinicalResponseSchema.parse(await verified.json()).data, execution = data.executions[0]!, order = data.orders[0]!
  const lot = s.medication.lots[0]!
  const dispensed = await s.post(s.pharmacist, `${s.base}/executions/dispense`, { executionId: execution.id, expectedExecutionVersion: execution.version,
    lotSelections: [{ lotId: lot.id, expectedVersion: lot.version, quantity: order.doseQuantity }] })
  expect(dispensed.status, await dispensed.clone().text()).toBe(200)
  const response = await s.post(s.pharmacist, `${s.base}/executions/return`, { executionId: execution.id, expectedExecutionVersion: execution.version + 1, orderId: order.id, expectedOrderVersion: order.version, reason: '已发药后退回' })
  expect(response.status).toBe(409)
  expect((await s.read()).groups[0]!.downstreamStatus).toBeNull()
})

it('护士退回未校对医嘱为终态并留回执，已校对后禁止护士退回', async () => {
  const s = await setup()
  const response = await s.post(s.nurse, `${s.base}/orders/return`, { orderId: s.order.id, expectedOrderVersion: s.order.version, reason: '请核对剂量' })
  expect(response.status, await response.clone().text()).toBe(200)
  expect(inpatientOrderReturnResponseSchema.parse(await response.json()).data).toMatchObject({ state: 'returned', orderVersion: s.order.version + 1 })
  expect((await s.clinical()).orders[0]).toMatchObject({ state: 'returned', version: s.order.version + 1 })
  expect((await s.read()).groups[0]).toMatchObject({ status: 'committed', downstreamSource: 'internal-ward-nurse-verification', downstreamReason: '请核对剂量' })
  const refused = await s.post(s.nurse, `${s.base}/orders/verify`, { orderId: s.order.id, expectedOrderVersion: s.order.version + 1 })
  expect(refused.status).toBe(409)
})

it('药师发药前退回会取消全部未执行任务，校对后的护士退回被拒绝', async () => {
  const s = await setup()
  const verified = await s.post(s.nurse, `${s.base}/orders/verify`, { orderId: s.order.id, expectedOrderVersion: s.order.version })
  expect(verified.status, await verified.clone().text()).toBe(200)
  const clinical = inpatientFullClinicalResponseSchema.parse(await verified.json()).data
  const order = clinical.orders[0]!, execution = clinical.executions[0]!
  expect(execution).toBeDefined()
  const nurseReturn = await s.post(s.nurse, `${s.base}/orders/return`, { orderId: order.id, expectedOrderVersion: order.version, reason: '已校对' })
  expect(nurseReturn.status).toBe(409)
  const response = await s.post(s.pharmacist, `${s.base}/executions/return`, {
    executionId: execution.id, orderId: order.id, expectedOrderVersion: order.version, expectedExecutionVersion: execution.version, reason: '医嘱用量待核实',
  })
  expect(response.status, await response.clone().text()).toBe(200)
  const after = await s.clinical()
  expect(after.orders[0]!.state).toBe('returned')
  expect(after.executions.every(item => item.status === 'cancelled')).toBe(true)
  expect(after.dispenses).toEqual([])
  expect((await s.read()).groups[0]).toMatchObject({ downstreamSource: 'internal-pharmacist-dispensing', downstreamReason: '医嘱用量待核实' })
})
