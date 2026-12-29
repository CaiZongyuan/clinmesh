import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  apiErrorSchema,
  billingCaseSchema,
  billingQueueSchema,
  confirmDiagnosisResponseSchema,
  confirmNoMedicationResponseSchema,
  diagnosisDraftResponseSchema,
  dispenseResponseSchema,
  doctorCaseDetailSchema,
  doctorCompletedCaseDetailSchema,
  doctorQueueSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  issuePrescriptionResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  pharmacyQueueSchema,
  prescriptionDraftResponseSchema,
  prescriptionReviewResponseSchema,
  withdrawPrescriptionResponseSchema,
} from '@clinmesh/contracts/his'
import {
  insurancePreviewResponseSchema,
  insuranceResponseSchema,
} from '@clinmesh/contracts/insurance'
import { syntheticNhsaMedicationProductSnapshot } from '../src/modules/hospital-catalog/index.ts'
import {
  deriveOutpatientCaseStatusFromPrescriptions,
  findUnresolvedReturnedPrescriptionIds,
} from '../src/modules/outpatient/domain/outpatient-rules.ts'
import { FinancialAcceptanceProvider } from './fixtures/complete-synthetic-outpatient.ts'
import { signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'
import { signInitialOutpatientDocument } from './fixtures/outpatient-order-gate.ts'
import { FAST_TEST_PASSWORD_HASHER, createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

describe('deriveOutpatientCaseStatusFromPrescriptions 聚合状态机', () => {
  it('现代问诊 Encounter 未完诊时保持当前诊中状态不变，确保病例留在医生接诊队列', () => {
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'first-visit',
      encounterStatus: 'in-progress',
      hasConsultation: true,
      hasNoMedicationConclusion: false,
      requiresLocalPayment: true,
      prescriptions: [
        { category: 'western-or-patent', status: 'dispensed' },
      ],
    })).toBe('first-visit')
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'first-visit',
      encounterStatus: 'in-progress',
      hasConsultation: true,
      hasNoMedicationConclusion: false,
      requiresLocalPayment: true,
      prescriptions: [
        { category: 'western-or-patent', status: 'paid' },
      ],
    })).toBe('first-visit')
  })

  it('完诊后按全部有效本院处方聚合推导状态，外延与已撤回不阻断完结', () => {
    // 1 dispensed + 1 paid -> awaiting-dispense
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'first-visit',
      encounterStatus: 'completed',
      hasConsultation: true,
      hasNoMedicationConclusion: false,
      requiresLocalPayment: true,
      prescriptions: [
        { category: 'western-or-patent', status: 'dispensed' },
        { category: 'western-or-patent', status: 'paid' },
      ],
    })).toBe('awaiting-dispense')

    // 0 dispensed + 1 signed (unpaid) -> preserves first-visit until paid
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'first-visit',
      encounterStatus: 'completed',
      hasConsultation: true,
      hasNoMedicationConclusion: false,
      requiresLocalPayment: true,
      prescriptions: [
        { category: 'western-or-patent', status: 'signed' },
      ],
    })).toBe('first-visit')

    // 1 dispensed + 1 signed (unpaid) -> awaiting-medication-payment (non-completed)
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'first-visit',
      encounterStatus: 'completed',
      hasConsultation: true,
      hasNoMedicationConclusion: false,
      requiresLocalPayment: true,
      prescriptions: [
        { category: 'western-or-patent', status: 'dispensed' },
        { category: 'western-or-patent', status: 'signed' },
      ],
    })).toBe('awaiting-medication-payment')

    // 1 dispensed + 1 returned unresolved -> non-completed
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'awaiting-dispense',
      encounterStatus: 'completed',
      hasConsultation: true,
      hasNoMedicationConclusion: false,
      hasUnresolvedReturnedPrescription: true,
      requiresLocalPayment: true,
      prescriptions: [
        { category: 'western-or-patent', status: 'dispensed' },
        { category: 'western-or-patent', status: 'returned' },
      ],
    })).toBe('awaiting-medication-payment')

    // When payment gate waived/external, 1 dispensed + 1 signed -> awaiting-dispense
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'first-visit',
      encounterStatus: 'completed',
      hasConsultation: true,
      hasNoMedicationConclusion: false,
      requiresLocalPayment: false,
      prescriptions: [
        { category: 'western-or-patent', status: 'dispensed' },
        { category: 'western-or-patent', status: 'signed' },
      ],
    })).toBe('awaiting-dispense')

    // All active hospital dispensed + external active + withdrawn hospital -> completed
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'awaiting-dispense',
      encounterStatus: 'completed',
      hasConsultation: true,
      hasNoMedicationConclusion: false,
      requiresLocalPayment: true,
      prescriptions: [
        { category: 'western-or-patent', status: 'dispensed' },
        { category: 'external', status: 'signed' },
        { category: 'western-or-patent', status: 'withdrawn' },
      ],
    })).toBe('completed')

    // External-only active prescriptions: preserves 'first-visit' on direct completion, transitions to 'completed' from payment/dispense states
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'first-visit',
      encounterStatus: 'completed',
      hasConsultation: true,
      hasNoMedicationConclusion: false,
      requiresLocalPayment: true,
      prescriptions: [
        { category: 'external', status: 'signed' },
      ],
    })).toBe('first-visit')
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'awaiting-medication-payment',
      encounterStatus: 'completed',
      hasConsultation: true,
      hasNoMedicationConclusion: false,
      requiresLocalPayment: true,
      prescriptions: [
        { category: 'external', status: 'signed' },
      ],
    })).toBe('completed')

    // No active prescriptions with no-medication conclusion: preserves 'first-visit', transitions to 'completed' from awaiting-dispense
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'first-visit',
      encounterStatus: 'completed',
      hasConsultation: true,
      hasNoMedicationConclusion: true,
      requiresLocalPayment: true,
      prescriptions: [],
    })).toBe('first-visit')
    expect(deriveOutpatientCaseStatusFromPrescriptions({
      currentStatus: 'awaiting-dispense',
      encounterStatus: 'completed',
      hasConsultation: true,
      hasNoMedicationConclusion: true,
      requiresLocalPayment: true,
      prescriptions: [],
    })).toBe('completed')
  })

  it('findUnresolvedReturnedPrescriptionIds 逐张核验多张退回处方，防止单次重开或补开绕过完诊门禁', () => {
    const twoReturns = [
      { prescriptionId: 'rx-1', batchId: 'batch-1', returnedAt: '2026-08-24T10:00:00+08:00', returnWatermarkId: 'rev-1' },
      { prescriptionId: 'rx-2', batchId: 'batch-1', returnedAt: '2026-08-24T10:01:00+08:00', returnWatermarkId: 'rev-2' },
    ]
    // 直调路径：2 张退回仅补开 1 张新方 -> 仍剩 1 张未处理
    expect(findUnresolvedReturnedPrescriptionIds({
      returned: twoReturns,
      candidateReplacements: [
        { prescriptionId: 'rx-3', batchId: 'batch-2', authoredAt: '2026-08-24T10:02:00+08:00' },
      ],
    })).toEqual(['rx-2'])

    // 直调路径：2 张退回补开 2 张新方 -> 全部配对完成
    expect(findUnresolvedReturnedPrescriptionIds({
      returned: twoReturns,
      candidateReplacements: [
        { prescriptionId: 'rx-3', batchId: 'batch-2', authoredAt: '2026-08-24T10:02:00+08:00' },
        { prescriptionId: 'rx-4', batchId: 'batch-3', authoredAt: '2026-08-24T10:03:00+08:00' },
      ],
    })).toEqual([])

    // 变更集路径：已解决较新的 rx-2 但 rx-1 仍未解决 -> 即使有新补开处方仍阻断
    expect(findUnresolvedReturnedPrescriptionIds({
      returned: twoReturns,
      candidateReplacements: [
        { prescriptionId: 'rx-3', batchId: 'batch-2', authoredAt: '2026-08-24T10:02:00+08:00' },
        { prescriptionId: 'rx-4', batchId: 'batch-3', authoredAt: '2026-08-24T10:03:00+08:00' },
      ],
      resolveChangesetStatus: id => (id === 'rx-2' ? 'resolved' : 'unresolved'),
    })).toEqual(['rx-1'])
  })
})

