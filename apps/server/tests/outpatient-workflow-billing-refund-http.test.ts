import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentCapabilityGrantSchema, agentClientSchema } from '@clinmesh/contracts/agent'
import { refundCaseSchema, refundPreviewResponseSchema, refundResponseSchema } from '@clinmesh/contracts/refunds'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  apiErrorSchema,
  billingQueueSchema,
  billingCaseSchema,
  dispenseResponseSchema,
  doctorCaseDetailSchema,
  issueLaboratoryRequestResponseSchema,
  laboratoryRequestActionResponseSchema,
  laboratoryRequestDraftResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  pharmacyQueueSchema,
  prescriptionReviewResponseSchema,
  scenarioStateSchema,
  withdrawPrescriptionResponseSchema,
} from '@clinmesh/contracts/his'
import {
  afterEach,
  describe,
  expect,
  it,
} from 'vitest'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import {
  signIn,
  commandHeaders,
  expectCommandAudit,
  QueuePersonaProvider,
  StubSyntheaProvider,
  startSyntheticPatientConsultation,
  issueIndependentLaboratoryRequest,
  payIndependentLaboratoryRequest,
  createCompletionReadyConsultation,
  createLabOrderedCase,
  createPaidLabCase,
  createSignedCase,
  createPaidMedicationCase,
  createOutpatientWorkflowHarness,
} from './fixtures/outpatient-workflow-http-helpers.ts'

