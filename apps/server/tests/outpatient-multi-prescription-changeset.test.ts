import { randomUUID } from 'node:crypto'
import {
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  proposeClinicalChangesetResponseSchema,
  readClinicalChangesetResponseSchema,
  recoverClinicalChangesetResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import {
  apiErrorSchema,
  billingCaseSchema,
  createPatientResponseSchema,
  directIntakeResponseSchema,
  dispenseResponseSchema,
  encounterCompletionPreviewSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  pharmacyQueueSchema,
  prescriptionReviewResponseSchema,
  registrationCatalogSchema,
} from '@clinmesh/contracts/his'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_ENABLED_MODULE_IDS } from '../src/kernel/index.ts'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/index.ts'
import { syntheticNhsaMedicationProductSnapshot } from '../src/modules/hospital-catalog/index.ts'
import { commandHeaders, signIn, structuredClinicalDocument } from './fixtures/outpatient-workflow-http-helpers.ts'
import { FAST_TEST_PASSWORD_HASHER, createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const PASSWORD = 'ClinMesh-MultiRx-Changeset-Aa1!'
const runtimes: Array<Awaited<ReturnType<typeof createTestClinMeshRuntime>>> = []

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    await runtime.close()
  }
})

const SIX_LOCAL_ITEMS = [
  { rowId: 'rx-1', catalogItemId: 'medication-pci-aspirin', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14, courseDays: 14 },
  { rowId: 'rx-2', catalogItemId: 'medication-pci-clopidogrel', doseText: '75 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14, courseDays: 14 },
  { rowId: 'rx-3', catalogItemId: 'medication-pci-atorvastatin', doseText: '20 mg', frequencyCode: 'QN', routeCode: 'PO', quantity: 14, courseDays: 14 },
  { rowId: 'rx-4', catalogItemId: 'medication-metoprolol', doseText: '47.5 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14, courseDays: 14 },
  { rowId: 'rx-5', catalogItemId: 'medication-amlodipine', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14, courseDays: 14 },
  { rowId: 'rx-6', catalogItemId: 'medication-nitroglycerin', doseText: '0.5 mg', frequencyCode: 'PRN', routeCode: 'SL', quantity: 1, courseDays: 14 },
] as const

async function setup() {
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost',
    authSecret: 'multi-rx-changeset-secret-at-least-thirty-two-chars',
    cursorSecret: 'multi-rx-cursor-secret-at-least-thirty-two-chars',
    databasePath: ':memory:',
    demoPassword: PASSWORD,
    enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
    migrationMode: 'apply',
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    skipStartupExamVerification: true,
    trustedOrigins: ['http://localhost'],
  })
  runtimes.push(runtime)

  const admin = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
  const cashier = await signIn(runtime, 'cashier@demo.clinmesh.local', PASSWORD)
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local', PASSWORD)
  const pharmacist = await signIn(runtime, 'pharmacist@demo.clinmesh.local', PASSWORD)
  const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local', PASSWORD)

  const adminHeaders = new Headers({
    cookie: admin,
    origin: 'http://localhost',
    'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
  })
  const agentClient = await runtime.identity.createAgentClient(
    adminHeaders,
    { name: `multi-rx-agent-${randomUUID().slice(0, 8)}` },
    randomUUID(),
  )
  const agentGrant = await runtime.identity.createAgentGrant(
    adminHeaders,
    {
      agentClientId: agentClient.agentClientId,
      operationIds: ['clinical-changeset.propose'],
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      purpose: 'assist',
      ttlSeconds: 3_600,
    },
    randomUUID(),
  )

  const post = async (cookie: string, path: string, input: unknown, expectedVersions = {}, key = randomUUID()) => (
    runtime.app.request(path, {
      method: 'POST',
      headers: commandHeaders(cookie, key),
      body: JSON.stringify(path.includes('/clinical-changesets') ? { input } : { input, expectedVersions }),
    })
  )

  const postAsAgent = async (path: string, input: unknown, key = randomUUID()) => (
    runtime.app.request(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': key,
        origin: 'http://localhost',
      },
      body: JSON.stringify({ input }),
    })
  )

  const patientRes = await post(registrar, '/api/his/v1/patients', {
    birthDate: '1970-05-12',
    gender: 'male',
    identifier: `MRX-CS-${randomUUID()}`,
    name: '多张处方变更集合成患者',
  })
  expect(patientRes.status, await patientRes.clone().text()).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient

  const catalogRes = await runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: registrar } })
  const catalog = registrationCatalogSchema.parse(await catalogRes.json())
  const intakeRes = await post(doctor, '/api/his/v1/outpatient/cases/actions/direct-intake', {
    departmentId: catalog.departments[0]!.id,
    locationId: catalog.locations[0]!.id,
    patientId: patient.id,
    visitDate: catalog.virtualDate,
    visitTypeId: catalog.visitTypes[0]!.id,
    intakeSource: 'direct-intake',
    initialStatus: 'first-visit',
  }, { [`Patient/${patient.id}`]: patient.versionId })
  expect(intakeRes.status, await intakeRes.clone().text()).toBe(200)
  const encounter = directIntakeResponseSchema.parse(await intakeRes.json()).data

  const read = async () => {
    const res = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encounter.caseId}`,
      { headers: { cookie: doctor } },
    )
    expect(res.status, await res.clone().text()).toBe(200)
    return readClinicalChangesetResponseSchema.parse(await res.json()).changeset!
  }

  const edit = async (expectedRev: number, edits: unknown[]) => {
    const res = await post(doctor, '/api/his/v1/clinical-changesets/actions/edit', {
      subjectKind: 'outpatient',
      subjectId: encounter.caseId,
      expectedRev,
      edits,
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return editClinicalChangesetResponseSchema.parse(await res.json()).data.changeset
  }

  const preview = async (expectedRev: number, selectedGroupIds: string[]) => {
    const res = await post(doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', {
      subjectKind: 'outpatient',
      subjectId: encounter.caseId,
      expectedRev,
      selectedGroupIds,
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return previewClinicalChangesetSignResponseSchema.parse(await res.json())
  }

  const sign = async (expectedRev: number, selectedGroupIds: string[]) => {
    const previewResult = await preview(expectedRev, selectedGroupIds)
    const res = await post(doctor, '/api/his/v1/clinical-changesets/actions/sign', {
      subjectKind: 'outpatient',
      subjectId: encounter.caseId,
      expectedRev: previewResult.rev,
      selectedGroupIds,
      previewDigest: previewResult.payloadDigest,
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return {
      preview: previewResult,
      signed: signClinicalChangesetResponseSchema.parse(await res.json()).data,
    }
  }

  // 先签署病历与冠心病 + 高血压诊断，满足处方前置条件
  const noteFields = {
    chiefComplaint: structuredClinicalDocument.chiefComplaint,
    presentIllness: structuredClinicalDocument.historyOfPresentIllness,
    pastHistory: '高血压病史 5 年',
    allergyHistory: '无药物过敏史',
    familyHistory: '无特殊',
    physicalExamination: structuredClinicalDocument.physicalExamination,
    assessment: '冠心病合并高血压',
    disposition: '规范药物二级预防',
    followUp: '2 周后门诊复诊',
  }
  const baseDraft = await edit(0, [
    {
      groupKind: 'clinical-note',
      operations: Object.entries(noteFields).map(([field, value]) => ({
        kind: 'set',
        fieldPath: `clinicalNote.${field}`,
        value,
      })),
    },
    {
      groupKind: 'diagnosis-set',
      operations: [
        { kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1', value: { catalogItemId: 'diagnosis-coronary-heart-disease', role: 'primary' } },
        { kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-2', value: { catalogItemId: 'diagnosis-hypertension', role: 'secondary' } },
      ],
    },
  ])
  await sign(baseDraft.rev, baseDraft.groups.map(group => group.groupId))

  return { runtime, cashier, doctor, pharmacist, encounter, post, postAsAgent, read, edit, preview, sign }
}

describe('ClinicalChangeset 门诊多张处方预演拆方摘要与 1→N 提交裂变', () => {
  it('6 味本院药预演输出 5+1 拆方摘要，正式签批同事务将原草稿组裂变为 2 条 1:1 committed 处方组', async () => {
    const s = await setup()
    const current = await s.read()
    const drafted = await s.edit(current.rev, [{
      groupKind: 'prescription-sheet',
      operations: SIX_LOCAL_ITEMS.map(({ rowId, ...value }) => ({
        kind: 'upsert-row',
        fieldPath: 'prescription.items',
        rowId,
        value,
      })),
    }])
    const sourceGroup = drafted.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')!

    const previewResult = await s.preview(drafted.rev, [sourceGroup.groupId])
    expect(previewResult.canSign).toBe(true)
    expect(previewResult.requiresSummaryConfirmation).toBe(true)
    const previewGroup = previewResult.groups[0]!
    expect(previewGroup.prescriptionSplit).toEqual({
      totalItemCount: 6,
      prescriptionCount: 2,
      localPrescriptionCount: 2,
      externalPrescriptionCount: 0,
      buckets: [
        {
          category: 'western-or-patent',
          batchSequence: 1,
          batchTotal: 2,
          itemCount: 5,
          rowIds: ['rx-1', 'rx-2', 'rx-3', 'rx-4', 'rx-5'],
          catalogItemIds: SIX_LOCAL_ITEMS.slice(0, 5).map(item => item.catalogItemId),
        },
        {
          category: 'western-or-patent',
          batchSequence: 2,
          batchTotal: 2,
          itemCount: 1,
          rowIds: ['rx-6'],
          catalogItemIds: ['medication-nitroglycerin'],
        },
      ],
    })

    const signRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      expectedRev: previewResult.rev,
      selectedGroupIds: [sourceGroup.groupId],
      previewDigest: previewResult.payloadDigest,
    })
    expect(signRes.status, await signRes.clone().text()).toBe(200)
    const signed = signClinicalChangesetResponseSchema.parse(await signRes.json()).data

    expect(signed.outcome).toBe('committed')
    expect(signed.groups).toHaveLength(2)
    expect(signed.groups.every(group => group.status === 'committed')).toBe(true)

    const after = await s.read()
    const skippedSource = after.groups.find(group => group.groupId === sourceGroup.groupId)!
    expect(skippedSource.status).toBe('skipped')
    expect(skippedSource.supersededByGroupId).toBe(signed.groups[0]!.groupId)

    const committedRxGroups = after.groups.filter(
      group => group.groupKind === 'prescription-sheet' && group.status === 'committed',
    )
    expect(committedRxGroups).toHaveLength(2)
    const [g1, g2] = committedRxGroups
    expect((g1!.payload.items as Array<{ rowId: string }>).map(item => item.rowId)).toEqual(['rx-1', 'rx-2', 'rx-3', 'rx-4', 'rx-5'])
    expect((g2!.payload.items as Array<{ rowId: string }>).map(item => item.rowId)).toEqual(['rx-6'])
    expect(g1!.prescriptionMeta).toMatchObject({
      category: 'western-or-patent',
      batchSequence: 1,
      batchTotal: 2,
    })
    expect(g2!.prescriptionMeta).toMatchObject({
      category: 'western-or-patent',
      batchId: g1!.prescriptionMeta!.batchId,
      batchSequence: 2,
      batchTotal: 2,
    })
    expect(g1!.prescriptionMeta!.prescriptionId).not.toBe(g2!.prescriptionMeta!.prescriptionId)
  })

  it('本院 3 味 + 外延 2 味混开预演与裂变精确区分来源与批次元数据', async () => {
    const s = await setup()
    const ref1 = syntheticNhsaMedicationProductSnapshot[0]!
    const ref2 = syntheticNhsaMedicationProductSnapshot[1]!
    const current = await s.read()
    const drafted = await s.edit(current.rev, [{
      groupKind: 'prescription-sheet',
      operations: [
        { kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'ext-1', value: { catalogItemId: ref1.id, doseText: ref1.strength, frequencyCode: 'QD', routeCode: 'PO', quantity: 1, courseDays: 7 } },
        { kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'loc-1', value: { catalogItemId: 'medication-pci-aspirin', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14, courseDays: 14 } },
        { kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'loc-2', value: { catalogItemId: 'medication-pci-clopidogrel', doseText: '75 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14, courseDays: 14 } },
        { kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'ext-2', value: { catalogItemId: ref2.id, doseText: ref2.strength, frequencyCode: 'BID', routeCode: 'PO', quantity: 1, courseDays: 5 } },
        { kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'loc-3', value: { catalogItemId: 'medication-pci-atorvastatin', doseText: '20 mg', frequencyCode: 'QN', routeCode: 'PO', quantity: 14, courseDays: 14 } },
      ],
    }])
    const sourceGroup = drafted.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')!
    const { preview, signed } = await s.sign(drafted.rev, [sourceGroup.groupId])

    expect(preview.groups[0]!.prescriptionSplit).toEqual({
      totalItemCount: 5,
      prescriptionCount: 2,
      localPrescriptionCount: 1,
      externalPrescriptionCount: 1,
      buckets: [
        {
          category: 'western-or-patent',
          batchSequence: 1,
          batchTotal: 2,
          itemCount: 3,
          rowIds: ['loc-1', 'loc-2', 'loc-3'],
          catalogItemIds: ['medication-pci-aspirin', 'medication-pci-clopidogrel', 'medication-pci-atorvastatin'],
        },
        {
          category: 'external',
          batchSequence: 2,
          batchTotal: 2,
          itemCount: 2,
          rowIds: ['ext-1', 'ext-2'],
          catalogItemIds: [ref1.id, ref2.id],
        },
      ],
    })
    expect(signed.groups).toHaveLength(2)

    const committed = (await s.read()).groups.filter(
      group => group.groupKind === 'prescription-sheet' && group.status === 'committed',
    )
    expect(committed).toHaveLength(2)
    expect(committed[0]!.prescriptionMeta).toMatchObject({ category: 'western-or-patent', batchSequence: 1, batchTotal: 2 })
    expect(committed[1]!.prescriptionMeta).toMatchObject({ category: 'external', batchSequence: 2, batchTotal: 2 })
    expect((committed[1]!.payload.items as Array<{ rowId: string }>).map(item => item.rowId)).toEqual(['ext-1', 'ext-2'])
  })

  it('Rx-1 诊中已缴费发药且仅退回 Rx-2 时精准命中 G_2；回填重签触发跨 Rx-1 重复与药理互斥安全联检并在修改后仅结算 G_2', async () => {
    const s = await setup()
    const current = await s.read()
    const sixWithAcei = [
      ...SIX_LOCAL_ITEMS.slice(0, 4),
      { rowId: 'rx-5', catalogItemId: 'medication-perindopril', doseText: '4 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14, courseDays: 14 },
      SIX_LOCAL_ITEMS[5],
    ]
    const drafted = await s.edit(current.rev, [{
      groupKind: 'prescription-sheet',
      operations: sixWithAcei.map(({ rowId, ...value }) => ({
        kind: 'upsert-row',
        fieldPath: 'prescription.items',
        rowId,
        value,
      })),
    }])
    const sourceGroup = drafted.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')!
    await s.sign(drafted.rev, [sourceGroup.groupId])

    const afterSign = await s.read()
    const [g1, g2] = afterSign.groups.filter(
      group => group.groupKind === 'prescription-sheet' && group.status === 'committed',
    )
    const rx1Id = g1!.prescriptionMeta!.prescriptionId
    const rx2Id = g2!.prescriptionMeta!.prescriptionId

    // 签发即流转：诊中未完诊先对 Rx-1 完成缴费与审方发药
    const bill = billingCaseSchema.parse(await (await s.runtime.app.request(
      `/api/his/v1/billing/cases/${s.encounter.caseId}`,
      { headers: { cookie: s.cashier } },
    )).json())
    const rx1Charge = bill.charges.find(c => c.sourceReference === `Prescription/${rx1Id}`)!
    const payPreviewRes = await s.post(s.cashier, '/api/his/v1/payments/actions/preview', {
      caseId: s.encounter.caseId,
      category: 'medication',
      chargeItemId: rx1Charge.chargeItemId,
      simulatorRule: 'success',
    }, { [`ChargeItem/${rx1Charge.chargeItemId}`]: String(rx1Charge.chargeVersion) })
    expect(payPreviewRes.status, await payPreviewRes.clone().text()).toBe(200)
    const payPreview = paymentPreviewResponseSchema.parse(await payPreviewRes.json()).data
    const payConfirmRes = await s.post(s.cashier, `/api/his/v1/payments/${payPreview.previewId}/actions/confirm`, {
      commitToken: payPreview.commitToken,
    }, { [`ChargeItem/${payPreview.chargeItemId}`]: String(payPreview.chargeVersion) })
    expect(payConfirmRes.status, await payConfirmRes.clone().text()).toBe(200)
    paymentResponseSchema.parse(await payConfirmRes.json())

    const pendingQueue = pharmacyQueueSchema.parse(await (await s.runtime.app.request(
      '/api/his/v1/pharmacy/queue?status=pending&pageSize=20',
      { headers: { cookie: s.pharmacist } },
    )).json())
    const rx1Queue = pendingQueue.items.find(item => item.prescriptionId === rx1Id)!
    const rx1ReviewRes = await s.post(s.pharmacist, `/api/his/v1/prescriptions/${rx1Id}/actions/review`, {
      expectedPrescriptionVersion: rx1Queue.prescriptionVersion,
      note: '诊中审发 Rx-1',
    }, {
      [`Encounter/${rx1Queue.encounterId}`]: rx1Queue.encounterVersion,
      ...Object.fromEntries(rx1Queue.medications.map(m => [`MedicationRequest/${m.medicationRequestId}`, m.medicationRequestVersion])),
    })
    expect(rx1ReviewRes.status, await rx1ReviewRes.clone().text()).toBe(200)
    const rx1Reviewed = prescriptionReviewResponseSchema.parse(await rx1ReviewRes.json()).data

    const readyQueue = pharmacyQueueSchema.parse(await (await s.runtime.app.request(
      '/api/his/v1/pharmacy/queue?status=pending&pageSize=20',
      { headers: { cookie: s.pharmacist } },
    )).json())
    const rx1Ready = readyQueue.items.find(item => item.prescriptionId === rx1Id)!
    const rx1DispenseRes = await s.post(s.pharmacist, `/api/his/v1/prescriptions/${rx1Id}/actions/dispense`, {
      expectedPrescriptionVersion: rx1Reviewed.prescriptionVersion,
      lotSelections: rx1Ready.medications.map(m => ({
        expectedVersion: m.lots[0]!.version,
        lotId: m.lots[0]!.id,
        quantity: m.remainingQuantity,
      })),
    }, {
      [`Encounter/${rx1Ready.encounterId}`]: rx1Ready.encounterVersion,
      ...Object.fromEntries(rx1Ready.medications.map(m => [`MedicationRequest/${m.medicationRequestId}`, m.medicationRequestVersion])),
    })
    expect(rx1DispenseRes.status, await rx1DispenseRes.clone().text()).toBe(200)
    dispenseResponseSchema.parse(await rx1DispenseRes.json())

    // 药师仅退回未发药的 Rx-2
    const retRes = await s.post(s.pharmacist, `/api/his/v1/prescriptions/${rx2Id}/actions/return`, {
      expectedPrescriptionVersion: 1,
      reason: '硝酸甘油用法需复核',
    })
    expect(retRes.status, await retRes.clone().text()).toBe(200)

    const afterReturn = await s.read()
    expect(afterReturn.status).toBe('attention-required')
    expect(afterReturn.attentionReason).toBe('downstream-returned')
    expect(afterReturn.groups.find(group => group.groupId === g1!.groupId)).toMatchObject({
      downstreamStatus: null,
      returnResolution: null,
    })
    expect(afterReturn.groups.find(group => group.groupId === g2!.groupId)).toMatchObject({
      downstreamStatus: 'returned',
      downstreamReason: '硝酸甘油用法需复核',
      returnResolution: null,
    })

    // 未处理 Rx-2 退回时完诊门禁阻断
    const completionBlocked = encounterCompletionPreviewSchema.parse(await (await s.runtime.app.request(
      `/api/his/v1/encounters/${s.encounter.encounterId}/completion`,
      { headers: { cookie: s.doctor } },
    )).json())
    expect(completionBlocked.items).toContainEqual(expect.objectContaining({
      code: 'medication-conclusion-recorded',
      status: 'incomplete',
    }))

    // 医生点击修改后重签：
    // 1）写入与已发药 Rx-1 同品规的阿司匹林（未超上限：14 + 7 = 21 <= 90）→ 静态预检与签批预演均给出黄牌警示（允许确认补量）
    // 2）叠加与 Rx-1 培哚普利（ACEI）互斥的缬沙坦（ARB）及超累计上限的阿司匹林（14 + 80 = 94 > 90）→ 均硬拦截
    const refillDraft = await s.edit(afterReturn.rev, [{
      groupKind: 'prescription-sheet',
      returnSource: { changesetId: afterReturn.changesetId, groupId: g2!.groupId, downstreamStatusSeq: 1 },
      operations: [
        {
          kind: 'upsert-row',
          fieldPath: 'prescription.items',
          rowId: 'refill-from-rx1',
          value: {
            catalogItemId: 'medication-pci-aspirin',
            doseText: '100 mg',
            frequencyCode: 'QD',
            routeCode: 'PO',
            quantity: 7,
            courseDays: 7,
          },
        },
      ],
    }])
    const replacementDraft = refillDraft.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')!

    // 同品规未超上限预演：status='warning'、canSign=true、精准定位到行并给出累计数量提示
    const refillPreview = await s.preview(refillDraft.rev, [replacementDraft.groupId])
    expect(refillPreview.canSign).toBe(true)
    expect(refillPreview.groups[0]!.status).toBe('warning')
    expect(refillPreview.groups[0]!.issues).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'PRESCRIPTION_SAME_MEDICATION_REFILL',
      fieldPath: 'prescription.items[refill-from-rx1]',
      overridable: false,
    }))

    // 静态预检（propose）：不同品规他汀（瑞舒伐他汀 vs 已发药 Rx-1 阿托伐他汀）仍命中药理互斥红线
    const proposeRes = await s.postAsAgent('/api/his/v1/clinical-changesets/actions/propose', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      expectedRev: refillDraft.rev,
      turnId: 'turn-cross-rx-precheck',
      proposals: [{
        groupId: replacementDraft.groupId,
        groupKind: 'prescription-sheet',
        entries: [{
          fieldPath: 'prescription.items',
          operation: 'list-add',
          rowId: 'agent-dual-statin',
          value: {
            catalogItemId: 'medication-rosuvastatin',
            doseText: '10 mg',
            frequencyCode: 'QN',
            routeCode: 'PO',
            quantity: 14,
            courseDays: 14,
          },
          rationale: '测试跨方双他汀互斥静态预检',
          sourceReferences: [],
        }],
      }],
    })
    expect(proposeRes.status, await proposeRes.clone().text()).toBe(200)
    const proposed = proposeClinicalChangesetResponseSchema.parse(await proposeRes.json()).data
    const precheck = proposed.precheckByGroup[replacementDraft.groupId]!
    expect(precheck.status).toBe('blocked')
    expect(precheck.issues.some(issue => issue.code === 'MEDICATION_CLASS_DUPLICATION')).toBe(true)

    // 同品规累计超上限（14 + 80 = 94 > 90）→ 预演硬拦截 PRESCRIPTION_DOSAGE_NOT_ALLOWED
    const overCapDraft = await s.edit(proposed.changeset.rev, [{
      groupId: replacementDraft.groupId,
      groupKind: 'prescription-sheet',
      operations: [
        {
          kind: 'upsert-row',
          fieldPath: 'prescription.items',
          rowId: 'refill-from-rx1',
          value: {
            catalogItemId: 'medication-pci-aspirin',
            doseText: '100 mg',
            frequencyCode: 'QD',
            routeCode: 'PO',
            quantity: 80,
            courseDays: 30,
          },
        },
      ],
    }])
    const overCapPreview = await s.preview(overCapDraft.rev, [replacementDraft.groupId])
    expect(overCapPreview.canSign).toBe(false)
    expect(overCapPreview.groups[0]!.issues).toContainEqual(expect.objectContaining({
      severity: 'hard-block',
      code: 'PRESCRIPTION_DOSAGE_NOT_ALLOWED',
      fieldPath: 'prescription.items[refill-from-rx1]',
    }))

    // 跨 Rx-1 培哚普利（ACEI）+ 缬沙坦（ARB）互斥 → 预演硬拦截 PRESCRIPTION_COMBINATION_NOT_ALLOWED
    const exclOnlyDraft = await s.edit(overCapDraft.rev, [{
      groupId: replacementDraft.groupId,
      groupKind: 'prescription-sheet',
      operations: [
        { kind: 'delete-row', fieldPath: 'prescription.items', rowId: 'refill-from-rx1' },
        {
          kind: 'upsert-row',
          fieldPath: 'prescription.items',
          rowId: 'excl-from-rx1',
          value: {
            catalogItemId: 'medication-valsartan',
            doseText: '80 mg',
            frequencyCode: 'QD',
            routeCode: 'PO',
            quantity: 14,
            courseDays: 14,
          },
        },
      ],
    }])
    const exclPreview = await s.preview(exclOnlyDraft.rev, [replacementDraft.groupId])
    expect(exclPreview.canSign).toBe(false)
    expect(exclPreview.groups[0]!.issues).toContainEqual(expect.objectContaining({
      severity: 'hard-block',
      code: 'PRESCRIPTION_COMBINATION_NOT_ALLOWED',
      fieldPath: 'prescription.items[excl-from-rx1]',
    }))

    // 改回合理的硝酸甘油并重新签批：结算 G_2，不触碰 G_1，变更恢复 open
    const fixedDraft = await s.edit(exclOnlyDraft.rev, [{
      groupId: replacementDraft.groupId,
      groupKind: 'prescription-sheet',
      operations: [
        { kind: 'delete-row', fieldPath: 'prescription.items', rowId: 'excl-from-rx1' },
        {
          kind: 'upsert-row',
          fieldPath: 'prescription.items',
          rowId: 'rx-6-fixed',
          value: {
            catalogItemId: 'medication-nitroglycerin',
            doseText: '0.5 mg',
            frequencyCode: 'PRN',
            routeCode: 'SL',
            quantity: 1,
            courseDays: 7,
          },
        },
      ],
    }])
    const { signed: reSigned } = await s.sign(fixedDraft.rev, [replacementDraft.groupId])
    expect(reSigned.outcome).toBe('committed')

    const finalChangeset = await s.read()
    expect(finalChangeset.status).toBe('open')
    expect(finalChangeset.attentionReason).toBeNull()
    expect(finalChangeset.groups.find(group => group.groupId === g1!.groupId)).toMatchObject({
      status: 'committed',
      downstreamStatus: null,
    })
    expect(finalChangeset.groups.find(group => group.groupId === g2!.groupId)).toMatchObject({
      status: 'committed',
      downstreamStatus: 'returned',
      returnResolution: 'resubmitted',
      returnResolvedByGroupId: replacementDraft.groupId,
    })
  })

  it('Rx-1 与 Rx-2 同时被退回时，单草稿槽防覆盖保护生效且独立放弃互不干扰', async () => {
    const s = await setup()
    const current = await s.read()
    const drafted = await s.edit(current.rev, [{
      groupKind: 'prescription-sheet',
      operations: SIX_LOCAL_ITEMS.map(({ rowId, ...value }) => ({
        kind: 'upsert-row',
        fieldPath: 'prescription.items',
        rowId,
        value,
      })),
    }])
    const sourceGroup = drafted.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')!
    await s.sign(drafted.rev, [sourceGroup.groupId])

    const [g1, g2] = (await s.read()).groups.filter(
      group => group.groupKind === 'prescription-sheet' && group.status === 'committed',
    )

    expect((await s.post(s.pharmacist, `/api/his/v1/prescriptions/${g1!.prescriptionMeta!.prescriptionId}/actions/return`, {
      expectedPrescriptionVersion: 1,
      reason: '退回第一张',
    })).status).toBe(200)
    expect((await s.post(s.pharmacist, `/api/his/v1/prescriptions/${g2!.prescriptionMeta!.prescriptionId}/actions/return`, {
      expectedPrescriptionVersion: 1,
      reason: '退回第二张',
    })).status).toBe(200)

    const bothReturned = await s.read()
    // 先打开 G_1 的重签草稿占住处方槽
    const g1Draft = await s.edit(bothReturned.rev, [{
      groupKind: 'prescription-sheet',
      returnSource: { changesetId: bothReturned.changesetId, groupId: g1!.groupId, downstreamStatusSeq: 1 },
      operations: [
        { kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: { catalogItemId: 'medication-pci-aspirin', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14, courseDays: 14 } },
      ],
    }])

    // 再尝试为 G_2 打开重签草稿必须被 409 拦截，绝不覆写 G_1 草稿
    const conflictRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/edit', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      expectedRev: g1Draft.rev,
      edits: [{
        groupKind: 'prescription-sheet',
        returnSource: { changesetId: bothReturned.changesetId, groupId: g2!.groupId, downstreamStatusSeq: 1 },
        operations: [
          { kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-6', value: { catalogItemId: 'medication-nitroglycerin', doseText: '0.5 mg', frequencyCode: 'PRN', routeCode: 'SL', quantity: 1, courseDays: 14 } },
        ],
      }],
    })
    expect(conflictRes.status).toBe(409)
    expect(apiErrorSchema.parse(await conflictRes.json()).error.code).toBe('CHANGESET_GROUP_MISMATCH')

    // 独立放弃 G_2：仅结算 G_2 为 abandoned，G_1 仍待重签
    const discardG2Res = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      groupId: g2!.groupId,
      expectedGroupStatus: 'committed',
      action: 'discard',
    })
    expect(discardG2Res.status, await discardG2Res.clone().text()).toBe(200)
    const afterDiscardG2 = recoverClinicalChangesetResponseSchema.parse(await discardG2Res.json()).data.changeset
    expect(afterDiscardG2.status).toBe('attention-required')
    expect(afterDiscardG2.attentionReason).toBe('downstream-returned')
    expect(afterDiscardG2.groups.find(group => group.groupId === g2!.groupId)?.returnResolution).toBe('abandoned')
    expect(afterDiscardG2.groups.find(group => group.groupId === g1!.groupId)?.returnResolution).toBeNull()
  })

  it('多张处方组在提交前失败后，经 retry-original-key 原键重试仍能完整裂变为 2 条 1:1 committed 处方组', async () => {
    const s = await setup()
    const current = await s.read()
    const drafted = await s.edit(current.rev, [{
      groupKind: 'prescription-sheet',
      operations: SIX_LOCAL_ITEMS.map(({ rowId, ...value }) => ({
        kind: 'upsert-row',
        fieldPath: 'prescription.items',
        rowId,
        value,
      })),
    }])
    const sourceGroup = drafted.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')!
    const previewResult = await s.preview(drafted.rev, [sourceGroup.groupId])

    const proposal = s.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    proposal.setTestHooks?.({
      onBeforeGroupCommit: () => {
        throw new Error('合成提交前故障')
      },
    })
    const failedSignRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      expectedRev: previewResult.rev,
      selectedGroupIds: [sourceGroup.groupId],
      previewDigest: previewResult.payloadDigest,
    })
    proposal.setTestHooks?.(undefined)
    expect(failedSignRes.status, await failedSignRes.clone().text()).toBe(200)
    const failedSign = signClinicalChangesetResponseSchema.parse(await failedSignRes.json()).data
    expect(failedSign.outcome).toBe('partial-attention-required')
    expect(failedSign.changeset.groups.find(group => group.groupId === sourceGroup.groupId)?.status).toBe('failed')

    // 原键重试成功并裂变为 2 条 committed 处方组
    const recoverRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      groupId: sourceGroup.groupId,
      expectedGroupStatus: 'failed',
      action: 'retry-original-key',
    })
    expect(recoverRes.status, await recoverRes.clone().text()).toBe(200)
    const recovered = recoverClinicalChangesetResponseSchema.parse(await recoverRes.json()).data
    expect(recovered.outcome).toBe('replayed-and-committed')
    expect(recovered.changeset.status).toBe('open')
    expect(recovered.changeset.groups.find(group => group.groupId === sourceGroup.groupId)?.status).toBe('skipped')

    const committed = recovered.changeset.groups.filter(
      group => group.groupKind === 'prescription-sheet' && group.status === 'committed',
    )
    expect(committed).toHaveLength(2)
    expect(committed[0]!.prescriptionMeta).toMatchObject({ batchSequence: 1, batchTotal: 2, category: 'western-or-patent' })
    expect(committed[1]!.prescriptionMeta).toMatchObject({ batchSequence: 2, batchTotal: 2, category: 'western-or-patent' })
  })
})