describe('门诊西药/中成药多张处方、自动拆方、签发即流转与跨处方安全 HTTP 闭环', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createTestClinMeshRuntime>>> = []
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
    await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { force: true, recursive: true })))
  })

  function commandHeaders(cookie: string, idempotencyKey = randomUUID()) {
    return {
      'content-type': 'application/json',
      cookie,
      'idempotency-key': idempotencyKey,
      origin: 'http://localhost',
    }
  }

  async function setupVisit(diagnosisIds: string[]) {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-multi-rx-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      chatCompletionsProvider: new FinancialAcceptanceProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    const started = await startConsultationCase(runtime, password)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const cashier = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const pharmacist = await signIn(runtime, 'pharmacist@demo.clinmesh.local', password)
    const encounterRef = `Encounter/${started.encounterId}`
    const startRes = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: commandHeaders(doctor),
        body: JSON.stringify({
          expectedVersions: {
            [encounterRef]: started.encounterVersion,
            [`Task/${started.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      },
    )
    expect(startRes.status, await startRes.clone().text()).toBe(200)
    await signInitialOutpatientDocument(runtime, doctor, started.outpatientCaseId)
    const detailAfterSign = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, { headers: { cookie: doctor } })).json(),
    )
    const dxDraft = diagnosisDraftResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        method: 'PUT',
        headers: commandHeaders(doctor),
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: detailAfterSign.encounter.versionId },
          input: {
            expectedDraftVersion: 0,
            entries: diagnosisIds.map((catalogItemId, index) => ({
              catalogItemId,
              role: index === 0 ? 'primary' as const : 'secondary' as const,
            })),
          },
        }),
      },
    )).json()).data
    const confirmed = confirmDiagnosisResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
      {
        method: 'POST',
        headers: commandHeaders(doctor),
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: detailAfterSign.encounter.versionId },
          input: { expectedDraftVersion: dxDraft.draftVersion },
        }),
      },
    )).json()).data

    return {
      runtime,
      caseId: started.outpatientCaseId,
      encounterId: started.encounterId,
      encounterRef,
      encounterVersion: confirmed.encounterVersion,
      doctor,
      cashier,
      pharmacist,
    }
  }

  async function payCharge(
    visit: Awaited<ReturnType<typeof setupVisit>>,
    chargeItemId: string,
    chargeVersion: number,
  ) {
    const previewRes = await visit.runtime.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST',
      headers: commandHeaders(visit.cashier),
      body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${chargeItemId}`]: String(chargeVersion) },
        input: {
          caseId: visit.caseId,
          category: 'medication',
          chargeItemId,
          simulatorRule: 'success',
        },
      }),
    })
    expect(previewRes.status, await previewRes.clone().text()).toBe(200)
    const preview = paymentPreviewResponseSchema.parse(await previewRes.json()).data
    const confirmRes = await visit.runtime.app.request(
      `/api/his/v1/payments/${preview.previewId}/actions/confirm`,
      {
        method: 'POST',
        headers: commandHeaders(visit.cashier),
        body: JSON.stringify({
          expectedVersions: { [`ChargeItem/${preview.chargeItemId}`]: String(preview.chargeVersion) },
          input: { commitToken: preview.commitToken },
        }),
      },
    )
    expect(confirmRes.status, await confirmRes.clone().text()).toBe(200)
    return paymentResponseSchema.parse(await confirmRes.json()).data
  }

  async function reviewAndDispense(
    visit: Awaited<ReturnType<typeof setupVisit>>,
    prescriptionId: string,
  ) {
    const queue = pharmacyQueueSchema.parse(await (await visit.runtime.app.request(
      '/api/his/v1/pharmacy/queue?status=pending&pageSize=20',
      { headers: { cookie: visit.pharmacist } },
    )).json())
    const item = queue.items.find(candidate => candidate.prescriptionId === prescriptionId)
    expect(item, `Prescription ${prescriptionId} should be in pharmacy queue`).toBeDefined()
    const medVersions = Object.fromEntries(
      item!.medications.map(med => [`MedicationRequest/${med.medicationRequestId}`, med.medicationRequestVersion]),
    )
    const reviewRes = await visit.runtime.app.request(`/api/his/v1/prescriptions/${prescriptionId}/actions/review`, {
      method: 'POST',
      headers: commandHeaders(visit.pharmacist),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${item!.encounterId}`]: item!.encounterVersion,
          ...medVersions,
        },
        input: { expectedPrescriptionVersion: item!.prescriptionVersion, note: '审核通过' },
      }),
    })
    expect(reviewRes.status, await reviewRes.clone().text()).toBe(200)
    const reviewed = prescriptionReviewResponseSchema.parse(await reviewRes.json()).data

    const afterReviewQueue = pharmacyQueueSchema.parse(await (await visit.runtime.app.request(
      '/api/his/v1/pharmacy/queue?status=pending&pageSize=20',
      { headers: { cookie: visit.pharmacist } },
    )).json())
    const readyItem = afterReviewQueue.items.find(candidate => candidate.prescriptionId === prescriptionId)!
    const dispenseRes = await visit.runtime.app.request(`/api/his/v1/prescriptions/${prescriptionId}/actions/dispense`, {
      method: 'POST',
      headers: commandHeaders(visit.pharmacist),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${readyItem.encounterId}`]: readyItem.encounterVersion,
          ...Object.fromEntries(readyItem.medications.map(med => [`MedicationRequest/${med.medicationRequestId}`, med.medicationRequestVersion])),
        },
        input: {
          expectedPrescriptionVersion: reviewed.prescriptionVersion,
          lotSelections: readyItem.medications.map(med => ({
            expectedVersion: med.lots[0]!.version,
            lotId: med.lots[0]!.id,
            quantity: med.remainingQuantity,
          })),
        },
      }),
    })
    expect(dispenseRes.status, await dispenseRes.clone().text()).toBe(200)
    return dispenseResponseSchema.parse(await dispenseRes.json()).data
  }

  it('单次草稿录入 6 味本院冠心病药与 2 味国家参考外延药时，按本院 5+1、外延 2 确定性拆为 3 张处方并独立计费/分流', async () => {
    const visit = await setupVisit(['diagnosis-coronary-heart-disease', 'diagnosis-hypertension'])
    const ref1 = syntheticNhsaMedicationProductSnapshot[0]!
    const ref2 = syntheticNhsaMedicationProductSnapshot[1]!
    const items = [
      // Interleave external and hospital medications to verify deterministic hospital-first ordering
      { catalogItemId: ref1.id, doseText: ref1.strength, frequencyCode: 'QD', routeCode: 'PO', courseDays: 7, quantity: 1 },
      { catalogItemId: 'medication-pci-aspirin', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: 'medication-pci-clopidogrel', doseText: '75 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: 'medication-pci-atorvastatin', doseText: '20 mg', frequencyCode: 'QN', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: ref2.id, doseText: ref2.strength, frequencyCode: 'BID', routeCode: 'PO', courseDays: 5, quantity: 1 },
      { catalogItemId: 'medication-metoprolol', doseText: '47.5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: 'medication-amlodipine', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: 'medication-nitroglycerin', doseText: '0.5 mg', frequencyCode: 'PRN', routeCode: 'SL', courseDays: 14, quantity: 1 },
    ]

    const saveRes = await visit.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/prescription/draft`,
      {
        method: 'PUT',
        headers: commandHeaders(visit.doctor),
        body: JSON.stringify({
          expectedVersions: { [visit.encounterRef]: visit.encounterVersion },
          input: { expectedDraftVersion: 0, items },
        }),
      },
    )
    expect(saveRes.status, await saveRes.clone().text()).toBe(200)
    const draft = prescriptionDraftResponseSchema.parse(await saveRes.json()).data

    const issueRes = await visit.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/prescription/actions/issue`,
      {
        method: 'POST',
        headers: commandHeaders(visit.doctor),
        body: JSON.stringify({
          expectedVersions: { [visit.encounterRef]: visit.encounterVersion },
          input: { expectedDraftVersion: draft.draftVersion },
        }),
      },
    )
    expect(issueRes.status, await issueRes.clone().text()).toBe(200)
    const issued = issuePrescriptionResponseSchema.parse(await issueRes.json())
    expect(issued.data.prescriptions).toHaveLength(3)

    const [rx1, rx2, rx3] = issued.data.prescriptions
    expect(rx1!.batchId).toBeTruthy()
    expect(rx1).toMatchObject({ batchSequence: 1, batchTotal: 3, category: 'western-or-patent', status: 'signed' })
    expect(rx1!.items.map(i => i.catalogItemId)).toEqual([
      'medication-pci-aspirin',
      'medication-pci-clopidogrel',
      'medication-pci-atorvastatin',
      'medication-metoprolol',
      'medication-amlodipine',
    ])
    expect(rx2).toMatchObject({ batchId: rx1!.batchId, batchSequence: 2, batchTotal: 3, category: 'western-or-patent', status: 'signed' })
    expect(rx2!.items.map(i => i.catalogItemId)).toEqual(['medication-nitroglycerin'])
    expect(rx3).toMatchObject({ batchId: rx1!.batchId, batchSequence: 3, batchTotal: 3, category: 'external', status: 'signed' })
    expect(rx3!.items.map(i => i.catalogItemId)).toEqual([ref1.id, ref2.id])

    // Exactly 2 independent medication ChargeItems created (for rx1 and rx2; zero for rx3 external)
    const bill = billingCaseSchema.parse(await (await visit.runtime.app.request(
      `/api/his/v1/billing/cases/${visit.caseId}`,
      { headers: { cookie: visit.cashier } },
    )).json())
    const medCharges = bill.charges.filter(charge => charge.category === 'medication')
    expect(medCharges).toHaveLength(2)
    expect(medCharges.map(c => c.sourceReference).sort()).toEqual([
      `Prescription/${rx1!.id}`,
      `Prescription/${rx2!.id}`,
    ].sort())

    // Pharmacist cannot review/return external prescription
    const reviewExternal = await visit.runtime.app.request(`/api/his/v1/prescriptions/${rx3!.id}/actions/review`, {
      method: 'POST',
      headers: commandHeaders(visit.pharmacist),
      body: JSON.stringify({
        expectedVersions: {
          [visit.encounterRef]: visit.encounterVersion,
          ...Object.fromEntries(rx3!.items.map(item => [`MedicationRequest/${item.medicationRequestId}`, item.medicationRequestVersion])),
        },
        input: { expectedPrescriptionVersion: rx3!.version, note: '尝试审方外延处方' },
      }),
    })
    expect(reviewExternal.status).toBe(409)
    const returnExternal = await visit.runtime.app.request(`/api/his/v1/prescriptions/${rx3!.id}/actions/return`, {
      method: 'POST',
      headers: commandHeaders(visit.pharmacist),
      body: JSON.stringify({
        expectedVersions: {},
        input: { expectedPrescriptionVersion: rx3!.version, reason: '尝试退回外延处方' },
      }),
    })
    expect(returnExternal.status).toBe(409)
  }, 60_000)

  it('签发即开放收费与药房（诊中发药不移出医生接诊队列）、跨处方重复/药理冲突拦截、诊中退回阻断完诊、补开与部分撤回聚合完结', async () => {
    const visit = await setupVisit(['diagnosis-coronary-heart-disease', 'diagnosis-hypertension'])

    const saveAndIssue = async (
      expectedDraftVersion: number,
      items: Array<{
        catalogItemId: string
        doseText: string
        frequencyCode: string
        routeCode: string
        courseDays: number
        quantity: number
      }>,
    ) => {
      const saveRes = await visit.runtime.app.request(
        `/api/his/v1/encounters/${visit.encounterId}/prescription/draft`,
        {
          method: 'PUT',
          headers: commandHeaders(visit.doctor),
          body: JSON.stringify({
            expectedVersions: { [visit.encounterRef]: visit.encounterVersion },
            input: { expectedDraftVersion, items },
          }),
        },
      )
      if (saveRes.status !== 200) return { saveRes, issueRes: undefined }
      const saved = prescriptionDraftResponseSchema.parse(await saveRes.json()).data
      const issueRes = await visit.runtime.app.request(
        `/api/his/v1/encounters/${visit.encounterId}/prescription/actions/issue`,
        {
          method: 'POST',
          headers: commandHeaders(visit.doctor),
          body: JSON.stringify({
            expectedVersions: { [visit.encounterRef]: visit.encounterVersion },
            input: { expectedDraftVersion: saved.draftVersion },
          }),
        },
      )
      return { saveRes, issueRes }
    }

    // 1. Issue Rx-1 (amlodipine + perindopril [ACEI]) while Encounter is still in-progress
    const first = await saveAndIssue(0, [
      { catalogItemId: 'medication-amlodipine', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: 'medication-perindopril', doseText: '4 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
    ])
    expect(first.issueRes!.status, await first.issueRes!.clone().text()).toBe(200)
    const firstData = issuePrescriptionResponseSchema.parse(await first.issueRes!.json()).data
    const rx1 = firstData.prescriptions[0]!

    // 2. Sign-to-flow: IMMEDIATELY pay, review & dispense Rx-1 while Encounter is STILL in-progress!
    const billingQueueBeforeComplete = billingQueueSchema.parse(await (await visit.runtime.app.request(
      '/api/his/v1/billing/queue?category=medication&status=pending&pageSize=20',
      { headers: { cookie: visit.cashier } },
    )).json())
    const rx1Bill = billingQueueBeforeComplete.items.find(item => item.sourceReference === `Prescription/${rx1.id}`)
    expect(rx1Bill).toBeDefined()
    const payment1 = await payCharge(visit, rx1Bill!.chargeItemId, rx1Bill!.chargeVersion)
    expect(payment1.status).toBe('first-visit')
    const dispensed1 = await reviewAndDispense(visit, rx1.id)
    expect(dispensed1.status).toBe('completed')
    expect(dispensed1.scenarioStatus).toBe('active')

    // Case MUST stay in doctor active queue with status 'first-visit' while Encounter is in-progress!
    const doctorQueue = doctorQueueSchema.parse(await (await visit.runtime.app.request(
      '/api/his/v1/doctor/queue?view=active&pageSize=20',
      { headers: { cookie: visit.doctor } },
    )).json())
    expect(doctorQueue.items.some(item => item.caseId === visit.caseId)).toBe(true)
    const detailMidVisit = doctorCaseDetailSchema.parse(await (await visit.runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.caseId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    expect(detailMidVisit.status).toBe('first-visit')
    expect(detailMidVisit.medicationConclusion?.prescriptions).toHaveLength(1)
    expect(detailMidVisit.medicationConclusion?.prescriptions?.[0]).toMatchObject({ id: rx1.id, status: 'dispensed' })

    // 3. Cross-prescription safety checks against active Rx-1:
    // 3a. Same-draft duplicate still hard-blocked
    const singleDraftDup = await saveAndIssue(firstData.draftVersion, [
      { catalogItemId: 'medication-amlodipine', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 7, quantity: 7 },
      { catalogItemId: 'medication-amlodipine', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 7, quantity: 7 },
    ])
    expect(singleDraftDup.saveRes.status).toBe(409)

    // 3a2. Cross-prescription same-medication refill exceeding visit cumulative cap (aspirin: 14 already dispensed + 80 = 94 > 90) hard-blocked
    // First issue aspirin (14) on Rx-1 or check amlodipine cumulative cap:
    // amlodipine has maxDailyQuantity = 2, allowedCourseDays = 1..30 -> visit cap 60; Rx-1 already has 14, so adding 50 (<= 60 individually, 14 + 50 = 64 > 60) must be rejected
    const overCapRefill = await saveAndIssue(firstData.draftVersion, [
      { catalogItemId: 'medication-amlodipine', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 30, quantity: 50 },
    ])
    expect(overCapRefill.saveRes.status).toBe(409)
    expect(apiErrorSchema.parse(await overCapRefill.saveRes.json())).toMatchObject({
      error: { code: 'CATALOG_CONFLICT', reason: 'PRESCRIPTION_DOSAGE_NOT_ALLOWED' },
    })

    // 3b. Pharmacological exclusion across prescriptions: ACEI (perindopril in Rx-1) + ARB (valsartan in new draft) hard-blocked
    const arbConflict = await saveAndIssue(firstData.draftVersion, [
      { catalogItemId: 'medication-valsartan', doseText: '80 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
    ])
    expect(arbConflict.saveRes.status).toBe(409)
    expect(apiErrorSchema.parse(await arbConflict.saveRes.json())).toMatchObject({
      error: { code: 'CATALOG_CONFLICT', reason: 'PRESCRIPTION_COMBINATION_NOT_ALLOWED' },
    })

    // 3c. Mutual exclusion with no-medication while active Rx-1 exists
    const noMedBlocked = await visit.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        method: 'POST',
        headers: commandHeaders(visit.doctor),
        body: JSON.stringify({
          expectedVersions: { [visit.encounterRef]: visit.encounterVersion },
          input: { expectedDraftVersion: firstData.draftVersion },
        }),
      },
    )
    expect(noMedBlocked.status).toBe(409)

    // 3d. Cross-prescription same-medication refill within visit cumulative cap (amlodipine 14 + 7 = 21 <= 60) succeeds cleanly even after Rx-1 is dispensed
    const refillRes = await saveAndIssue(firstData.draftVersion, [
      { catalogItemId: 'medication-amlodipine', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 7, quantity: 7 },
    ])
    expect(refillRes.issueRes!.status, await refillRes.issueRes!.clone().text()).toBe(200)
    const refillData = issuePrescriptionResponseSchema.parse(await refillRes.issueRes!.json()).data
    const rxRefill = refillData.prescriptions[0]!
    expect(rxRefill.items[0]).toMatchObject({ catalogItemId: 'medication-amlodipine', quantity: 7 })
    // 撤回刚补开的未发药补量处方，验证单张独立撤回不影响已发药 Rx-1，随后继续原有 Rx-2 流程
    const withdrawRefill = await withdrawPrescription(visit, rxRefill)
    expect(withdrawRefill.status, await withdrawRefill.clone().text()).toBe(200)

    // 4. Follow-up Rx-2 (atorvastatin) succeeds independently without modifying Rx-1
    const second = await saveAndIssue(refillData.draftVersion, [
      { catalogItemId: 'medication-pci-atorvastatin', doseText: '20 mg', frequencyCode: 'QN', routeCode: 'PO', courseDays: 14, quantity: 14 },
    ])
    expect(second.issueRes!.status, await second.issueRes!.clone().text()).toBe(200)
    const secondData = issuePrescriptionResponseSchema.parse(await second.issueRes!.json()).data
    const rx2 = secondData.prescriptions[0]!

    // 5. Dual statin across active Rx-2 (atorvastatin) + rosuvastatin rejected
    const dualStatin = await saveAndIssue(secondData.draftVersion, [
      { catalogItemId: 'medication-rosuvastatin', doseText: '10 mg', frequencyCode: 'QN', routeCode: 'PO', courseDays: 14, quantity: 14 },
    ])
    expect(dualStatin.saveRes.status).toBe(409)
    expect(apiErrorSchema.parse(await dualStatin.saveRes.json())).toMatchObject({
      error: { code: 'CATALOG_CONFLICT', reason: 'PRESCRIPTION_COMBINATION_NOT_ALLOWED' },
    })

    // 6. Pharmacist returns Rx-2 during active visit -> blocks encounter.complete!
    const returnRes = await visit.runtime.app.request(`/api/his/v1/prescriptions/${rx2.id}/actions/return`, {
      method: 'POST',
      headers: commandHeaders(visit.pharmacist),
      body: JSON.stringify({
        expectedVersions: {},
        input: { expectedPrescriptionVersion: rx2.version, reason: '请核对他汀品种' },
      }),
    })
    expect(returnRes.status, await returnRes.clone().text()).toBe(200)

    // Even when an unrelated open ClinicalChangeset exists (note edited & discarded -> open with no pending groups),
    // the direct-API pharmacist return MUST still block encounter.complete!
    const openNoteEdit = await visit.runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(visit.doctor),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: visit.caseId,
          expectedRev: 0,
          edits: [{ groupKind: 'clinical-note', operations: [{ kind: 'set', fieldPath: 'clinicalNote.followUp', value: '1周后复诊' }] }],
        },
      }),
    })
    expect(openNoteEdit.status, await openNoteEdit.clone().text()).toBe(200)
    const discardNoteEdit = await visit.runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(visit.doctor),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: visit.caseId,
          expectedRev: 1,
          edits: [{ groupKind: 'clinical-note', action: 'discard-group' }],
        },
      }),
    })
    expect(discardNoteEdit.status, await discardNoteEdit.clone().text()).toBe(200)

    const previewWhileReturned = encounterCompletionPreviewSchema.parse(await (await visit.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/completion`,
      { headers: { cookie: visit.doctor } },
    )).json())
    expect(previewWhileReturned.canComplete).toBe(false)
    const completeWhileReturned = await visit.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: commandHeaders(visit.doctor),
        body: JSON.stringify({ expectedVersions: { [visit.encounterRef]: visit.encounterVersion }, input: {} }),
      },
    )
    expect(completeWhileReturned.status).toBe(409)

    // 7. Because Rx-2 is now returned (inactive), issuing replacement Rx-3 (rosuvastatin) passes cross-Rx statin check AND resolves return!
    const third = await saveAndIssue(secondData.draftVersion, [
      { catalogItemId: 'medication-rosuvastatin', doseText: '10 mg', frequencyCode: 'QN', routeCode: 'PO', courseDays: 14, quantity: 14 },
    ])
    expect(third.issueRes!.status, await third.issueRes!.clone().text()).toBe(200)
    const thirdData = issuePrescriptionResponseSchema.parse(await third.issueRes!.json()).data
    const rx3 = thirdData.prescriptions[0]!

    // Also issue Rx-4 (aspirin) and withdraw ONLY Rx-4 to verify partial withdrawal keeps Rx-1 and Rx-3 intact
    const fourth = await saveAndIssue(thirdData.draftVersion, [
      { catalogItemId: 'medication-pci-aspirin', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
    ])
    expect(fourth.issueRes!.status, await fourth.issueRes!.clone().text()).toBe(200)
    const rx4 = issuePrescriptionResponseSchema.parse(await fourth.issueRes!.json()).data.prescriptions[0]!
    const withdrawRx4 = await visit.runtime.app.request(`/api/his/v1/prescriptions/${rx4.id}/actions/withdraw`, {
      method: 'POST',
      headers: commandHeaders(visit.doctor),
      body: JSON.stringify({
        expectedVersions: Object.fromEntries(
          rx4.items.map(item => [`MedicationRequest/${item.medicationRequestId}`, item.medicationRequestVersion]),
        ),
        input: { expectedPrescriptionVersion: rx4.version },
      }),
    })
    expect(withdrawRx4.status, await withdrawRx4.clone().text()).toBe(200)
    withdrawPrescriptionResponseSchema.parse(await withdrawRx4.json())

    // 8. Complete Encounter now -> Rx-1 dispensed, Rx-3 signed (unpaid) -> encounter completes, case waits for Rx-3 payment/dispense
    const completeRes = await visit.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: commandHeaders(visit.doctor),
        body: JSON.stringify({ expectedVersions: { [visit.encounterRef]: visit.encounterVersion }, input: {} }),
      },
    )
    expect(completeRes.status, await completeRes.clone().text()).toBe(200)
    encounterCompletionResponseSchema.parse(await completeRes.json())

    const completedCase = doctorCompletedCaseDetailSchema.parse(await (await visit.runtime.app.request(
      `/api/his/v1/doctor/completed-cases/${visit.caseId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    expect(completedCase.medicationConclusion?.prescriptions?.map(rx => rx.id).sort()).toEqual([rx1.id, rx3.id].sort())
    expect(completedCase.medicationConclusion?.prescriptionHistory).toHaveLength(5)

    // 9. Pay Rx-3 -> case moves to awaiting-dispense; dispense Rx-3 -> case & scenario complete!
    const billAfterComplete = billingCaseSchema.parse(await (await visit.runtime.app.request(
      `/api/his/v1/billing/cases/${visit.caseId}`,
      { headers: { cookie: visit.cashier } },
    )).json())
    const rx3Charge = billAfterComplete.charges.find(c => c.sourceReference === `Prescription/${rx3.id}`)!
    const payment3 = await payCharge(visit, rx3Charge.chargeItemId, rx3Charge.chargeVersion)
    expect(payment3.status).toBe('awaiting-dispense')
    const dispensed3 = await reviewAndDispense(visit, rx3.id)
    expect(dispensed3.status).toBe('completed')

    const finalDetail = doctorCaseDetailSchema.parse(await (await visit.runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.caseId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    expect(finalDetail.status).toBe('completed')
    // No-medication still rejected on completed case
    const confirmNoneLater = await visit.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        method: 'POST',
        headers: commandHeaders(visit.doctor),
        body: JSON.stringify({
          expectedVersions: { [visit.encounterRef]: visit.encounterVersion },
          input: { expectedDraftVersion: 0 },
        }),
      },
    )
    expect([403, 409]).toContain(confirmNoneLater.status)
    void confirmNoMedicationResponseSchema
  }, 90_000)

  async function saveAndIssuePrescription(
    visit: Awaited<ReturnType<typeof setupVisit>>,
    expectedDraftVersion: number,
    items: Array<{
      catalogItemId: string
      doseText: string
      frequencyCode: string
      routeCode: string
      courseDays: number
      quantity: number
    }>,
  ) {
    const saveRes = await visit.runtime.app.request(`/api/his/v1/encounters/${visit.encounterId}/prescription/draft`, {
      method: 'PUT',
      headers: commandHeaders(visit.doctor),
      body: JSON.stringify({
        expectedVersions: { [visit.encounterRef]: visit.encounterVersion },
        input: { expectedDraftVersion, items },
      }),
    })
    expect(saveRes.status, await saveRes.clone().text()).toBe(200)
    const saved = prescriptionDraftResponseSchema.parse(await saveRes.json()).data
    const issueRes = await visit.runtime.app.request(`/api/his/v1/encounters/${visit.encounterId}/prescription/actions/issue`, {
      method: 'POST',
      headers: commandHeaders(visit.doctor),
      body: JSON.stringify({
        expectedVersions: { [visit.encounterRef]: visit.encounterVersion },
        input: { expectedDraftVersion: saved.draftVersion },
      }),
    })
    expect(issueRes.status, await issueRes.clone().text()).toBe(200)
    return issuePrescriptionResponseSchema.parse(await issueRes.json()).data
  }

  async function withdrawPrescription(
    visit: Awaited<ReturnType<typeof setupVisit>>,
    rx: {
      readonly id: string
      readonly version: number
      readonly items: ReadonlyArray<{ readonly medicationRequestId: string; readonly medicationRequestVersion: string }>
    },
  ) {
    return visit.runtime.app.request(`/api/his/v1/prescriptions/${rx.id}/actions/withdraw`, {
      method: 'POST',
      headers: commandHeaders(visit.doctor),
      body: JSON.stringify({
        expectedVersions: Object.fromEntries(
          rx.items.map(item => [`MedicationRequest/${item.medicationRequestId}`, item.medicationRequestVersion]),
        ),
        input: { expectedPrescriptionVersion: rx.version },
      }),
    })
  }

  it('6 味本院药按 5+1 自动拆方，完诊后各自缴费与发药独立闭环并收敛 ScenarioRun', async () => {
    const visitA = await setupVisit(['diagnosis-coronary-heart-disease', 'diagnosis-hypertension'])
    const sixLocal = [
      { catalogItemId: 'medication-pci-aspirin', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: 'medication-pci-clopidogrel', doseText: '75 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: 'medication-pci-atorvastatin', doseText: '20 mg', frequencyCode: 'QN', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: 'medication-metoprolol', doseText: '47.5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: 'medication-amlodipine', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: 'medication-nitroglycerin', doseText: '0.5 mg', frequencyCode: 'PRN', routeCode: 'SL', courseDays: 14, quantity: 1 },
    ]
    const [rxA1, rxA2] = (await saveAndIssuePrescription(visitA, 0, sixLocal)).prescriptions
    expect(rxA1!.items).toHaveLength(5)
    expect(rxA2!.items).toHaveLength(1)
    expect(rxA1).toMatchObject({ batchSequence: 1, batchTotal: 2, category: 'western-or-patent' })
    expect(rxA2).toMatchObject({ batchId: rxA1!.batchId, batchSequence: 2, batchTotal: 2, category: 'western-or-patent' })

    const completeARes = await visitA.runtime.app.request(`/api/his/v1/encounters/${visitA.encounterId}/actions/complete`, {
      method: 'POST',
      headers: commandHeaders(visitA.doctor),
      body: JSON.stringify({ expectedVersions: { [visitA.encounterRef]: visitA.encounterVersion }, input: {} }),
    })
    expect(completeARes.status, await completeARes.clone().text()).toBe(200)
    encounterCompletionResponseSchema.parse(await completeARes.json())
    const billA = billingCaseSchema.parse(await (await visitA.runtime.app.request(
      `/api/his/v1/billing/cases/${visitA.caseId}`,
      { headers: { cookie: visitA.cashier } },
    )).json())
    const chargeA1 = billA.charges.find(c => c.sourceReference === `Prescription/${rxA1!.id}`)!
    const chargeA2 = billA.charges.find(c => c.sourceReference === `Prescription/${rxA2!.id}`)!
    expect(chargeA1.descriptionZh).toContain(rxA1!.number)
    expect(chargeA1.descriptionZh).toContain('1/2')
    expect(chargeA2.descriptionZh).toContain(rxA2!.number)
    expect(chargeA2.descriptionZh).toContain('2/2')

    await payCharge(visitA, chargeA1.chargeItemId, chargeA1.chargeVersion)
    const dispenseA1 = await reviewAndDispense(visitA, rxA1!.id)
    expect(dispenseA1.scenarioStatus).toBe('active')

    await payCharge(visitA, chargeA2.chargeItemId, chargeA2.chargeVersion)
    const dispenseA2 = await reviewAndDispense(visitA, rxA2!.id)
    expect(dispenseA2.status).toBe('completed')
    expect(dispenseA2.scenarioStatus).toBe('completed')
  }, 60_000)

  it('3 味本院 + 2 味国家参考外延药同草稿混开仅本院进收费与药房队列，外延处方不阻塞 ScenarioRun 收口', async () => {
    const visitB = await setupVisit(['diagnosis-coronary-heart-disease', 'diagnosis-hypertension'])
    const ref1 = syntheticNhsaMedicationProductSnapshot[0]!
    const ref2 = syntheticNhsaMedicationProductSnapshot[1]!
    const mixedItems = [
      { catalogItemId: 'medication-pci-aspirin', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: ref1.id, doseText: ref1.strength, frequencyCode: 'QD', routeCode: 'PO', courseDays: 7, quantity: 1 },
      { catalogItemId: 'medication-pci-clopidogrel', doseText: '75 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { catalogItemId: ref2.id, doseText: ref2.strength, frequencyCode: 'BID', routeCode: 'PO', courseDays: 5, quantity: 1 },
      { catalogItemId: 'medication-pci-atorvastatin', doseText: '20 mg', frequencyCode: 'QN', routeCode: 'PO', courseDays: 14, quantity: 14 },
    ]
    const [rxBLocal, rxBExternal] = (await saveAndIssuePrescription(visitB, 0, mixedItems)).prescriptions
    expect(rxBLocal).toMatchObject({ category: 'western-or-patent', batchSequence: 1, batchTotal: 2 })
    expect(rxBLocal!.items).toHaveLength(3)
    expect(rxBExternal).toMatchObject({ category: 'external', batchSequence: 2, batchTotal: 2 })
    expect(rxBExternal!.items).toHaveLength(2)

    const billB = billingCaseSchema.parse(await (await visitB.runtime.app.request(
      `/api/his/v1/billing/cases/${visitB.caseId}`,
      { headers: { cookie: visitB.cashier } },
    )).json())
    const medChargesB = billB.charges.filter(c => c.category === 'medication')
    expect(medChargesB).toHaveLength(1)
    expect(medChargesB[0]!.sourceReference).toBe(`Prescription/${rxBLocal!.id}`)

    await payCharge(visitB, medChargesB[0]!.chargeItemId, medChargesB[0]!.chargeVersion)
    const pharmacyQueueB = pharmacyQueueSchema.parse(await (await visitB.runtime.app.request(
      '/api/his/v1/pharmacy/queue?status=pending&pageSize=20',
      { headers: { cookie: visitB.pharmacist } },
    )).json())
    expect(pharmacyQueueB.items.filter(item => item.caseId === visitB.caseId).map(item => item.prescriptionId)).toEqual([rxBLocal!.id])
    expect(pharmacyQueueB.items.find(item => item.prescriptionId === rxBLocal!.id)).toMatchObject({
      batchId: rxBLocal!.batchId,
      batchSequence: 1,
      batchTotal: 2,
    })

    const completeBRes = await visitB.runtime.app.request(`/api/his/v1/encounters/${visitB.encounterId}/actions/complete`, {
      method: 'POST',
      headers: commandHeaders(visitB.doctor),
      body: JSON.stringify({ expectedVersions: { [visitB.encounterRef]: visitB.encounterVersion }, input: {} }),
    })
    expect(completeBRes.status, await completeBRes.clone().text()).toBe(200)
    encounterCompletionResponseSchema.parse(await completeBRes.json())
    const dispenseB = await reviewAndDispense(visitB, rxBLocal!.id)
    expect(dispenseB.status).toBe('completed')
    expect(dispenseB.scenarioStatus).toBe('completed')
  }, 60_000)

  it('签发即开放病例级医保结算多张处方，撤销医保后允许单张撤回未发药处方并由剩余处方推进 ScenarioRun 收口', async () => {
    const visit = await setupVisit(['diagnosis-coronary-heart-disease', 'diagnosis-hypertension'])
    const first = await saveAndIssuePrescription(visit, 0, [{
      catalogItemId: 'medication-pci-aspirin', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14,
    }])
    const second = await saveAndIssuePrescription(visit, first.draftVersion, [{
      catalogItemId: 'medication-pci-atorvastatin', doseText: '20 mg', frequencyCode: 'QN', routeCode: 'PO', courseDays: 14, quantity: 14,
    }])
    const rx1 = first.prescriptions[0]!
    const rx2 = second.prescriptions[0]!

    // 诊中未完诊即允许病例级门诊医保打包试算与确认覆盖两张本院处方
    const insurancePath = `/api/his/v1/insurance/outpatient/${visit.caseId}`
    const previewRes = await visit.runtime.app.request(`${insurancePath}/preview`, {
      method: 'POST',
      headers: commandHeaders(visit.cashier),
      body: JSON.stringify({ expectedVersions: {}, input: { planCode: 'employee-v1' } }),
    })
    expect(previewRes.status, await previewRes.clone().text()).toBe(200)
    const preview = insurancePreviewResponseSchema.parse(await previewRes.json()).data
    const billBefore = billingCaseSchema.parse(await (await visit.runtime.app.request(
      `/api/his/v1/billing/cases/${visit.caseId}`,
      { headers: { cookie: visit.cashier } },
    )).json())
    const rx1Charge = billBefore.charges.find(c => c.sourceReference === `Prescription/${rx1.id}`)!
    const rx2Charge = billBefore.charges.find(c => c.sourceReference === `Prescription/${rx2.id}`)!
    expect(preview.settlement.allocations.map(a => a.reference)).toEqual(
      expect.arrayContaining([`ChargeItem/${rx1Charge.chargeItemId}`, `ChargeItem/${rx2Charge.chargeItemId}`]),
    )

    const confirmInsRes = await visit.runtime.app.request(`${insurancePath}/confirm`, {
      method: 'POST',
      headers: commandHeaders(visit.cashier),
      body: JSON.stringify({
        expectedVersions: {},
        input: { previewId: preview.previewId, commitToken: preview.commitToken },
      }),
    })
    expect(confirmInsRes.status, await confirmInsRes.clone().text()).toBe(200)
    const settled = insuranceResponseSchema.parse(await confirmInsRes.json()).data
    expect(settled.active).toBeTruthy()

    // 有效医保结算期间撤回 Rx-2 被拦截
    const withdrawBlocked = await withdrawPrescription(visit, rx2)
    expect(withdrawBlocked.status).toBe(409)
    apiErrorSchema.parse(await withdrawBlocked.json())

    // 撤销病例级医保结算后，允许独立撤回未发药的 Rx-2，保留 Rx-1
    const cancelInsRes = await visit.runtime.app.request(`${insurancePath}/cancel`, {
      method: 'POST',
      headers: commandHeaders(visit.cashier),
      body: JSON.stringify({
        expectedVersions: {},
        input: { settlementId: settled.active!.id, expectedBalanceVersion: settled.balance.version },
      }),
    })
    expect(cancelInsRes.status, await cancelInsRes.clone().text()).toBe(200)
    insuranceResponseSchema.parse(await cancelInsRes.json())

    const detailAfterCancel = doctorCaseDetailSchema.parse(await (await visit.runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.caseId}`,
      { headers: { cookie: visit.doctor } },
    )).json())
    const rx2Latest = detailAfterCancel.medicationConclusion!.prescriptions!.find(rx => rx.id === rx2.id)!

    const withdrawRx2 = await withdrawPrescription(visit, rx2Latest)
    expect(withdrawRx2.status, await withdrawRx2.clone().text()).toBe(200)
    withdrawPrescriptionResponseSchema.parse(await withdrawRx2.json())

    // 完诊并仅对剩余有效的 Rx-1 完成缴费与发药 → ScenarioRun 顺利收口为 completed
    const completeRes = await visit.runtime.app.request(`/api/his/v1/encounters/${visit.encounterId}/actions/complete`, {
      method: 'POST',
      headers: commandHeaders(visit.doctor),
      body: JSON.stringify({ expectedVersions: { [visit.encounterRef]: visit.encounterVersion }, input: {} }),
    })
    expect(completeRes.status, await completeRes.clone().text()).toBe(200)
    encounterCompletionResponseSchema.parse(await completeRes.json())

    const billAfterWithdraw = billingCaseSchema.parse(await (await visit.runtime.app.request(
      `/api/his/v1/billing/cases/${visit.caseId}`,
      { headers: { cookie: visit.cashier } },
    )).json())
    const rx1LatestCharge = billAfterWithdraw.charges.find(c => c.sourceReference === `Prescription/${rx1.id}`)!
    await payCharge(visit, rx1LatestCharge.chargeItemId, rx1LatestCharge.chargeVersion)
    const finalDispense = await reviewAndDispense(visit, rx1.id)
    expect(finalDispense.status).toBe('completed')
    expect(finalDispense.scenarioStatus).toBe('completed')
  }, 90_000)
})