describe('outpatient workflow HTTP contract: billing and refunds', () => {
  const { cleanup, paymentTestRuntime, runtimes, temporaryDirectories } = createOutpatientWorkflowHarness()

  afterEach(cleanup)

  it('rejects a payment preview whose explicit charge target differs from its expected version', async () => {
    const { runtime, password } = await paymentTestRuntime()
    const testCase = await createLabOrderedCase(runtime, password)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const response = await runtime.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST', headers: commandHeaders(cookie),
      body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '1' },
        input: { caseId: testCase.caseId, category: 'laboratory', chargeItemId: 'another-original-charge', simulatorRule: 'success' },
      }),
    })
    expect(response.status).toBe(409)
    const bill = billingCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}`, { headers: { cookie } })).json())
    expect(bill.payments).toEqual([])
  })

  it('bills an independent laboratory request without changing the active doctor visit and releases only after full payment', async () => {
    const { runtime, password } = await paymentTestRuntime()
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.caseId)
    const expectedVersions = { [`Encounter/${started.encounterId}`]: gate.encounterVersion }
    const draftResponse = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`, {
      method: 'PUT', headers: commandHeaders(doctorCookie), body: JSON.stringify({ expectedVersions,
        input: { catalogItemId: 'lab-cbc', expectedDraftVersion: 0, indicationCode: 'fever' } }),
    })
    const draft = laboratoryRequestDraftResponseSchema.parse(await draftResponse.json()).data
    const issuePayload = { expectedVersions, input: { expectedDraftVersion: draft.draftVersion } }
    const issueKey = randomUUID()
    const issue = () => runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/laboratory-request/actions/issue`, {
      method: 'POST', headers: commandHeaders(doctorCookie, issueKey), body: JSON.stringify(issuePayload),
    })
    const issued = issueLaboratoryRequestResponseSchema.parse(await (await issue()).json()).data.request
    const replay = issueLaboratoryRequestResponseSchema.parse(await (await issue()).json()).data.request
    expect(replay.id).toBe(issued.id)
    expect(issued.billing).toMatchObject({ status: 'pending', remainingFen: 2500 })
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const readBill = async () => billingCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${started.caseId}`, { headers: { cookie } })).json())
    const charge = (await readBill()).charges.find(item => item.requestId === issued.id)
    expect(charge).toMatchObject({ amountFen: 2500, sourceReference: `ServiceRequest/${issued.serviceRequestId}` })
    if (charge === undefined) throw new Error('Missing independent laboratory charge')
    const fhirCharge = await runtime.app.request(`/fhir/R5/ChargeItem/${charge.chargeItemId}`, { headers: { cookie: doctorCookie } })
    expect(fhirResourceSchema.parse(await fhirCharge.json())).toMatchObject({
      service: [{ reference: { reference: `ServiceRequest/${issued.serviceRequestId}` } }],
      unitPriceComponent: { type: 'base', amount: { currency: 'CNY', value: 25 } },
    })
    const collect = async (amountFen: number, version: number) => {
      const expectedVersions = { [`ChargeItem/${charge.chargeItemId}`]: String(version) }
      const preview = paymentPreviewResponseSchema.parse(await (await runtime.app.request('/api/his/v1/payments/actions/preview', {
        method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions,
          input: { caseId: started.caseId, category: 'laboratory', chargeItemId: charge.chargeItemId,
            simulatorRule: 'success', tenders: [{ method: 'cash', amountFen }] } }),
      })).json()).data
      const confirmed = await runtime.app.request(`/api/his/v1/payments/${preview.previewId}/actions/confirm`, {
        method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions, input: { commitToken: preview.commitToken } }),
      })
      expect(confirmed.status).toBe(200)
    }
    const readRequest = async () => doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, { headers: { cookie: doctorCookie } })).json())
    await collect(1000, 1)
    expect((await readRequest()).laboratoryRequests?.requests.find(item => item.id === issued.id)).toMatchObject({ status: 'issued', billing: { status: 'partial', remainingFen: 1500 } })
    await collect(1500, 2)
    for (let event = await runtime.dispatcher.dispatchOnce(); event !== undefined; event = await runtime.dispatcher.dispatchOnce()) { /* drain controlled events */ }
    const detail = await readRequest()
    expect(detail.laboratoryRequests?.requests.find(item => item.id === issued.id)).toMatchObject({ status: 'reported', billing: { status: 'paid' } })
    expect((await readBill()).charges.filter(item => item.requestId === issued.id)).toHaveLength(1)
  })

  it('requires renewed review when a local laboratory draft price changes', async () => {
    const { runtime, password } = await paymentTestRuntime()
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.caseId)
    const expectedVersions = { [`Encounter/${started.encounterId}`]: gate.encounterVersion }
    const save = (expectedDraftVersion: number) => runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`, {
      method: 'PUT', headers: commandHeaders(doctorCookie), body: JSON.stringify({ expectedVersions,
        input: { catalogItemId: 'lab-cbc', expectedDraftVersion, indicationCode: 'fever' } }),
    })
    const draft = laboratoryRequestDraftResponseSchema.parse(await (await save(0)).json()).data
    runtime.database.driver.prepare("UPDATE outpatient_catalog SET price_fen=2600,version=version+1 WHERE item_id='lab-cbc' AND workspace_id='workspace-demo' AND epoch='epoch-1'").run()
    const issue = (expectedDraftVersion: number) => runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/laboratory-request/actions/issue`, {
      method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({ expectedVersions, input: { expectedDraftVersion } }),
    })
    const stale = await issue(draft.draftVersion)
    expect(stale.status).toBe(409)
    expect(apiErrorSchema.parse(await stale.json()).error.code).toBe('CATALOG_CONFLICT')
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, { headers: { cookie: doctorCookie } })).json())
    expect(detail.laboratoryRequests?.requests).toEqual([])
    expect(detail.laboratoryRequests?.draft).toBeDefined()
    const refreshed = laboratoryRequestDraftResponseSchema.parse(await (await save(draft.draftVersion)).json()).data
    const issued = issueLaboratoryRequestResponseSchema.parse(await (await issue(refreshed.draftVersion)).json()).data
    expect(issued.request.billing?.price).toMatchObject({ priceFen: 2600, version: 2 })
  })

  it.each(['ambiguous', 'ambiguous-decline', 'ambiguous-pending'] as const)('recovers only the original independent %s payment and blocks cancellation while funds are unknown', async simulatorRule => {
    const setup = await paymentTestRuntime()
    let runtime = setup.runtime
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, setup.password)
    const issued = await issueIndependentLaboratoryRequest(runtime, doctorCookie, started)
    const request = issued.request
    const payment = await payIndependentLaboratoryRequest(runtime, setup.password, started.caseId, request, undefined, simulatorRule)
    expect(payment).toMatchObject({ outcome: 'ambiguous', remainingFen: 2500 })
    const cancelled = await runtime.app.request(`/api/his/v1/laboratory-requests/${request.id}/actions/cancel`, {
      method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
        expectedVersions: { [`ServiceRequest/${request.serviceRequestId}`]: request.serviceRequestVersion, [`Task/${request.taskId}`]: request.taskVersion },
        input: { expectedRequestVersion: request.version, reasonCode: 'no-longer-needed' },
      }),
    })
    expect(cancelled.status).toBe(409)
    if (simulatorRule === 'ambiguous') {
      runtime.close()
      runtimes.splice(runtimes.indexOf(runtime), 1)
      runtime = await createClinMeshRuntime(setup.options)
      runtimes.push(runtime)
    }
    const cashier = await signIn(runtime, 'cashier@demo.clinmesh.local', setup.password)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local', setup.password)
    const key = randomUUID()
    const recover = (actor = cashier) => runtime.app.request(`/api/his/v1/payments/${payment.paymentId}/actions/recover`, {
      method: 'POST', headers: commandHeaders(actor, key), body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${request.billing!.chargeItemId}`]: '2' }, input: { expectedPaymentVersion: 1 },
      }),
    })
    expect((await recover(doctor)).status).toBe(403)
    const recovered = paymentResponseSchema.parse(await (await recover()).json())
    expect(paymentResponseSchema.parse(await (await recover()).json())).toEqual(recovered)
    expect(recovered.data).toMatchObject({ paymentId: payment.paymentId,
      outcome: simulatorRule === 'ambiguous' ? 'success' : simulatorRule === 'ambiguous-decline' ? 'declined' : 'ambiguous',
      remainingFen: simulatorRule === 'ambiguous' ? 0 : 2500 })
    for (let event = await runtime.dispatcher.dispatchOnce(); event !== undefined; event = await runtime.dispatcher.dispatchOnce()) { /* controlled outbox */ }
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, { headers: { cookie: doctor } })).json())
    expect(detail.laboratoryRequests?.requests.find(item => item.id === request.id)).toMatchObject({
      status: simulatorRule === 'ambiguous' ? 'reported' : 'issued',
      billing: { paidFen: simulatorRule === 'ambiguous' ? 2500 : 0 },
    })
    const bill = billingCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${started.caseId}`, { headers: { cookie: cashier } })).json())
    expect(bill.payments).toHaveLength(1)
    expect(bill.charges.filter(item => item.requestId === request.id)).toHaveLength(1)
  })

  it('requires cancelling an unreleased independent request instead of reducing its payment gate', async () => {
    const { runtime, password } = await paymentTestRuntime()
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
    const issued = await issueIndependentLaboratoryRequest(runtime, doctorCookie, started)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const chargeItemId = issued.request.billing!.chargeItemId
    const adjusted = await runtime.app.request(`/api/his/v1/billing/cases/${started.caseId}/adjustments`, {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${chargeItemId}`]: '1' },
        input: { chargeItemId, amountFen: 2500, reason: '合成价格更正，须取消重开。' },
      }),
    })
    expect(adjusted.status).toBe(409)
    expect(apiErrorSchema.parse(await adjusted.json()).error.code).toBe('WORKFLOW_CONFLICT')
    const bill = billingCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${started.caseId}`, { headers: { cookie } })).json())
    expect(bill.charges.find(item => item.chargeItemId === chargeItemId)).toMatchObject({ amountFen: 2500, remainingFen: 2500 })
  })

  it.each(['success', 'ambiguous'] as const)('keeps a paid cancellation refundable after completion and dispensing until its %s refund settles', async simulatorRule => {
    const { runtime, password } = await paymentTestRuntime()
    const candidate = await createCompletionReadyConsultation(runtime, password, { medication: 'prescription' })
    const started = { ...candidate.started, encounterVersion: candidate.encounterVersion }
    const issued = await issueIndependentLaboratoryRequest(runtime, candidate.doctorCookie, started)
    const payment = await payIndependentLaboratoryRequest(runtime, password, started.caseId, issued.request, 1000)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const write = (path: string, input: unknown, expectedVersions: Record<string, string>, actor = cookie, key = randomUUID()) => runtime.app.request(path, {
      method: 'POST', headers: commandHeaders(actor, key), body: JSON.stringify({ input, expectedVersions }),
    })
    const request = issued.request
    const cancelKey = randomUUID()
    const cancel = () => write(`/api/his/v1/laboratory-requests/${request.id}/actions/cancel`, {
      expectedRequestVersion: request.version, reasonCode: 'no-longer-needed',
    }, { [`ServiceRequest/${request.serviceRequestId}`]: request.serviceRequestVersion, [`Task/${request.taskId}`]: request.taskVersion }, candidate.doctorCookie, cancelKey)
    const cancelled = laboratoryRequestActionResponseSchema.parse(await (await cancel()).json())
    expect(cancelled.data.request).toMatchObject({ status: 'cancelled', billing: { paidFen: 1000, remainingFen: 0, status: 'cancelled' } })
    expect(laboratoryRequestActionResponseSchema.parse(await (await cancel()).json())).toEqual(cancelled)
    const readBill = async () => billingCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${started.caseId}`, { headers: { cookie } })).json())
    const charge = (await readBill()).charges.find(item => item.requestId === request.id)!
    expect(charge).toMatchObject({ amountFen: 0, paidFen: 1000, remainingFen: 0, status: 'cancelled' })
    const refundQueue = billingQueueSchema.parse(await (await runtime.app.request('/api/his/v1/billing/queue?category=laboratory&status=paid&pageSize=20', { headers: { cookie } })).json())
    expect(refundQueue.items.find(item => item.chargeItemId === charge.chargeItemId)).toMatchObject({ status: 'cancelled', amountFen: 0 })
    const chargeVersions = { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) }
    expect((await write('/api/his/v1/payments/actions/preview', { caseId: started.caseId, category: 'laboratory', chargeItemId: charge.chargeItemId, simulatorRule: 'success' }, chargeVersions)).status).toBe(409)
    const completed = await write(`/api/his/v1/encounters/${started.encounterId}/actions/complete`, {}, { [`Encounter/${started.encounterId}`]: started.encounterVersion }, candidate.doctorCookie)
    expect(completed.status, await completed.clone().text()).toBe(200)
    const medicationCharge = (await readBill()).charges.find(item => item.category === 'medication')!
    const medicationVersions = { [`ChargeItem/${medicationCharge.chargeItemId}`]: String(medicationCharge.chargeVersion) }
    const medicationPreview = paymentPreviewResponseSchema.parse(await (await write('/api/his/v1/payments/actions/preview', {
      caseId: started.caseId, category: 'medication', chargeItemId: medicationCharge.chargeItemId, simulatorRule: 'success',
    }, medicationVersions)).json()).data
    expect((await write(`/api/his/v1/payments/${medicationPreview.previewId}/actions/confirm`, { commitToken: medicationPreview.commitToken }, medicationVersions)).status).toBe(200)
    const pharmacist = await signIn(runtime, 'pharmacist@demo.clinmesh.local', password)
    const prescription = pharmacyQueueSchema.parse(await (await runtime.app.request('/api/his/v1/pharmacy/queue?pageSize=20', { headers: { cookie: pharmacist } })).json()).items[0]!
    const reviewed = await write(`/api/his/v1/prescriptions/${prescription.prescriptionId}/actions/review`, { expectedPrescriptionVersion: prescription.prescriptionVersion, note: '合成处方审核通过。' },
      { [`Encounter/${prescription.encounterId}`]: prescription.encounterVersion,
        ...Object.fromEntries(prescription.medications.map(item => [`MedicationRequest/${item.medicationRequestId}`, item.medicationRequestVersion])) }, pharmacist)
    expect(reviewed.status).toBe(200)
    const review = prescriptionReviewResponseSchema.parse(await reviewed.json()).data
    const dispensed = await write(`/api/his/v1/prescriptions/${prescription.prescriptionId}/actions/dispense`, {
      expectedPrescriptionVersion: review.prescriptionVersion,
      lotSelections: prescription.medications.map(item => ({ lotId: item.lots[0]!.id, expectedVersion: item.lots[0]!.version, quantity: item.quantity })),
    }, { [`Encounter/${prescription.encounterId}`]: prescription.encounterVersion,
      ...Object.fromEntries(prescription.medications.map(item => [`MedicationRequest/${item.medicationRequestId}`, item.medicationRequestVersion])) }, pharmacist)
    expect(dispensed.status, await dispensed.clone().text()).toBe(200)
    expect(dispenseResponseSchema.parse(await dispensed.json()).data.scenarioStatus).toBe('active')
    const readRun = async () => scenarioStateSchema.parse(await (await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie } })).json())
    expect((await readRun()).status).toBe('active')
    const preview = refundPreviewResponseSchema.parse(await (await write('/api/his/v1/refunds/actions/preview', {
      paymentId: payment.paymentId, amountFen: 1000, expectedSourceVersion: 1, simulatorRule,
    }, chargeVersions)).json()).data
    const confirmed = refundResponseSchema.parse(await (await write(`/api/his/v1/refunds/${preview.previewId}/actions/confirm`, { commitToken: preview.commitToken }, chargeVersions)).json())
    expect((await readRun()).status).toBe(simulatorRule === 'success' ? 'completed' : 'active')
    if (simulatorRule === 'ambiguous') {
      const key = randomUUID()
      const recover = () => write(`/api/his/v1/refunds/${confirmed.data.refundId}/actions/recover`, { expectedRefundVersion: 1 }, chargeVersions, cookie, key)
      const recovered = refundResponseSchema.parse(await (await recover()).json())
      expect(recovered.data.outcome).toBe('success')
      expect(refundResponseSchema.parse(await (await recover()).json())).toEqual(recovered)
      expect(recovered.effects.filter(effect => effect.reference.startsWith('ScenarioRun/'))).toHaveLength(1)
    }
    expect((await readRun()).status).toBe('completed')
    const ledger = refundCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${started.caseId}/refunds`, { headers: { cookie } })).json())
    expect(ledger).toMatchObject({ adjustedFen: 2500, refundedFen: 1000, reservedFen: 0 })
  })

  it('refunds only a recorded fee correction against the original payment without undoing clinical release', async () => {
    const { runtime, password } = await paymentTestRuntime()
    const testCase = await createPaidLabCase(runtime, password)
    const chargeItemId = testCase.order.chargeItemId
    const write = (path: string, input: unknown, version = '2', key = randomUUID()) => runtime.app.request(path, {
      method: 'POST', headers: commandHeaders(testCase.cashierCookie, key),
      body: JSON.stringify({ expectedVersions: { [`ChargeItem/${chargeItemId}`]: version }, input }),
    })
    const adjusted = await write(`/api/his/v1/billing/cases/${testCase.caseId}/adjustments`, {
      chargeItemId, amountFen: 2000, reason: '合成费用录入错误，核准冲减20元。',
    })
    expect(adjusted.status).toBe(200)
    const adjustment = await adjusted.json()
    expect(adjustment.data).toMatchObject({ chargeItemId, adjustedFen: 2000 })
    const preview = await write('/api/his/v1/refunds/actions/preview', {
      paymentId: testCase.payment.paymentId, amountFen: 1000, expectedSourceVersion: 1, simulatorRule: 'success',
    }, '3')
    expect(preview.status).toBe(200)
    const frozen = (await preview.json()).data
    const key = randomUUID()
    const confirm = () => write(`/api/his/v1/refunds/${frozen.previewId}/actions/confirm`, { commitToken: frozen.commitToken }, '3', key)
    const response = await confirm()
    expect(response.status).toBe(200)
    const refund = await response.json()
    expect(refund.data).toMatchObject({ amountFen: 1000, outcome: 'success', sourceId: testCase.payment.paymentId })
    expect(await (await confirm()).json()).toEqual(refund)
    const bill = billingCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}`, {
      headers: { cookie: testCase.cashierCookie },
    })).json())
    expect(bill.charges.find(charge => charge.chargeItemId === chargeItemId)).toMatchObject({ amountFen: 4800, paidFen: 5800, remainingFen: 0, status: 'paid' })
    const caseResponse = await runtime.app.request(`/api/his/v1/doctor/cases/${testCase.caseId}`, { headers: { cookie: testCase.doctorCookie } })
    expect(doctorCaseDetailSchema.parse(await caseResponse.json()).status).toBe('awaiting-lis')
    await expectCommandAudit(runtime, testCase.cashierCookie, refund.auditId, 'refund.confirm')
  })

  it.each(['ambiguous', 'ambiguous-decline', 'ambiguous-pending', 'decline'] as const)('reserves %s refunds across original payments and restores only the recorded attempt after restart', async rule => {
    const setup = await paymentTestRuntime()
    let runtime = setup.runtime
    const testCase = await createLabOrderedCase(runtime, setup.password)
    let cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', setup.password)
    const chargeItemId = testCase.order.chargeItemId
    const write = (path: string, input: unknown, version: string, key = randomUUID(), actor = cookie) => runtime.app.request(path, {
      method: 'POST', headers: commandHeaders(actor, key), body: JSON.stringify({ expectedVersions: { [`ChargeItem/${chargeItemId}`]: version }, input }),
    })
    const read = async () => refundCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}/refunds`, { headers: { cookie } })).json())
    const pay = async (amountFen: number, version: string) => {
      const preview = paymentPreviewResponseSchema.parse(await (await write('/api/his/v1/payments/actions/preview', {
        caseId: testCase.caseId, category: 'laboratory', simulatorRule: 'success', tenders: [{ method: 'cash', amountFen }],
      }, version)).json()).data
      return paymentResponseSchema.parse(await (await write(`/api/his/v1/payments/${preview.previewId}/actions/confirm`, { commitToken: preview.commitToken }, version)).json()).data
    }
    const first = await pay(3000, '1'), second = await pay(3800, '2')
    expect((await write(`/api/his/v1/billing/cases/${testCase.caseId}/adjustments`, { chargeItemId, amountFen: 2000, reason: '合成收费错误，经核准冲减。' }, '3')).status).toBe(200)
    const preview = async (paymentId: string, simulatorRule = rule, amountFen = 1500) => write('/api/his/v1/refunds/actions/preview', { paymentId, amountFen, expectedSourceVersion: 1, simulatorRule }, '4')
    const frozen = refundPreviewResponseSchema.parse(await (await preview(first.paymentId)).json()).data
    const competitor = refundPreviewResponseSchema.parse(await (await preview(second.paymentId)).json()).data
    const key = randomUUID()
    const confirm = () => write(`/api/his/v1/refunds/${frozen.previewId}/actions/confirm`, { commitToken: frozen.commitToken }, '4', key)
    const initialResponse = await confirm()
    expect(initialResponse.status).toBe(200)
    const initial = refundResponseSchema.parse(await initialResponse.json())
    expect(refundResponseSchema.parse(await (await confirm()).json())).toEqual(initial)
    expect((await write(`/api/his/v1/refunds/${competitor.previewId}/actions/confirm`, { commitToken: competitor.commitToken }, '4')).status).toBe(rule === 'decline' ? 200 : 409)
    const beforeRestart = await read()
    expect(beforeRestart.refundedFen).toBe(0)
    expect(beforeRestart.reservedFen).toBe(rule === 'decline' ? 0 : 1500)
    expect((await preview(second.paymentId, rule, 2500)).status).toBe(409)
    expect((await write(`/api/his/v1/refunds/${frozen.previewId}/actions/confirm`, { commitToken: frozen.commitToken }, '4', randomUUID(), testCase.doctorCookie)).status).toBe(403)
    if (rule === 'ambiguous') {
      runtime.close()
      runtimes.splice(runtimes.indexOf(runtime), 1)
      runtime = await createClinMeshRuntime(setup.options)
      runtimes.push(runtime)
      cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', setup.password)
    }
    expect(await read()).toEqual(beforeRestart)
    const recoveryKey = randomUUID()
    const recover = () => write(`/api/his/v1/refunds/${initial.data.refundId}/actions/recover`, { expectedRefundVersion: 1 }, '4', recoveryKey)
    const recovered = refundResponseSchema.parse(await (await recover()).json())
    expect(refundResponseSchema.parse(await (await recover()).json())).toEqual(recovered)
    expect(recovered.data).toMatchObject({ refundId: initial.data.refundId, outcome: rule === 'ambiguous' ? 'success' : rule === 'ambiguous-pending' ? 'ambiguous' : 'declined' })
    expect((await read()).refunds.filter(item => item.sourceId === first.paymentId)).toHaveLength(1)
    expect((await read()).reservedFen).toBe(rule === 'ambiguous-pending' ? 1500 : 0)
  })

  it('reconciles partial refunds against each frozen tender without repeating a channel allocation', async () => {
    const { runtime, password } = await paymentTestRuntime()
    const testCase = await createLabOrderedCase(runtime, password)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const chargeItemId = testCase.order.chargeItemId
    const write = (path: string, input: unknown, version: string) => runtime.app.request(path, { method: 'POST', headers: commandHeaders(cookie),
      body: JSON.stringify({ expectedVersions: { [`ChargeItem/${chargeItemId}`]: version }, input }) })
    const preview = paymentPreviewResponseSchema.parse(await (await write('/api/his/v1/payments/actions/preview', {
      caseId: testCase.caseId, category: 'laboratory', simulatorRule: 'success',
      tenders: [{ method: 'cash', amountFen: 1000 }, { method: 'bank-card', amountFen: 2000 }, { method: 'mobile', amountFen: 3800 }],
    }, '1')).json()).data
    const payment = paymentResponseSchema.parse(await (await write(`/api/his/v1/payments/${preview.previewId}/actions/confirm`, { commitToken: preview.commitToken }, '1')).json()).data
    expect((await write(`/api/his/v1/billing/cases/${testCase.caseId}/adjustments`, { chargeItemId, amountFen: 3000, reason: '合成组合支付费用错误，核准冲减。' }, '2')).status).toBe(200)
    const refund = async (amountFen: number, expectedSourceVersion: number) => {
      const frozen = refundPreviewResponseSchema.parse(await (await write('/api/his/v1/refunds/actions/preview', {
        paymentId: payment.paymentId, amountFen, expectedSourceVersion, simulatorRule: 'success',
      }, '3')).json()).data
      const result = await write(`/api/his/v1/refunds/${frozen.previewId}/actions/confirm`, { commitToken: frozen.commitToken }, '3')
      expect(result.status).toBe(200)
      return refundResponseSchema.parse(await result.json()).data
    }
    expect((await refund(2500, 1)).tenders).toEqual([{ method: 'cash', amountFen: 1000 }, { method: 'bank-card', amountFen: 1500 }])
    const frozen = await Promise.all([0, 1].map(async () => refundPreviewResponseSchema.parse(await (await write('/api/his/v1/refunds/actions/preview', {
      paymentId: payment.paymentId, amountFen: 500, expectedSourceVersion: 2, simulatorRule: 'success',
    }, '3')).json()).data))
    const competing = await Promise.all(frozen.map(value => write(`/api/his/v1/refunds/${value.previewId}/actions/confirm`, { commitToken: value.commitToken }, '3')))
    expect(competing.map(response => response.status).sort()).toEqual([200, 409])
    expect(refundResponseSchema.parse(await competing.find(response => response.status === 200)!.json()).data.tenders).toEqual([{ method: 'bank-card', amountFen: 500 }])
    const ledger = refundCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}/refunds`, { headers: { cookie } })).json())
    expect(ledger).toMatchObject({ refundedFen: 3000, reservedFen: 0, sources: [{ sourceId: payment.paymentId, refundableFen: 0 }] })
  })

  it('collects only the corrected receivable after a fee reduction on a partially paid charge', async () => {
    const { runtime, password } = await paymentTestRuntime()
    const testCase = await createLabOrderedCase(runtime, password)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const chargeItemId = testCase.order.chargeItemId
    const write = (path: string, input: unknown, version: string) => runtime.app.request(path, { method: 'POST', headers: commandHeaders(cookie),
      body: JSON.stringify({ expectedVersions: { [`ChargeItem/${chargeItemId}`]: version }, input }) })
    const preview = paymentPreviewResponseSchema.parse(await (await write('/api/his/v1/payments/actions/preview', {
      caseId: testCase.caseId, category: 'laboratory', simulatorRule: 'success', tenders: [{ method: 'cash', amountFen: 3000 }],
    }, '1')).json()).data
    expect((await write(`/api/his/v1/payments/${preview.previewId}/actions/confirm`, { commitToken: preview.commitToken }, '1')).status).toBe(200)
    expect((await write(`/api/his/v1/billing/cases/${testCase.caseId}/adjustments`, { chargeItemId, amountFen: 1000, reason: '合成录入错误，核准冲减10元。' }, '2')).status).toBe(200)
    const remaining = paymentPreviewResponseSchema.parse(await (await write('/api/his/v1/payments/actions/preview', {
      caseId: testCase.caseId, category: 'laboratory', simulatorRule: 'success',
    }, '3')).json()).data
    expect(remaining).toMatchObject({ amountFen: 2800, remainingFen: 2800, paidFen: 3000 })
    const collected = paymentResponseSchema.parse(await (await write(`/api/his/v1/payments/${remaining.previewId}/actions/confirm`, { commitToken: remaining.commitToken }, '3')).json()).data
    expect(collected).toMatchObject({ amountFen: 2800, outcome: 'success', status: 'awaiting-lis' })
  })

  it('blocks new and previewed collections until the original unknown refund is resolved', async () => {
    const { runtime, password } = await paymentTestRuntime()
    const testCase = await createLabOrderedCase(runtime, password)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const chargeItemId = testCase.order.chargeItemId
    const write = (path: string, input: unknown, version: string) => runtime.app.request(path, {
      method: 'POST', headers: commandHeaders(cookie),
      body: JSON.stringify({ expectedVersions: { [`ChargeItem/${chargeItemId}`]: version }, input }),
    })
    const previewPayment = (version: string, amountFen?: number) => write('/api/his/v1/payments/actions/preview', {
      caseId: testCase.caseId, category: 'laboratory', simulatorRule: 'success',
      ...(amountFen === undefined ? {} : { tenders: [{ method: 'cash', amountFen }] }),
    }, version)
    const first = paymentPreviewResponseSchema.parse(await (await previewPayment('1', 3400)).json()).data
    const payment = paymentResponseSchema.parse(await (await write(`/api/his/v1/payments/${first.previewId}/actions/confirm`, {
      commitToken: first.commitToken,
    }, '1')).json()).data
    expect((await write(`/api/his/v1/billing/cases/${testCase.caseId}/adjustments`, {
      chargeItemId, amountFen: 2040, reason: '合成检验收费错误，核准冲减。',
    }, '2')).status).toBe(200)
    const beforeRefund = paymentPreviewResponseSchema.parse(await (await previewPayment('3')).json()).data
    expect(beforeRefund.amountFen).toBe(1360)
    const frozen = refundPreviewResponseSchema.parse(await (await write('/api/his/v1/refunds/actions/preview', {
      paymentId: payment.paymentId, amountFen: 2040, expectedSourceVersion: 1, simulatorRule: 'ambiguous',
    }, '3')).json()).data
    const refund = refundResponseSchema.parse(await (await write(`/api/his/v1/refunds/${frozen.previewId}/actions/confirm`, {
      commitToken: frozen.commitToken,
    }, '3')).json()).data
    expect(refund.outcome).toBe('ambiguous')
    for (const response of [await previewPayment('3'), await write(`/api/his/v1/payments/${beforeRefund.previewId}/actions/confirm`, {
      commitToken: beforeRefund.commitToken,
    }, '3')]) {
      expect(response.status).toBe(409)
      expect(apiErrorSchema.parse(await response.json()).error.code).toBe('WORKFLOW_CONFLICT')
    }
    const recovered = refundResponseSchema.parse(await (await write(`/api/his/v1/refunds/${refund.refundId}/actions/recover`, {
      expectedRefundVersion: 1,
    }, '3')).json()).data
    expect(recovered.outcome).toBe('success')
    const remaining = paymentPreviewResponseSchema.parse(await (await previewPayment('3')).json()).data
    expect(remaining).toMatchObject({ amountFen: 3400, paidFen: 1360, remainingFen: 3400 })
    const collected = paymentResponseSchema.parse(await (await write(`/api/his/v1/payments/${remaining.previewId}/actions/confirm`, {
      commitToken: remaining.commitToken,
    }, '3')).json()).data
    expect(collected).toMatchObject({ amountFen: 3400, outcome: 'success', status: 'awaiting-lis' })
    const bill = billingCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}`, {
      headers: { cookie },
    })).json())
    expect(bill.charges.find(charge => charge.chargeItemId === chargeItemId)).toMatchObject({ amountFen: 4760, paidFen: 4760, remainingFen: 0, status: 'paid' })
  })

  it('resolves an unknown collection before starting a refund against the same charge', async () => {
    const { runtime, password } = await paymentTestRuntime()
    const testCase = await createLabOrderedCase(runtime, password)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const chargeItemId = testCase.order.chargeItemId
    const write = (path: string, input: unknown, version: string) => runtime.app.request(path, {
      method: 'POST', headers: commandHeaders(cookie),
      body: JSON.stringify({ expectedVersions: { [`ChargeItem/${chargeItemId}`]: version }, input }),
    })
    const collect = async (amountFen: number, simulatorRule: 'success' | 'ambiguous', version: string) => {
      const frozen = paymentPreviewResponseSchema.parse(await (await write('/api/his/v1/payments/actions/preview', {
        caseId: testCase.caseId, category: 'laboratory', simulatorRule, tenders: [{ method: 'cash', amountFen }],
      }, version)).json()).data
      return paymentResponseSchema.parse(await (await write(`/api/his/v1/payments/${frozen.previewId}/actions/confirm`, {
        commitToken: frozen.commitToken,
      }, version)).json()).data
    }
    const first = await collect(3400, 'success', '1')
    expect((await write(`/api/his/v1/billing/cases/${testCase.caseId}/adjustments`, {
      chargeItemId, amountFen: 2040, reason: '合成检验收费错误，核准冲减。',
    }, '2')).status).toBe(200)
    const unknown = await collect(1360, 'ambiguous', '3')
    const refundInput = { paymentId: first.paymentId, amountFen: 2040, expectedSourceVersion: 1, simulatorRule: 'ambiguous' }
    const blocked = await write('/api/his/v1/refunds/actions/preview', refundInput, '4')
    expect(blocked.status).toBe(409)
    expect(apiErrorSchema.parse(await blocked.json()).error.code).toBe('WORKFLOW_CONFLICT')
    expect(doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${testCase.caseId}`, {
      headers: { cookie: testCase.doctorCookie },
    })).json()).status).toBe('awaiting-lab-payment')
    const recovered = paymentResponseSchema.parse(await (await write(`/api/his/v1/payments/${unknown.paymentId}/actions/recover`, {
      expectedPaymentVersion: 1,
    }, '4')).json()).data
    expect(recovered).toMatchObject({ outcome: 'success', status: 'awaiting-lis' })
    const preview = await write('/api/his/v1/refunds/actions/preview', refundInput, '5')
    expect(preview.status).toBe(200)
    expect(refundPreviewResponseSchema.parse(await preview.json()).data.amountFen).toBe(2040)
  })

  it.each(['completed', 'closed'] as const)('restricts original refund recovery in a %s Scenario to the permitted human cashier context', async status => {
    const { runtime, password } = await paymentTestRuntime()
    const testCase = await createPaidMedicationCase(runtime, password)
    const chargeItemId = testCase.signed.chargeItemId
    const write = (path: string, input: unknown, key = randomUUID(), cookie = testCase.cashierCookie, version = '3') => runtime.app.request(path, {
      method: 'POST', headers: commandHeaders(cookie, key),
      body: JSON.stringify({ expectedVersions: { [`ChargeItem/${chargeItemId}`]: version }, input }),
    })
    expect((await write(`/api/his/v1/billing/cases/${testCase.caseId}/adjustments`, {
      chargeItemId, amountFen: 1000, reason: '合成处方费用更正，核准冲减。',
    }, randomUUID(), testCase.cashierCookie, '2')).status).toBe(200)
    const frozen = refundPreviewResponseSchema.parse(await (await write('/api/his/v1/refunds/actions/preview', {
      paymentId: testCase.payment.paymentId, amountFen: 1000, expectedSourceVersion: 1, simulatorRule: 'ambiguous',
    })).json()).data
    const refund = refundResponseSchema.parse(await (await write(`/api/his/v1/refunds/${frozen.previewId}/actions/confirm`, {
      commitToken: frozen.commitToken,
    })).json()).data
    const admin = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const control = (path: string, input: unknown) => runtime.app.request(path, {
      method: 'POST', headers: commandHeaders(admin), body: JSON.stringify(input),
    })
    const client = agentClientSchema.parse(await (await control('/api/agent/v1/clients', { name: '合成门诊退款验收Agent' })).json())
    const grant = agentCapabilityGrantSchema.parse(await (await control('/api/agent/v1/grants', {
      agentClientId: client.agentClientId, practitionerRoleId: 'practitioner-role-cashier', purpose: 'evaluation', ttlSeconds: 3600,
      operationIds: ['refund.recover'],
    })).json())
    const prescription = pharmacyQueueSchema.parse(await (await runtime.app.request('/api/his/v1/pharmacy/queue?pageSize=20', {
      headers: { cookie: testCase.pharmacistCookie },
    })).json()).items[0]!
    const medication = prescription.medications[0]!, lot = medication.lots[0]!
    const dispensed = await runtime.app.request(`/api/his/v1/prescriptions/${prescription.prescriptionId}/actions/dispense`, {
      method: 'POST', headers: commandHeaders(testCase.pharmacistCookie),
      body: JSON.stringify({ expectedVersions: {
        [`Encounter/${testCase.registration.encounterId}`]: '7',
        [`MedicationRequest/${medication.medicationRequestId}`]: medication.medicationRequestVersion,
      }, input: { expectedPrescriptionVersion: prescription.prescriptionVersion,
        lotSelections: [{ expectedVersion: lot.version, lotId: lot.id, quantity: medication.quantity }] } }),
    })
    expect(dispensed.status).toBe(200)
    expect(dispenseResponseSchema.parse(await dispensed.json()).data.scenarioStatus).toBe('completed')
    if (status === 'closed') {
      // Public reset also changes Epoch; inject only the external closed-context boundary here.
      runtime.database.driver.prepare("UPDATE scenario_run SET status='closed' WHERE workspace_id=? AND epoch=? AND scenario_run_id=?")
        .run('workspace-demo', 'epoch-1', 'scenario-run-1')
    }
    const path = `/api/his/v1/refunds/${refund.refundId}/actions/recover`
    const input = { expectedRefundVersion: 1 }
    const agent = await runtime.app.request(path, { method: 'POST',
      headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ expectedVersions: { [`ChargeItem/${chargeItemId}`]: '3' }, input }),
    })
    expect(agent.status).toBe(401)
    expect(apiErrorSchema.parse(await agent.json()).error.code).toBe('AGENT_TOKEN_INVALID')
    for (const [newPath, newInput] of [
      [`/api/his/v1/billing/cases/${testCase.caseId}/adjustments`, { chargeItemId, amountFen: 100, reason: '合成完成场景不得新冲减' }],
      ['/api/his/v1/refunds/actions/preview', { paymentId: testCase.payment.paymentId, amountFen: 100, expectedSourceVersion: 2, simulatorRule: 'success' }],
      [`/api/his/v1/refunds/${frozen.previewId}/actions/confirm`, { commitToken: frozen.commitToken }],
    ] as const) {
      const denied = await write(newPath, newInput)
      expect(denied.status).toBe(409)
      expect(apiErrorSchema.parse(await denied.json()).error.code).toBe('CONTEXT_INACTIVE')
    }
    const key = randomUUID()
    const recovered = await write(path, input, key)
    if (status === 'closed') {
      expect(recovered.status).toBe(409)
      expect(apiErrorSchema.parse(await recovered.json()).error.code).toBe('CONTEXT_INACTIVE')
    } else {
      expect(recovered.status).toBe(200)
      const result = refundResponseSchema.parse(await recovered.json())
      expect(result.data).toMatchObject({ refundId: refund.refundId, outcome: 'success', version: 2 })
      expect(refundResponseSchema.parse(await (await write(path, input, key)).json())).toEqual(result)
      await expectCommandAudit(runtime, testCase.cashierCookie, result.auditId, 'refund.recover')
    }
    const wrongRole = await write(path, input, randomUUID(), testCase.doctorCookie)
    expect(wrongRole.status).toBe(403)
    expect(apiErrorSchema.parse(await wrongRole.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    const ledger = refundCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}/refunds`, {
      headers: { cookie: testCase.cashierCookie },
    })).json())
    expect(ledger).toMatchObject({ reservedFen: status === 'closed' ? 1000 : 0, refundedFen: status === 'closed' ? 0 : 1000 })
    expect(ledger.refunds).toHaveLength(1)
    expect(scenarioStateSchema.parse(await (await runtime.app.request('/api/sim/v1/scenario-runs/current', {
      headers: { cookie: testCase.cashierCookie },
    })).json()).status).toBe(status)
  })

  it('allows withdrawal of an undispensed prescription once its corrected receivable and refund are settled', async () => {
    const { runtime, password } = await paymentTestRuntime()
    const testCase = await createPaidMedicationCase(runtime, password)
    const chargeItemId = testCase.signed.chargeItemId
    const write = (path: string, input: unknown, version = '3') => runtime.app.request(path, {
      method: 'POST', headers: commandHeaders(testCase.cashierCookie),
      body: JSON.stringify({ expectedVersions: { [`ChargeItem/${chargeItemId}`]: version }, input }),
    })
    expect((await write(`/api/his/v1/billing/cases/${testCase.caseId}/adjustments`, {
      chargeItemId, amountFen: 100, reason: '合成处方收费错误，核准冲减。',
    }, '2')).status).toBe(200)
    const frozen = refundPreviewResponseSchema.parse(await (await write('/api/his/v1/refunds/actions/preview', {
      paymentId: testCase.payment.paymentId, amountFen: 100, expectedSourceVersion: 1, simulatorRule: 'ambiguous',
    })).json()).data
    const refund = refundResponseSchema.parse(await (await write(`/api/his/v1/refunds/${frozen.previewId}/actions/confirm`, {
      commitToken: frozen.commitToken,
    })).json()).data
    const prescription = pharmacyQueueSchema.parse(await (await runtime.app.request('/api/his/v1/pharmacy/queue?pageSize=20', {
      headers: { cookie: testCase.pharmacistCookie },
    })).json()).items[0]!
    const withdraw = () => runtime.app.request(`/api/his/v1/prescriptions/${prescription.prescriptionId}/actions/withdraw`, {
      method: 'POST', headers: commandHeaders(testCase.doctorCookie),
      body: JSON.stringify({ expectedVersions: Object.fromEntries(prescription.medications.map(medication => [
        `MedicationRequest/${medication.medicationRequestId}`, medication.medicationRequestVersion,
      ])), input: { expectedPrescriptionVersion: prescription.prescriptionVersion } }),
    })
    const unresolved = await withdraw()
    expect(unresolved.status).toBe(409)
    expect(apiErrorSchema.parse(await unresolved.json()).error.code).toBe('WORKFLOW_CONFLICT')
    const recovered = refundResponseSchema.parse(await (await write(`/api/his/v1/refunds/${refund.refundId}/actions/recover`, {
      expectedRefundVersion: 1,
    })).json()).data
    expect(recovered.outcome).toBe('success')
    const withdrawn = await withdraw()
    expect(withdrawn.status).toBe(200)
    expect(withdrawPrescriptionResponseSchema.parse(await withdrawn.json()).data).toMatchObject({
      prescriptionId: prescription.prescriptionId, status: 'withdrawn',
    })
    const ledger = refundCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}/refunds`, {
      headers: { cookie: testCase.cashierCookie },
    })).json())
    expect(ledger).toMatchObject({ refundedFen: 100, reservedFen: 0 })
    expect(ledger.refunds).toHaveLength(1)
  })


  it('collects a laboratory receivable in installments and combined methods without releasing LIS early', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-installment-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const testCase = await createLabOrderedCase(runtime, password)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const collect = async (version: string, tenders: Array<{ method: string; amountFen: number }>) => {
      const expectedVersions = { [`ChargeItem/${testCase.order.chargeItemId}`]: version }
      const response = await runtime.app.request('/api/his/v1/payments/actions/preview', {
        method: 'POST', headers: commandHeaders(cookie),
        body: JSON.stringify({ expectedVersions, input: {
          caseId: testCase.caseId, category: 'laboratory', simulatorRule: 'success', tenders,
        } }),
      })
      expect(response.status).toBe(200)
      const preview = paymentPreviewResponseSchema.parse(await response.json()).data
      const confirmed = await runtime.app.request(`/api/his/v1/payments/${preview.previewId}/actions/confirm`, {
        method: 'POST', headers: commandHeaders(cookie),
        body: JSON.stringify({ expectedVersions, input: { commitToken: preview.commitToken } }),
      })
      expect(confirmed.status).toBe(200)
      return paymentResponseSchema.parse(await confirmed.json()).data
    }
    const readBill = async () => {
      const response = await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}`, { headers: { cookie } })
      expect(response.status).toBe(200)
      return billingCaseSchema.parse(await response.json())
    }
    expect((await readBill()).payments).toEqual([])
    expect(await collect('1', [{ method: 'cash', amountFen: 2000 }])).toMatchObject({
      amountFen: 2000, outcome: 'success', status: 'awaiting-lab-payment',
    })
    const partial = await readBill()
    expect(partial.charges.find(charge => charge.category === 'laboratory')).toMatchObject({
      amountFen: 6800, paidFen: 2000, remainingFen: 4800, status: 'billable', chargeVersion: 2,
    })
    expect(await runtime.dispatcher.dispatchOnce()).toBeUndefined()
    expect(await collect('2', [{ method: 'bank-card', amountFen: 3000 }, { method: 'mobile', amountFen: 1800 }])).toMatchObject({
      amountFen: 4800, outcome: 'success', status: 'awaiting-lis',
    })
    const bill = await readBill()
    expect(bill.paidFen).toBe(6800)
    expect(bill.payments).toHaveLength(2)
    expect(bill.payments.find(payment => payment.amountFen === 4800)?.tenders).toEqual([{ method: 'bank-card', amountFen: 3000 }, { method: 'mobile', amountFen: 1800 }])
    expect(bill.charges.find(charge => charge.category === 'laboratory')).toMatchObject({ paidFen: 6800, remainingFen: 0, status: 'paid' })
  })

  it('pages payment history with complete balances and recovers a hidden attempt without reading other tenders', async () => {
    const queries: string[] = []
    const { runtime, password } = await paymentTestRuntime(undefined, {
      observeStatement: measurement => { if (measurement.kind === 'query') queries.push(measurement.sql) },
      observeTransaction: () => {},
    })
    const testCase = await createLabOrderedCase(runtime, password)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const paymentIds: string[] = []
    for (const [index, rule] of ['decline', 'decline', 'success', 'ambiguous'].entries()) {
      const expectedVersions = { [`ChargeItem/${testCase.order.chargeItemId}`]: String(index + 1) }
      const previewResponse = await runtime.app.request('/api/his/v1/payments/actions/preview', {
        method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions, input: {
          caseId: testCase.caseId, category: 'laboratory', simulatorRule: rule,
          tenders: [{ method: 'bank-card', amountFen: 1000 }, { method: 'mobile', amountFen: 1000 }],
        } }),
      })
      expect(previewResponse.status).toBe(200)
      const preview = paymentPreviewResponseSchema.parse(await previewResponse.json()).data
      const response = await runtime.app.request(`/api/his/v1/payments/${preview.previewId}/actions/confirm`, {
        method: 'POST', headers: commandHeaders(cookie),
        body: JSON.stringify({ expectedVersions, input: { commitToken: preview.commitToken } }),
      })
      expect(response.status).toBe(200)
      paymentIds.push(paymentResponseSchema.parse(await response.json()).data.paymentId)
    }
    const readPage = async (page: number) => {
      queries.length = 0
      const response = await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}?page=${page}&pageSize=2`, { headers: { cookie } })
      expect(response.status).toBe(200)
      const bill = billingCaseSchema.parse(await response.json())
      expect(bill.payments).toHaveLength(2)
      expect(bill).toMatchObject({ paymentsPagination: { page, pageSize: 2, total: 4 }, paidFen: 2000, remainingFen: 6800, totalFen: 8800 })
      expect(bill.payments.every(payment => payment.tenders.length === 2)).toBe(true)
      expect(queries.filter(sql => /FROM collection_tender\b/u.test(sql))).toHaveLength(1)
      return bill
    }
    const first = await readPage(1)
    const second = await readPage(2)
    expect(new Set([...first.payments, ...second.payments].map(payment => payment.paymentId))).toEqual(new Set(paymentIds))
    for (const query of ['page=0', 'pageSize=101', 'pageSize=1.5']) {
      expect((await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}?${query}`, { headers: { cookie } })).status).toBe(400)
    }
    queries.length = 0
    const recoveredResponse = await runtime.app.request(`/api/his/v1/payments/${paymentIds[3]}/actions/recover`, {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '5' }, input: { expectedPaymentVersion: 1 },
      }),
    })
    expect(recoveredResponse.status).toBe(200)
    expect(paymentResponseSchema.parse(await recoveredResponse.json()).data).toMatchObject({ paymentId: paymentIds[3], outcome: 'success', status: 'awaiting-lab-payment' })
    expect(queries.filter(sql => /FROM collection_tender\b/u.test(sql))).toHaveLength(0)
    expect(queries.filter(sql => /FROM collection_transaction AS payment/u.test(sql) && /payment\.payment_id\s*=\s*\?/u.test(sql))).toHaveLength(2)
    const billResponse = await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}?pageSize=1`, { headers: { cookie } })
    const bill = billingCaseSchema.parse(await billResponse.json())
    expect(bill).toMatchObject({ paidFen: 4000, remainingFen: 4800, paymentsPagination: { page: 1, pageSize: 1, total: 4 } })
    expect(bill.payments).toHaveLength(1)
  })

  it.each([
    ['ambiguous', 'success', 6800, 'paid'],
    ['ambiguous-decline', 'declined', 0, 'declined'],
    ['ambiguous-pending', 'ambiguous', 0, 'ambiguous'],
  ] as const)('queries the original %s attempt without creating a second collection', async (rule, outcome, paidFen, status) => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-payment-recovery-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost', authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters', databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password, migrationMode: 'apply', trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(), consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model', patientPersonaModel: 'fake-persona-model', syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const testCase = await createLabOrderedCase(runtime, password)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const previewResponse = await runtime.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '1' },
        input: { caseId: testCase.caseId, category: 'laboratory', simulatorRule: rule },
      }),
    })
    expect(previewResponse.status).toBe(200)
    const preview = paymentPreviewResponseSchema.parse(await previewResponse.json()).data
    const response = await runtime.app.request(`/api/his/v1/payments/${preview.previewId}/actions/confirm`, {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '1' }, input: { commitToken: preview.commitToken },
      }),
    })
    const payment = paymentResponseSchema.parse(await response.json()).data
    expect(payment.outcome).toBe('ambiguous')
    const blocked = await runtime.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '2' },
        input: { caseId: testCase.caseId, category: 'laboratory', simulatorRule: 'success' },
      }),
    })
    expect(blocked.status).toBe(409)
    const key = randomUUID()
    const recover = () => runtime.app.request(`/api/his/v1/payments/${payment.paymentId}/actions/recover`, {
      method: 'POST', headers: commandHeaders(cookie, key), body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '2' }, input: { expectedPaymentVersion: 1 },
      }),
    })
    const recoveredResponse = await recover()
    expect(recoveredResponse.status).toBe(200)
    const recovered = paymentResponseSchema.parse(await recoveredResponse.json())
    expect(recovered.data).toMatchObject({ outcome, paymentId: payment.paymentId })
    expect(paymentResponseSchema.parse(await (await recover()).json())).toEqual(recovered)
    const billResponse = await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}`, { headers: { cookie } })
    const bill = billingCaseSchema.parse(await billResponse.json())
    expect(bill.payments).toHaveLength(1)
    expect(bill.payments[0]).toMatchObject({ initialOutcome: 'ambiguous', outcome, paymentId: payment.paymentId })
    expect(bill.charges.find(charge => charge.category === 'laboratory')).toMatchObject({ paidFen, status })
    await expectCommandAudit(runtime, cookie, recovered.auditId, 'payment.recover')
  })

  it.each(['success', 'ambiguous'] as const)('keeps a partially collected %s prescription out of pharmacy and prevents withdrawal until resolved and fully paid', async rule => {
    const { runtime, password } = await paymentTestRuntime()
    const testCase = await createSignedCase(runtime, password)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const expectedVersions = { [`ChargeItem/${testCase.signed.chargeItemId}`]: '1' }
    const previewResponse = await runtime.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions, input: {
        caseId: testCase.caseId, category: 'medication', simulatorRule: rule, tenders: [{ method: 'cash', amountFen: 1 }],
      } }),
    })
    const preview = paymentPreviewResponseSchema.parse(await previewResponse.json()).data
    const confirmResponse = await runtime.app.request(`/api/his/v1/payments/${preview.previewId}/actions/confirm`, {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions, input: { commitToken: preview.commitToken } }),
    })
    expect(confirmResponse.status).toBe(200)
    const payment = paymentResponseSchema.parse(await confirmResponse.json()).data
    const pharmacist = await signIn(runtime, 'pharmacist@demo.clinmesh.local', password)
    const pharmacy = await runtime.app.request('/api/his/v1/pharmacy/queue?status=pending&pageSize=20', { headers: { cookie: pharmacist } })
    expect(pharmacyQueueSchema.parse(await pharmacy.json()).items).toEqual([])
    const withdraw = await runtime.app.request(`/api/his/v1/prescriptions/${testCase.draft.prescriptionId}/actions/withdraw`, {
      method: 'POST', headers: commandHeaders(testCase.doctorCookie), body: JSON.stringify({
        expectedVersions: Object.fromEntries(testCase.draft.medicationRequestIds.map(id => [`MedicationRequest/${id}`, '2'])),
        input: { expectedPrescriptionVersion: 2 },
      }),
    })
    expect(withdraw.status).toBe(409)
    let chargeVersion = '2'
    if (rule === 'ambiguous') {
      const recovered = await runtime.app.request(`/api/his/v1/payments/${payment.paymentId}/actions/recover`, {
        method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({
          expectedVersions: { [`ChargeItem/${testCase.signed.chargeItemId}`]: '2' }, input: { expectedPaymentVersion: 1 },
        }),
      })
      expect(paymentResponseSchema.parse(await recovered.json()).data.status).toBe('awaiting-medication-payment')
      chargeVersion = '3'
    }
    const remainderResponse = await runtime.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.signed.chargeItemId}`]: chargeVersion },
        input: { caseId: testCase.caseId, category: 'medication', simulatorRule: 'success' },
      }),
    })
    expect(remainderResponse.status).toBe(200)
    const remainder = paymentPreviewResponseSchema.parse(await remainderResponse.json()).data
    const paidResponse = await runtime.app.request(`/api/his/v1/payments/${remainder.previewId}/actions/confirm`, {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.signed.chargeItemId}`]: chargeVersion }, input: { commitToken: remainder.commitToken },
      }),
    })
    expect(paymentResponseSchema.parse(await paidResponse.json()).data.status).toBe('awaiting-dispense')
    const ready = await runtime.app.request('/api/his/v1/pharmacy/queue?status=pending&pageSize=20', { headers: { cookie: pharmacist } })
    expect(pharmacyQueueSchema.parse(await ready.json()).items).toHaveLength(1)
  })

  it('binds payment review to the acting context and expires it on real time while Virtual Time is frozen', async () => {
    let now = new Date('2026-10-21T00:00:00.000Z')
    const { runtime, password } = await paymentTestRuntime(() => now)
    const testCase = await createLabOrderedCase(runtime, password)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const expectedVersions = { [`ChargeItem/${testCase.order.chargeItemId}`]: '1' }
    const response = await runtime.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions, input: {
        caseId: testCase.caseId, category: 'laboratory', simulatorRule: 'success',
      } }),
    })
    expect(response.status).toBe(200)
    const preview = paymentPreviewResponseSchema.parse(await response.json()).data
    expect(preview.expiresAt).toBe('2026-10-21T00:05:00.000Z')
    const path = `/api/his/v1/payments/${preview.previewId}/actions/confirm`
    const cashierSession = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
    const actor = await runtime.identity.resolveRequestActor(
      new Headers({
        cookie,
        'x-clinmesh-practitioner-role': cashierSession.actor.practitionerRoleId!,
      }),
      'POST',
      path,
    )
    expect(() => runtime.workflow.confirmPayment({
      commitToken: preview.commitToken, context: { ...actor, locationId: 'another-location' },
      expectedVersions, idempotencyKey: randomUUID(), previewId: preview.previewId,
    })).toThrow('The payment commit token is invalid')
    const confirm = (commitToken: string) => runtime.app.request(path, {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions, input: { commitToken } }),
    })
    expect((await confirm(`${preview.commitToken}invalid`)).status).toBe(409)
    now = new Date('2026-10-21T00:05:00.000Z')
    expect((await confirm(preview.commitToken)).status).toBe(409)
    const bill = billingCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}`, {
      headers: { cookie },
    })).json())
    expect(bill.payments).toEqual([])
    expect(bill.paidFen).toBe(0)
  })

  it('preserves unknown attempts across restart and serializes competing previews and duplicate recovery', async () => {
    const setup = await paymentTestRuntime()
    let runtime = setup.runtime
    const testCase = await createLabOrderedCase(runtime, setup.password)
    const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', setup.password)
    const expectedVersions = { [`ChargeItem/${testCase.order.chargeItemId}`]: '1' }
    const preview = async (amountFen: number) => runtime.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions, input: {
        caseId: testCase.caseId, category: 'laboratory', simulatorRule: 'ambiguous', tenders: [{ method: 'mobile', amountFen }],
      } }),
    })
    expect((await preview(6801)).status).toBe(409)
    expect((await preview(0)).status).toBe(400)
    const first = paymentPreviewResponseSchema.parse(await (await preview(6800)).json()).data
    const competing = paymentPreviewResponseSchema.parse(await (await preview(6800)).json()).data
    const confirm = (value: typeof first) => runtime.app.request(`/api/his/v1/payments/${value.previewId}/actions/confirm`, {
      method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions, input: { commitToken: value.commitToken } }),
    })
    const responses = await Promise.all([confirm(first), confirm(competing)])
    expect(responses.map(response => response.status).sort()).toEqual([200, 409])
    const payment = paymentResponseSchema.parse(await responses.find(response => response.status === 200)!.json()).data
    await runtime.close()
    runtimes.splice(runtimes.indexOf(runtime), 1)
    runtime = await createClinMeshRuntime(setup.options)
    runtimes.push(runtime)
    const billUrl = `/api/his/v1/billing/cases/${testCase.caseId}`
    const read = () => runtime.app.request(billUrl, { headers: { cookie } })
    expect(billingCaseSchema.parse(await (await read()).json()).payments).toMatchObject([{ paymentId: payment.paymentId, outcome: 'ambiguous' }])
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local', setup.password)
    expect((await runtime.app.request(billUrl, { headers: { cookie: doctor } })).status).toBe(403)
    const key = randomUUID()
    const recover = (actor = cookie) => runtime.app.request(`/api/his/v1/payments/${payment.paymentId}/actions/recover`, {
      method: 'POST', headers: commandHeaders(actor, key), body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '2' }, input: { expectedPaymentVersion: 1 },
      }),
    })
    expect((await recover(doctor)).status).toBe(403)
    const recovered = await Promise.all([recover(), recover()])
    expect(recovered.map(response => response.status)).toEqual([200, 200])
    expect(await recovered[0]!.json()).toEqual(await recovered[1]!.json())
    const bill = billingCaseSchema.parse(await (await read()).json())
    expect(bill.paidFen).toBe(6800)
    expect(bill.payments).toHaveLength(1)
    expect(bill.payments[0]).toMatchObject({ paymentId: payment.paymentId, initialOutcome: 'ambiguous', outcome: 'success', version: 2 })
  })

  it('previews the authoritative laboratory amount and confirms one successful payment for LIS', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-lab-payment-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const testCase = await createLabOrderedCase(runtime, password)
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)

    const queueResponse = await runtime.app.request(
      '/api/his/v1/billing/queue?category=laboratory&status=pending&pageSize=20',
      { headers: { cookie: cashierCookie } },
    )
    expect(queueResponse.status).toBe(200)
    expect(billingQueueSchema.parse(await queueResponse.json())).toMatchObject({
      items: [{
        accountId: expect.any(String),
        amountFen: 6800,
        caseId: testCase.caseId,
        category: 'laboratory',
        chargeItemId: testCase.order.chargeItemId,
        patient: { id: testCase.patient.id },
        status: 'billable',
      }],
      total: 1,
    })

    const previewResponse = await runtime.app.request('/api/his/v1/payments/actions/preview', {
      body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '1' },
        input: {
          caseId: testCase.caseId,
          category: 'laboratory',
          simulatorRule: 'success',
        },
      }),
      headers: commandHeaders(cashierCookie),
      method: 'POST',
    })
    expect(previewResponse.status).toBe(200)
    const preview = paymentPreviewResponseSchema.parse(await previewResponse.json()).data
    expect(preview).toMatchObject({
      amountFen: 6800,
      chargeItemId: testCase.order.chargeItemId,
      chargeVersion: 1,
      expectedOutcome: 'success',
    })

    const paymentIdempotencyKey = randomUUID()
    const confirm = () => runtime.app.request(
      `/api/his/v1/payments/${preview.previewId}/actions/confirm`,
      {
        body: JSON.stringify({
          expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '1' },
          input: { commitToken: preview.commitToken },
        }),
        headers: commandHeaders(cashierCookie, paymentIdempotencyKey),
        method: 'POST',
      },
    )
    const paymentResponse = await confirm()
    expect(paymentResponse.status).toBe(200)
    const payment = paymentResponseSchema.parse(await paymentResponse.json())
    expect(payment.data).toMatchObject({
      amountFen: 6800,
      outcome: 'success',
      status: 'awaiting-lis',
    })
    expect(paymentResponseSchema.parse(await (await confirm()).json())).toEqual(payment)

    const chargeResponse = await runtime.app.request(
      `/fhir/R5/ChargeItem/${testCase.order.chargeItemId}`,
      { headers: { cookie: cashierCookie } },
    )
    expect(fhirResourceSchema.parse(await chargeResponse.json())).toMatchObject({
      id: testCase.order.chargeItemId,
      meta: { versionId: '2' },
      status: 'billed',
    })
    const encounterResponse = await runtime.app.request(
      `/fhir/R5/Encounter/${testCase.registration.encounterId}`,
      { headers: { cookie: cashierCookie } },
    )
    expect(fhirResourceSchema.parse(await encounterResponse.json())).toMatchObject({ status: 'in-progress' })

  })

  it('keeps declined and ambiguous laboratory payments in distinct queues without releasing LIS', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-payment-outcomes-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const declinedCase = await createLabOrderedCase(runtime, password)
    const ambiguousCase = await createLabOrderedCase(runtime, password)
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)

    const confirmOutcome = async (
      testCase: Awaited<ReturnType<typeof createLabOrderedCase>>,
      simulatorRule: 'ambiguous' | 'decline',
    ) => {
      const previewResponse = await runtime.app.request('/api/his/v1/payments/actions/preview', {
        body: JSON.stringify({
          expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '1' },
          input: { caseId: testCase.caseId, category: 'laboratory', simulatorRule },
        }),
        headers: commandHeaders(cashierCookie),
        method: 'POST',
      })
      const preview = paymentPreviewResponseSchema.parse(await previewResponse.json()).data
      const response = await runtime.app.request(
        `/api/his/v1/payments/${preview.previewId}/actions/confirm`,
        {
          body: JSON.stringify({
            expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '1' },
            input: { commitToken: preview.commitToken },
          }),
          headers: commandHeaders(cashierCookie),
          method: 'POST',
        },
      )
      expect(response.status).toBe(200)
    }

    await confirmOutcome(declinedCase, 'decline')
    await confirmOutcome(ambiguousCase, 'ambiguous')

    const queue = async (status: 'ambiguous' | 'declined' | 'paid' | 'pending') => {
      const response = await runtime.app.request(
        `/api/his/v1/billing/queue?category=laboratory&status=${status}&pageSize=20`,
        { headers: { cookie: cashierCookie } },
      )
      expect(response.status).toBe(200)
      return billingQueueSchema.parse(await response.json())
    }
    expect(await queue('pending')).toMatchObject({ items: [], total: 0 })
    expect(await queue('paid')).toMatchObject({ items: [], total: 0 })
    expect(await queue('declined')).toMatchObject({
      items: [{ caseId: declinedCase.caseId, chargeVersion: 2, status: 'declined' }],
      total: 1,
    })
    expect(await queue('ambiguous')).toMatchObject({
      items: [{ caseId: ambiguousCase.caseId, chargeVersion: 2, status: 'ambiguous' }],
      total: 1,
    })

    const retryPreview = await runtime.app.request('/api/his/v1/payments/actions/preview', {
      body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${declinedCase.order.chargeItemId}`]: '2' },
        input: {
          caseId: declinedCase.caseId,
          category: 'laboratory',
          simulatorRule: 'success',
        },
      }),
      headers: commandHeaders(cashierCookie),
      method: 'POST',
    })
    expect(retryPreview.status).toBe(200)
    expect(await runtime.dispatcher.dispatchOnce()).toBeUndefined()
  })

})
