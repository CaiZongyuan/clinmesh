import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  adoptClinicalChangesetResponseSchema,
  dismissClinicalChangesetResponseSchema,
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  proposeClinicalChangesetResponseSchema,
  readClinicalChangesetResponseSchema,
  recoverClinicalChangesetResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import {
  apiErrorSchema,
  createPatientResponseSchema,
  directIntakeResponseSchema,
  doctorCaseDetailSchema,
  registrationCatalogSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createReferenceExternalClinicalWriteAdapter } from '../src/adapters/index.ts'
import { AuditQuery, DEFAULT_ENABLED_MODULE_IDS, EXTERNAL_CLINICAL_WRITE_PORT } from '../src/kernel/index.ts'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/index.ts'
import {
  commandHeaders,
  structuredClinicalDocument,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { createClinMeshRuntimeWithTestRoleClient } from './fixtures/request-role.ts'
import { createTestClinMeshRuntime, FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const PASSWORD = 'ClinMesh-W3-30-Synthetic-Password-Aa1!'
const closeFns: Array<() => Promise<void>> = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const close of closeFns.splice(0).reverse()) {
    await close()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function noteFields(): Record<string, string> {
  return {
    chiefComplaint: structuredClinicalDocument.chiefComplaint,
    presentIllness: structuredClinicalDocument.historyOfPresentIllness,
    pastHistory: '既往体健',
    allergyHistory: '无药物过敏史',
    familyHistory: '无特殊',
    physicalExamination: structuredClinicalDocument.physicalExamination,
    assessment: structuredClinicalDocument.assessment,
    disposition: structuredClinicalDocument.disposition,
    followUp: structuredClinicalDocument.followUp,
  }
}

async function signIn(
  runtime: { readonly app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> } },
  email: string,
  password: string,
): Promise<string> {
  const res = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ email, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  return res.headers.get('set-cookie')!.split(';', 1)[0]!
}

async function fetchSessionContext(
  runtime: { readonly app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> } },
  cookie: string,
) {
  const res = await runtime.app.request('/api/auth/context', { headers: { cookie } })
  expect(res.status).toBe(200)
  return sessionContextSchema.parse(await res.json())
}

async function issueDoctorAssistGrant(
  runtime: {
    readonly identity: {
      createAgentClient: (headers: Headers, input: { name: string }, key: string) => Promise<{ agentClientId: string; actorId: string }>
      createAgentGrant: (
        headers: Headers,
        input: { agentClientId: string; operationIds: string[]; practitionerRoleId: string; purpose: 'assist'; ttlSeconds: number },
        key: string,
      ) => Promise<{ token: string; grantId: string }>
    }
  },
  adminCookie: string,
  practitionerRoleId: string,
  operationIds: readonly string[],
): Promise<{ readonly token: string }> {
  const adminHeaders = new Headers({
    cookie: adminCookie,
    origin: 'http://localhost',
    'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
  })
  const client = await runtime.identity.createAgentClient(
    adminHeaders,
    { name: `w3-30-agent-${randomUUID().slice(0, 8)}` },
    randomUUID(),
  )
  const grant = await runtime.identity.createAgentGrant(
    adminHeaders,
    {
      agentClientId: client.agentClientId,
      operationIds: [...operationIds],
      practitionerRoleId,
      purpose: 'assist',
      ttlSeconds: 3_600,
    },
    randomUUID(),
  )
  return { token: grant.token }
}

async function setupOutpatient(options?: {
  readonly mode?: 'full' | 'external-rx' | 'directive-rx'
  readonly databasePath?: string
  readonly externalWriteAdapter?: ReturnType<typeof createReferenceExternalClinicalWriteAdapter>
}) {
  const mode = options?.mode ?? 'full'
  const dir = options?.databasePath === undefined
    ? mkdtempSync(join(tmpdir(), 'clinmesh-w3-30-'))
    : undefined
  if (dir !== undefined) tempDirs.push(dir)
  const dbPath = options?.databasePath ?? (mode === 'full' ? ':memory:' : join(dir!, 'his.sqlite'))

  const runtime = mode === 'full'
    ? await createTestClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'w3-30-test-secret-at-least-thirty-two-characters',
        cursorSecret: 'w3-30-cursor-secret-at-least-thirty-two-characters',
        databasePath: dbPath,
        demoPassword: PASSWORD,
        enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
        skipStartupExamVerification: true,
      })
    : await createClinMeshRuntimeWithTestRoleClient({
        authBaseUrl: 'http://localhost',
        authSecret: 'w3-30-test-secret-at-least-thirty-two-characters',
        cursorSecret: 'w3-30-cursor-secret-at-least-thirty-two-characters',
        databasePath: dbPath,
        demoPassword: PASSWORD,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
        skipStartupExamVerification: true,
        dataGovernance: { runtimeDataDir: dir ?? join(dbPath, '..'), syncOnBoot: false },
        assembly: {
          capabilityScope: 'specialist-lite',
          paymentGatePolicy: 'waived',
          enabledModules: [
            'identity',
            'hospital-catalog',
            'data-governance',
            'outpatient',
            'clinical-evidence',
            'cds',
            'clinical-proposal',
          ],
          ...(options?.externalWriteAdapter === undefined
            ? {}
            : {
                externalPorts: [{
                  token: EXTERNAL_CLINICAL_WRITE_PORT,
                  implementation: options.externalWriteAdapter,
                  providerModuleId: 'external',
                }],
              }),
        },
      })
  const closeFn = () => runtime.close()
  closeFns.push(closeFn)

  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local', PASSWORD)
  const admin = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
  const pharmacist = mode === 'full' ? await signIn(runtime, 'pharmacist@demo.clinmesh.local', PASSWORD) : ''
  const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local', PASSWORD)
  const doctorSession = await fetchSessionContext(runtime, doctor)
  const doctorRoleId = doctorSession.actor.practitionerRoleId!
  const grant = await issueDoctorAssistGrant(runtime, admin, doctorRoleId, [
    'clinical-changeset.read',
    'clinical-changeset.propose',
  ])

  const post = async (cookie: string, path: string, input: unknown, expectedVersions = {}, key = randomUUID()) => (
    runtime.app.request(path, {
      method: 'POST',
      headers: commandHeaders(cookie, key),
      body: JSON.stringify(path.includes('/clinical-changesets') ? { input } : { input, expectedVersions }),
    })
  )

  const patientRes = await post(registrar, '/api/his/v1/patients', {
    birthDate: '1988-06-15',
    gender: 'male',
    identifier: `W330-${randomUUID()}`,
    name: 'W330合成患者',
  })
  expect(patientRes.status, await patientRes.clone().text()).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient

  const catalogRes = await runtime.app.request('/api/his/v1/catalogs/registration', {
    headers: { cookie: registrar },
  })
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

  const edit = async (expectedRev: number, edits: unknown[]) => (
    post(doctor, '/api/his/v1/clinical-changesets/actions/edit', {
      subjectKind: 'outpatient',
      subjectId: encounter.caseId,
      expectedRev,
      edits,
    })
  )

  const propose = async (expectedRev: number, turnId: string, proposals: unknown[]) => (
    runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: encounter.caseId,
          expectedRev,
          turnId,
          proposals,
        },
      }),
    })
  )

  const previewSign = async (expectedRev: number, selectedGroupIds: string[]) => {
    const res = await post(doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', {
      subjectKind: 'outpatient',
      subjectId: encounter.caseId,
      expectedRev,
      selectedGroupIds,
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return previewClinicalChangesetSignResponseSchema.parse(await res.json())
  }

  const sign = async (expectedRev: number, selectedGroupIds: string[], previewDigest: string, key = randomUUID()) => (
    post(doctor, '/api/his/v1/clinical-changesets/actions/sign', {
      subjectKind: 'outpatient',
      subjectId: encounter.caseId,
      expectedRev,
      selectedGroupIds,
      previewDigest,
    }, {}, key)
  )

  const signNoteAndDiagnosis = async () => {
    const editRes = await edit(0, [
      {
        groupKind: 'clinical-note',
        operations: Object.entries(noteFields()).map(([field, value]) => ({
          kind: 'set',
          fieldPath: `clinicalNote.${field}`,
          value,
        })),
      },
      {
        groupKind: 'diagnosis-set',
        operations: [{
          kind: 'upsert-row',
          fieldPath: 'diagnosis.items',
          rowId: 'dx-1',
          value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
        }],
      },
    ])
    expect(editRes.status, await editRes.clone().text()).toBe(200)
    const drafted = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const groupIds = drafted.groups.map(g => g.groupId)
    const preview = await previewSign(drafted.rev, groupIds)
    const signRes = await sign(preview.rev, groupIds, preview.payloadDigest)
    expect(signRes.status, await signRes.clone().text()).toBe(200)
    return signClinicalChangesetResponseSchema.parse(await signRes.json()).data.changeset
  }

  return {
    runtime,
    closeFn,
    doctor,
    pharmacist,
    encounter,
    patient,
    post,
    read,
    edit,
    propose,
    previewSign,
    sign,
    signNoteAndDiagnosis,
  }
}

describe('W3-30 P1-1: 空草稿组清理与下游退回重签', () => {
  it('部分采纳结转 → 药师退回 → 丢弃剩余建议自动置为 discarded 并保留锁定路径 → 修改后重签成功', async () => {
    const s = await setupOutpatient()
    const base = await s.signNoteAndDiagnosis()

    const rx1 = {
      catalogItemId: 'medication-oseltamivir',
      doseText: '75 mg',
      frequencyCode: 'BID',
      routeCode: 'PO',
      quantity: 10,
      courseDays: 5,
    }
    const rx2 = {
      catalogItemId: 'medication-acetaminophen',
      doseText: '500 mg',
      frequencyCode: 'PRN',
      routeCode: 'PO',
      quantity: 6,
      courseDays: 3,
    }

    // 1. 助手在处方组提出 2 条建议
    const propRes = await s.propose(base.rev, 'turn-rx-1', [{
      groupKind: 'prescription-sheet',
      entries: [
        { draftId: 'draft-rx-1', fieldPath: 'prescription.items', operation: 'list-add', rowId: 'rx-1', value: rx1 },
        { draftId: 'draft-rx-2', fieldPath: 'prescription.items', operation: 'list-add', rowId: 'rx-2', value: rx2 },
      ],
    }])
    expect(propRes.status, await propRes.clone().text()).toBe(200)
    const proposed = proposeClinicalChangesetResponseSchema.parse(await propRes.json()).data.changeset

    // 2. 医生只采纳第 1 条并签批，第 2 条结转到新的空 payload 草稿组（同时继承锁定路径）
    const adoptRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/adopt', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      expectedRev: proposed.rev,
      scope: 'entry',
      draftId: 'draft-rx-1',
    })
    expect(adoptRes.status, await adoptRes.clone().text()).toBe(200)
    const adopted = adoptClinicalChangesetResponseSchema.parse(await adoptRes.json()).data.changeset
    const rxDraftGroup = adopted.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!

    const preview1 = await s.previewSign(adopted.rev, [rxDraftGroup.groupId])
    const sign1Res = await s.sign(preview1.rev, [rxDraftGroup.groupId], preview1.payloadDigest)
    expect(sign1Res.status, await sign1Res.clone().text()).toBe(200)
    const signed1 = signClinicalChangesetResponseSchema.parse(await sign1Res.json()).data
    expect(signed1.outcome).toBe('committed')

    const committedRxGroup = signed1.changeset.groups.find(g => g.groupId === rxDraftGroup.groupId)!
    const carriedGroup = signed1.changeset.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    expect(carriedGroup.payload).toEqual({})
    expect(carriedGroup.agentDrafts.map(d => d.draftId)).toEqual(['draft-rx-2'])
    expect(carriedGroup.lockedFieldPaths).toContain('prescription.items[rx-1]')

    const prescriptionId = String((((signed1.groups[0]!.receipt!.data as Record<string, unknown>).prescriptions as Array<Record<string, unknown>>)[0]!).id)

    // 3. 药师退回原处方
    const returnRes = await s.post(s.pharmacist, `/api/his/v1/prescriptions/${prescriptionId}/actions/return`, {
      expectedPrescriptionVersion: 1,
      reason: '请调整疗程后重签',
    })
    expect(returnRes.status, await returnRes.clone().text()).toBe(200)

    // 结转建议未丢弃前，同槽仍有未采纳建议，edit(returnSource) 仍应返回 409 CHANGESET_GROUP_MISMATCH
    const beforeDismiss = await s.read()
    const blockedResubmit = await s.edit(beforeDismiss.rev, [{
      groupKind: 'prescription-sheet',
      action: 'patch',
      returnSource: {
        changesetId: beforeDismiss.changesetId,
        groupId: committedRxGroup.groupId,
        downstreamStatusSeq: 1,
      },
      operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: { ...rx1, courseDays: 3 } }],
    }])
    expect(blockedResubmit.status).toBe(409)
    expect(apiErrorSchema.parse(await blockedResubmit.json()).error.code).toBe('CHANGESET_GROUP_MISMATCH')

    // 4. 医生丢弃剩余结转建议 draft-rx-2 -> 空草稿组应自动置为 discarded，且保留锁定路径
    const dismissRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/dismiss', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      expectedRev: beforeDismiss.rev,
      mode: 'entries',
      draftIds: ['draft-rx-2'],
    })
    expect(dismissRes.status, await dismissRes.clone().text()).toBe(200)
    const afterDismiss = dismissClinicalChangesetResponseSchema.parse(await dismissRes.json()).data
    expect(afterDismiss.dismissedDraftIds).toEqual(['draft-rx-2'])
    const discardedCarried = afterDismiss.changeset.groups.find(g => g.groupId === carriedGroup.groupId)!
    expect(discardedCarried.status).toBe('discarded')
    expect(discardedCarried.agentDrafts).toEqual([])
    expect(discardedCarried.lockedFieldPaths).toContain('prescription.items[rx-1]')

    // 5. 立即发起同槽下游退回「修改后重签」并签批成功
    const resubmitRes = await s.edit(afterDismiss.changeset.rev, [{
      groupId: `return-${committedRxGroup.createdSeq}`,
      groupKind: 'prescription-sheet',
      action: 'patch',
      returnSource: {
        changesetId: afterDismiss.changeset.changesetId,
        groupId: committedRxGroup.groupId,
        downstreamStatusSeq: 1,
      },
      operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: { ...rx1, courseDays: 3 } }],
    }])
    expect(resubmitRes.status, await resubmitRes.clone().text()).toBe(200)
    const resubmittedDraft = editClinicalChangesetResponseSchema.parse(await resubmitRes.json()).data.changeset
    const replacementGroup = resubmittedDraft.groups.find(g => g.status === 'draft' && g.groupKind === 'prescription-sheet')!
    expect(replacementGroup.returnSource).toEqual({
      changesetId: afterDismiss.changeset.changesetId,
      groupId: committedRxGroup.groupId,
      downstreamStatusSeq: 1,
    })

    const preview2 = await s.previewSign(resubmittedDraft.rev, [replacementGroup.groupId])
    const sign2Res = await s.sign(preview2.rev, [replacementGroup.groupId], preview2.payloadDigest)
    expect(sign2Res.status, await sign2Res.clone().text()).toBe(200)
    const signed2 = signClinicalChangesetResponseSchema.parse(await sign2Res.json()).data
    expect(signed2.outcome).toBe('committed')
    expect(signed2.changeset.status).toBe('open')
    expect(signed2.changeset.groups.find(g => g.groupId === committedRxGroup.groupId)).toMatchObject({
      status: 'committed',
      returnResolution: 'resubmitted',
      returnResolvedByGroupId: replacementGroup.groupId,
    })
  })

  it('dismiss 丢弃全部建议后保留锁定路径，后续智能体对原锁定字段提案仍为 suggestion 不覆盖', async () => {
    const s = await setupOutpatient()
    const base = await s.signNoteAndDiagnosis()

    const editNote = await s.edit(base.rev, [{
      groupKind: 'clinical-note',
      operations: [{ kind: 'set', fieldPath: 'clinicalNote.followUp', value: '一周后复诊' }],
    }])
    expect(editNote.status, await editNote.clone().text()).toBe(200)
    const edited = editClinicalChangesetResponseSchema.parse(await editNote.json()).data.changeset

    const prop1 = await s.propose(edited.rev, 'turn-note-1', [{
      groupKind: 'clinical-note',
      entries: [{ draftId: 'draft-fu-1', fieldPath: 'clinicalNote.followUp', operation: 'set', value: '一周后复诊，症状变化提前就诊。' }],
    }])
    expect(prop1.status, await prop1.clone().text()).toBe(200)
    const proposed1 = proposeClinicalChangesetResponseSchema.parse(await prop1.json()).data.changeset
    const noteDraft = proposed1.groups.find(g => g.groupKind === 'clinical-note' && g.status === 'draft')!

    const prev = await s.previewSign(proposed1.rev, [noteDraft.groupId])
    const signRes = await s.sign(prev.rev, [noteDraft.groupId], prev.payloadDigest)
    expect(signRes.status, await signRes.clone().text()).toBe(200)
    const afterSign = signClinicalChangesetResponseSchema.parse(await signRes.json()).data.changeset
    const successor = afterSign.groups.find(g => g.groupKind === 'clinical-note' && g.status === 'draft')!

    const dismissRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/dismiss', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      expectedRev: afterSign.rev,
      mode: 'entries',
      draftIds: ['draft-fu-1'],
    })
    expect(dismissRes.status, await dismissRes.clone().text()).toBe(200)
    const afterDismiss = dismissClinicalChangesetResponseSchema.parse(await dismissRes.json()).data.changeset
    expect(afterDismiss.groups.find(g => g.groupId === successor.groupId)?.status).toBe('discarded')

    // 智能体再次对 clinicalNote.followUp 提案：应从 discarded 组继承锁定路径，生成 suggestion 而非 fill
    const prop2 = await s.propose(afterDismiss.rev, 'turn-note-2', [{
      groupKind: 'clinical-note',
      entries: [{ draftId: 'draft-fu-2', fieldPath: 'clinicalNote.followUp', operation: 'set', value: '两周后复诊' }],
    }])
    expect(prop2.status, await prop2.clone().text()).toBe(200)
    const proposed2 = proposeClinicalChangesetResponseSchema.parse(await prop2.json()).data.changeset
    const newNoteDraft = proposed2.groups.find(g => g.groupKind === 'clinical-note' && g.status === 'draft')!
    expect(newNoteDraft.agentDrafts).toMatchObject([{ draftId: 'draft-fu-2', kind: 'suggestion' }])
  })

  it('edit(returnSource) 遇历史遗留或删空行形成的空 draft 组占槽时自动清理并建立重签草稿', async () => {
    const s = await setupOutpatient()
    const base = await s.signNoteAndDiagnosis()

    const rx = {
      catalogItemId: 'medication-oseltamivir',
      doseText: '75 mg',
      frequencyCode: 'BID',
      routeCode: 'PO',
      quantity: 10,
      courseDays: 5,
    }
    const edit1 = await s.edit(base.rev, [{
      groupKind: 'prescription-sheet',
      operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: rx }],
    }])
    expect(edit1.status).toBe(200)
    const drafted1 = editClinicalChangesetResponseSchema.parse(await edit1.json()).data.changeset
    const rxGroup = drafted1.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    const prev1 = await s.previewSign(drafted1.rev, [rxGroup.groupId])
    const sign1 = await s.sign(prev1.rev, [rxGroup.groupId], prev1.payloadDigest)
    expect(sign1.status).toBe(200)
    const signed1 = signClinicalChangesetResponseSchema.parse(await sign1.json()).data
    const prescriptionId = String((((signed1.groups[0]!.receipt!.data as Record<string, unknown>).prescriptions as Array<Record<string, unknown>>)[0]!).id)

    expect((await s.post(s.pharmacist, `/api/his/v1/prescriptions/${prescriptionId}/actions/return`, {
      expectedPrescriptionVersion: 1,
      reason: '需修改剂量',
    })).status).toBe(200)

    const afterReturn = await s.read()
    const addTmp = await s.edit(afterReturn.rev, [{
      groupKind: 'prescription-sheet',
      operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'tmp-1', value: rx }],
    }])
    expect(addTmp.status).toBe(200)
    const withTmp = editClinicalChangesetResponseSchema.parse(await addTmp.json()).data.changeset
    const tmpGroup = withTmp.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!

    const delTmp = await s.edit(withTmp.rev, [{
      groupKind: 'prescription-sheet',
      operations: [{ kind: 'delete-row', fieldPath: 'prescription.items', rowId: 'tmp-1' }],
    }])
    expect(delTmp.status).toBe(200)
    const emptied = editClinicalChangesetResponseSchema.parse(await delTmp.json()).data.changeset
    expect(emptied.groups.find(g => g.groupId === tmpGroup.groupId)).toMatchObject({
      status: 'draft',
      payload: { items: [] },
      agentDrafts: [],
    })

    const resubmit = await s.edit(emptied.rev, [{
      groupId: `return-${rxGroup.createdSeq}`,
      groupKind: 'prescription-sheet',
      action: 'patch',
      returnSource: {
        changesetId: emptied.changesetId,
        groupId: rxGroup.groupId,
        downstreamStatusSeq: 1,
      },
      operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: { ...rx, courseDays: 3 } }],
    }])
    expect(resubmit.status, await resubmit.clone().text()).toBe(200)
    const afterResubmit = editClinicalChangesetResponseSchema.parse(await resubmit.json()).data.changeset
    expect(afterResubmit.groups.find(g => g.groupId === tmpGroup.groupId)?.status).toBe('discarded')
    expect(afterResubmit.groups.find(g => g.groupId === `return-${rxGroup.createdSeq}`)).toMatchObject({
      status: 'draft',
      returnSource: {
        changesetId: emptied.changesetId,
        groupId: rxGroup.groupId,
        downstreamStatusSeq: 1,
      },
    })
  })

  it('medication-conclusion 仅含医生已采纳/锁定的 reason 时，dismiss 与同槽 edit(returnSource) 均不误判为空并保留内容，同时保持不可签批语义', async () => {
    const s = await setupOutpatient()
    const base = await s.signNoteAndDiagnosis()

    const rx = {
      catalogItemId: 'medication-oseltamivir',
      doseText: '75 mg',
      frequencyCode: 'BID',
      routeCode: 'PO',
      quantity: 10,
      courseDays: 5,
    }
    const editRx = await s.edit(base.rev, [{
      groupKind: 'prescription-sheet',
      operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: rx }],
    }])
    expect(editRx.status, await editRx.clone().text()).toBe(200)
    const draftedRx = editClinicalChangesetResponseSchema.parse(await editRx.json()).data.changeset
    const rxGroup = draftedRx.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    const prevRx = await s.previewSign(draftedRx.rev, [rxGroup.groupId])
    const signRx = await s.sign(prevRx.rev, [rxGroup.groupId], prevRx.payloadDigest)
    expect(signRx.status, await signRx.clone().text()).toBe(200)
    const signedRx = signClinicalChangesetResponseSchema.parse(await signRx.json()).data
    const prescriptionId = String((((signedRx.groups[0]!.receipt!.data as Record<string, unknown>).prescriptions as Array<Record<string, unknown>>)[0]!).id)

    expect((await s.post(s.pharmacist, `/api/his/v1/prescriptions/${prescriptionId}/actions/return`, {
      expectedPrescriptionVersion: 1,
      reason: '请核对是否需要用药',
    })).status).toBe(200)

    const afterReturn = await s.read()
    const propMc = await s.propose(afterReturn.rev, 'turn-mc-1', [{
      groupKind: 'medication-conclusion',
      entries: [
        { draftId: 'draft-mc-decision', fieldPath: 'medicationConclusion.decision', operation: 'set', value: 'no-medication' },
        { draftId: 'draft-mc-reason', fieldPath: 'medicationConclusion.reason', operation: 'set', value: '症状轻微，观察随访' },
      ],
    }])
    expect(propMc.status, await propMc.clone().text()).toBe(200)
    const proposedMc = proposeClinicalChangesetResponseSchema.parse(await propMc.json()).data.changeset

    // 医生仅采纳 reason（尚未采纳 decision）
    const adoptReason = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/adopt', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      expectedRev: proposedMc.rev,
      scope: 'entry',
      draftId: 'draft-mc-reason',
    })
    expect(adoptReason.status, await adoptReason.clone().text()).toBe(200)
    const afterAdopt = adoptClinicalChangesetResponseSchema.parse(await adoptReason.json()).data.changeset
    const mcGroup = afterAdopt.groups.find(g => g.groupKind === 'medication-conclusion' && g.status === 'draft')!
    expect(mcGroup.payload).toEqual({ reason: '症状轻微，观察随访' })
    expect(mcGroup.lockedFieldPaths).toContain('medicationConclusion.reason')

    // 医生丢弃剩余 decision 建议：草稿组含医生 reason，绝不可自动置为 discarded
    const dismissDecision = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/dismiss', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      expectedRev: afterAdopt.rev,
      mode: 'entries',
      draftIds: ['draft-mc-decision'],
    })
    expect(dismissDecision.status, await dismissDecision.clone().text()).toBe(200)
    const afterDismiss = dismissClinicalChangesetResponseSchema.parse(await dismissDecision.json()).data.changeset
    const preservedMc = afterDismiss.groups.find(g => g.groupId === mcGroup.groupId)!
    expect(preservedMc.status).toBe('draft')
    expect(preservedMc.payload).toEqual({ reason: '症状轻微，观察随访' })
    expect(preservedMc.lockedFieldPaths).toContain('medicationConclusion.reason')
    expect(preservedMc.agentDrafts).toEqual([])

    // hasAdoptedGroupContent 仍保持“可签批判定”语义：无 decision 时预演应阻断 CHANGESET_NO_ADOPTED_CONTENT
    const mcPreview = await s.previewSign(afterDismiss.rev, [mcGroup.groupId])
    expect(mcPreview.canSign).toBe(false)
    expect(mcPreview.groups[0]?.issues.some(issue => issue.code === 'CHANGESET_NO_ADOPTED_CONTENT')).toBe(true)

    // 同用药槽位发起处方退回重签：不得忽略并静默丢弃含医生 reason 的 medication-conclusion 草稿
    const blockedResubmit = await s.edit(afterDismiss.rev, [{
      groupId: `return-${rxGroup.createdSeq}`,
      groupKind: 'prescription-sheet',
      action: 'patch',
      returnSource: {
        changesetId: afterDismiss.changesetId,
        groupId: rxGroup.groupId,
        downstreamStatusSeq: 1,
      },
      operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: { ...rx, courseDays: 3 } }],
    }])
    expect(blockedResubmit.status).toBe(409)
    expect(apiErrorSchema.parse(await blockedResubmit.json()).error.code).toBe('CHANGESET_GROUP_MISMATCH')
    expect((await s.read()).groups.find(g => g.groupId === mcGroup.groupId)).toMatchObject({
      status: 'draft',
      payload: { reason: '症状轻微，观察随访' },
    })
  })

  it('各门诊组类型在存在医生内容与锁定字段时 dismiss 保留 draft，清空后 dismiss 置 discarded 且保留锁定路径防后续覆盖', async () => {
    const s = await setupOutpatient()
    const base = await s.signNoteAndDiagnosis()

    // 在 clinical-note / diagnosis-set / investigation-batch / medication-conclusion 同时建立医生已编辑且锁定的内容
    const editRes = await s.edit(base.rev, [
      {
        groupKind: 'clinical-note',
        operations: [{ kind: 'set', fieldPath: 'clinicalNote.followUp', value: '两周后门诊复诊' }],
      },
      {
        groupKind: 'diagnosis-set',
        operations: [{
          kind: 'upsert-row',
          fieldPath: 'diagnosis.items',
          rowId: 'dx-2',
          value: { catalogItemId: 'diagnosis-influenza', role: 'secondary', note: '医生手写备注' },
        }],
      },
      {
        groupKind: 'investigation-batch',
        investigationKind: 'laboratory',
        operations: [{
          kind: 'upsert-row',
          fieldPath: 'investigation.items',
          rowId: 'lab-1',
          value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
        }],
      },
      {
        groupKind: 'medication-conclusion',
        operations: [{ kind: 'set', fieldPath: 'medicationConclusion.reason', value: '暂观察无需用药' }],
      },
    ])
    expect(editRes.status, await editRes.clone().text()).toBe(200)
    const edited = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset

    // 助手在四组分别补充未采纳建议
    const prop1 = await s.propose(edited.rev, 'turn-multi-1', [
      {
        groupKind: 'clinical-note',
        entries: [{ draftId: 'd-note-1', fieldPath: 'clinicalNote.disposition', operation: 'set', value: '多饮水休息' }],
      },
      {
        groupKind: 'diagnosis-set',
        entries: [{ draftId: 'd-dx-1', fieldPath: 'diagnosis.items[dx-2].note', operation: 'set', value: '建议补充病程' }],
      },
      {
        groupKind: 'investigation-batch',
        investigationKind: 'laboratory',
        entries: [{ draftId: 'd-lab-1', fieldPath: 'investigation.items[lab-1].indicationCode', operation: 'set', value: 'fever' }],
      },
      {
        groupKind: 'medication-conclusion',
        entries: [{ draftId: 'd-mc-1', fieldPath: 'medicationConclusion.decision', operation: 'set', value: 'no-medication' }],
      },
    ])
    expect(prop1.status, await prop1.clone().text()).toBe(200)
    const proposed1 = proposeClinicalChangesetResponseSchema.parse(await prop1.json()).data.changeset

    // 整轮 dismiss：四组均有医生非空内容与锁定字段，全部必须保留 draft 且不丢失载荷/锁定路径
    const dismiss1 = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/dismiss', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      expectedRev: proposed1.rev,
      mode: 'turn',
      turnId: 'turn-multi-1',
    })
    expect(dismiss1.status, await dismiss1.clone().text()).toBe(200)
    const afterDismiss1 = dismissClinicalChangesetResponseSchema.parse(await dismiss1.json()).data.changeset
    for (const [kind, expectedLock] of [
      ['clinical-note', 'clinicalNote.followUp'],
      ['diagnosis-set', 'diagnosis.items[dx-2].note'],
      ['investigation-batch', 'investigation.items[lab-1].indicationCode'],
      ['medication-conclusion', 'medicationConclusion.reason'],
    ] as const) {
      const group = afterDismiss1.groups.find(g => g.groupKind === kind && g.status === 'draft')
      expect(group, `${kind} should remain draft`).toBeDefined()
      expect(group!.lockedFieldPaths).toContain(expectedLock)
      expect(group!.agentDrafts).toEqual([])
    }

    // 清空上述四组载荷（保留锁定路径），再次由助手提案后 dismiss -> 自动置 discarded 且保留锁定路径
    const activeNoteDraft = afterDismiss1.groups.find(g => g.groupKind === 'clinical-note' && g.status === 'draft')!
    const clearRes = await s.edit(afterDismiss1.rev, [
      {
        groupKind: 'clinical-note',
        operations: Object.keys(activeNoteDraft.payload).map(key => ({ kind: 'clear' as const, fieldPath: `clinicalNote.${key}` })),
      },
      { groupKind: 'diagnosis-set', operations: [{ kind: 'delete-row', fieldPath: 'diagnosis.items', rowId: 'dx-2' }] },
      { groupKind: 'investigation-batch', investigationKind: 'laboratory', operations: [{ kind: 'delete-row', fieldPath: 'investigation.items', rowId: 'lab-1' }] },
      { groupKind: 'medication-conclusion', operations: [{ kind: 'clear', fieldPath: 'medicationConclusion.reason' }] },
    ])
    expect(clearRes.status, await clearRes.clone().text()).toBe(200)
    const cleared = editClinicalChangesetResponseSchema.parse(await clearRes.json()).data.changeset

    const prop2 = await s.propose(cleared.rev, 'turn-multi-2', [
      {
        groupKind: 'clinical-note',
        entries: [{ draftId: 'd-note-2', fieldPath: 'clinicalNote.followUp', operation: 'set', value: '三日复诊' }],
      },
      {
        groupKind: 'medication-conclusion',
        entries: [{ draftId: 'd-mc-2', fieldPath: 'medicationConclusion.reason', operation: 'set', value: 'AI 理由' }],
      },
    ])
    expect(prop2.status, await prop2.clone().text()).toBe(200)
    const proposed2 = proposeClinicalChangesetResponseSchema.parse(await prop2.json()).data.changeset
    expect(proposed2.groups.find(g => g.groupKind === 'clinical-note' && g.status === 'draft')?.agentDrafts).toMatchObject([
      { draftId: 'd-note-2', kind: 'suggestion' },
    ])
    expect(proposed2.groups.find(g => g.groupKind === 'medication-conclusion' && g.status === 'draft')?.agentDrafts).toMatchObject([
      { draftId: 'd-mc-2', kind: 'suggestion' },
    ])

    const dismiss2 = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/dismiss', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      expectedRev: proposed2.rev,
      mode: 'turn',
      turnId: 'turn-multi-2',
    })
    expect(dismiss2.status, await dismiss2.clone().text()).toBe(200)
    const afterDismiss2 = dismissClinicalChangesetResponseSchema.parse(await dismiss2.json()).data.changeset
    const discardedNote = afterDismiss2.groups.find(g => g.groupKind === 'clinical-note' && g.status === 'discarded')
    const discardedMc = afterDismiss2.groups.find(g => g.groupKind === 'medication-conclusion' && g.status === 'discarded')
    expect(discardedNote?.lockedFieldPaths).toContain('clinicalNote.followUp')
    expect(discardedMc?.lockedFieldPaths).toContain('medicationConclusion.reason')

    // 丢弃成 discarded 后，后续助手再次对锁定路径提案仍必须生成 suggestion 不覆盖
    const prop3 = await s.propose(afterDismiss2.rev, 'turn-multi-3', [
      {
        groupKind: 'medication-conclusion',
        entries: [{ draftId: 'd-mc-3', fieldPath: 'medicationConclusion.reason', operation: 'set', value: '再次建议理由' }],
      },
    ])
    expect(prop3.status, await prop3.clone().text()).toBe(200)
    const proposed3 = proposeClinicalChangesetResponseSchema.parse(await prop3.json()).data.changeset
    expect(proposed3.groups.find(g => g.groupKind === 'medication-conclusion' && g.status === 'draft')?.agentDrafts).toMatchObject([
      { draftId: 'd-mc-3', kind: 'suggestion' },
    ])
  })
})

describe('W3-30 P1-2: 签批执行异常收口与启动恢复兜底（故障注入，零重复执行）', () => {
  it('外部写端口组进入 executing 后抛出非预期异常：abortStuckSignRun 冻结为 ambiguous、后续排队组回草稿、变更进 attention-required，对账后原键重试零重复提交', async () => {
    const adapter = createReferenceExternalClinicalWriteAdapter()
    const submitSpy = vi.spyOn(adapter, 'submitCommand')
    const s = await setupOutpatient({
      mode: 'external-rx',
      externalWriteAdapter: adapter,
    })
    const base = await s.signNoteAndDiagnosis()

    const editRes = await s.edit(base.rev, [
      {
        groupKind: 'investigation-batch',
        investigationKind: 'laboratory',
        operations: [{
          kind: 'upsert-row',
          fieldPath: 'investigation.items',
          rowId: 'lab-1',
          value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
        }],
      },
      {
        groupKind: 'prescription-sheet',
        operations: [{
          kind: 'upsert-row',
          fieldPath: 'prescription.items',
          rowId: 'rx-1',
          value: {
            catalogItemId: 'medication-oseltamivir',
            doseText: '75 mg',
            frequencyCode: 'BID',
            routeCode: 'PO',
            quantity: 10,
            courseDays: 5,
          },
        }],
      },
    ])
    expect(editRes.status, await editRes.clone().text()).toBe(200)
    const drafted = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const labGroup = drafted.groups.find(g => g.groupKind === 'investigation-batch' && g.status === 'draft')!
    const rxGroup = drafted.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    const selectedGroupIds = [labGroup.groupId, rxGroup.groupId]
    const preview = await s.previewSign(drafted.rev, selectedGroupIds)

    const proposal = s.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    proposal.setTestHooks?.({
      onBeforeExternalSubmit: () => {
        throw new Error('合成外部提交前非预期异常')
      },
    })

    const signRes = await s.sign(preview.rev, selectedGroupIds, preview.payloadDigest)
    proposal.setTestHooks?.(undefined)
    expect(signRes.status, await signRes.clone().text()).toBe(500)
    expect(submitSpy).toHaveBeenCalledTimes(0)

    const afterAbort = await s.read()
    expect(afterAbort.status).toBe('attention-required')
    expect(afterAbort.attentionReason).toBe('outcome-ambiguous')
    expect(afterAbort.groups.find(g => g.groupId === labGroup.groupId)).toMatchObject({
      status: 'ambiguous',
      reconciliationState: 'frozen',
      executionBinding: 'external-write-port',
    })
    expect(afterAbort.groups.find(g => g.groupId === rxGroup.groupId)?.status).toBe('draft')

    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const auditQuery = new AuditQuery(s.runtime.database)
    const abortSignAudits = auditQuery.list(scope).filter(
      entry => entry.operation === 'clinical-changeset.sign' && entry.outcome === 'failed',
    )
    expect(abortSignAudits).toHaveLength(1)
    expect(auditQuery.verifyChain(scope).ok).toBe(true)
    const abortAuditEvent = fhirResourceSchema.parse(
      s.runtime.fhir.read(scope, 'AuditEvent', abortSignAudits[0]!.auditId),
    )
    expect(abortAuditEvent).toMatchObject({
      entity: expect.arrayContaining([expect.objectContaining({
        role: { text: 'clinical-changeset-sign' },
        what: {
          identifier: expect.objectContaining({
            value: `ClinicalChangeset/${afterAbort.changesetId}`,
          }),
        },
        detail: expect.arrayContaining([
          { type: { text: 'interruptedGroupIds' }, valueString: labGroup.groupId },
        ]),
      })]),
    })

    const verdictRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      groupId: labGroup.groupId,
      action: 'reconcile-verdict',
      reconciliationVerdict: 'confirmed-not-applied',
      expectedGroupStatus: 'ambiguous',
    })
    expect(verdictRes.status, await verdictRes.clone().text()).toBe(200)

    const retryRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      groupId: labGroup.groupId,
      action: 'retry-original-key',
      expectedGroupStatus: 'failed',
    })
    expect(retryRes.status, await retryRes.clone().text()).toBe(200)
    const retried = recoverClinicalChangesetResponseSchema.parse(await retryRes.json()).data
    expect(retried.group.status).toBe('committed')
    expect(retried.changeset.status).toBe('open')
    expect(submitSpy).toHaveBeenCalledTimes(1)
  })

  it('外部写端口提交成功后落库阶段抛出非预期异常：abortStuckSignRun 冻结为 ambiguous，人工对账 confirmed-applied 零重复提交', async () => {
    const adapter = createReferenceExternalClinicalWriteAdapter()
    const submitSpy = vi.spyOn(adapter, 'submitCommand')
    const s = await setupOutpatient({
      mode: 'external-rx',
      externalWriteAdapter: adapter,
    })
    const base = await s.signNoteAndDiagnosis()

    const editRes = await s.edit(base.rev, [{
      groupKind: 'prescription-sheet',
      operations: [{
        kind: 'upsert-row',
        fieldPath: 'prescription.items',
        rowId: 'rx-1',
        value: {
          catalogItemId: 'medication-oseltamivir',
          doseText: '75 mg',
          frequencyCode: 'BID',
          routeCode: 'PO',
          quantity: 10,
          courseDays: 5,
        },
      }],
    }])
    const drafted = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const rxGroup = drafted.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    const preview = await s.previewSign(drafted.rev, [rxGroup.groupId])

    s.runtime.database.driver.exec(`
      CREATE TEMP TRIGGER fail_external_commit_w330
      BEFORE UPDATE ON clinical_changeset_group
      WHEN NEW.group_id = '${rxGroup.groupId}' AND NEW.status = 'committed'
      BEGIN
        SELECT RAISE(ABORT, 'injected external commit failure');
      END
    `)

    const signRes = await s.sign(preview.rev, [rxGroup.groupId], preview.payloadDigest)
    s.runtime.database.driver.exec('DROP TRIGGER fail_external_commit_w330')
    expect(signRes.status, await signRes.clone().text()).toBe(500)
    expect(submitSpy).toHaveBeenCalledTimes(1)

    const afterAbort = await s.read()
    expect(afterAbort.status).toBe('attention-required')
    expect(afterAbort.attentionReason).toBe('outcome-ambiguous')
    expect(afterAbort.groups.find(g => g.groupId === rxGroup.groupId)).toMatchObject({
      status: 'ambiguous',
      reconciliationState: 'frozen',
    })

    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const auditQuery = new AuditQuery(s.runtime.database)
    const abortAuditEvents = auditQuery.list(scope)
      .filter(entry => entry.operation === 'clinical-changeset.sign' && entry.outcome === 'failed')
      .map(entry => fhirResourceSchema.parse(s.runtime.fhir.read(scope, 'AuditEvent', entry.auditId)))
    expect(abortAuditEvents).toContainEqual(expect.objectContaining({
      entity: expect.arrayContaining([expect.objectContaining({
        role: { text: 'clinical-changeset-sign' },
        detail: expect.arrayContaining([
          { type: { text: 'interruptedGroupIds' }, valueString: rxGroup.groupId },
        ]),
      })]),
    }))
    expect(auditQuery.verifyChain(scope).ok).toBe(true)

    const verdictRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      groupId: rxGroup.groupId,
      action: 'reconcile-verdict',
      reconciliationVerdict: 'confirmed-applied',
      externalReceiptId: 'ext-verified-receipt-1',
      expectedGroupStatus: 'ambiguous',
    })
    expect(verdictRes.status, await verdictRes.clone().text()).toBe(200)
    const reconciled = recoverClinicalChangesetResponseSchema.parse(await verdictRes.json()).data
    expect(reconciled.group.status).toBe('committed')
    expect(reconciled.changeset.status).toBe('open')
    expect(submitSpy).toHaveBeenCalledTimes(1)
  })

  it('内部命令组 executing 期间外层记录失败抛出非预期异常：abortStuckSignRun 置 failed 且退回排队组，原键重试零重复开立', async () => {
    const s = await setupOutpatient()
    const base = await s.signNoteAndDiagnosis()

    const editRes = await s.edit(base.rev, [
      {
        groupKind: 'investigation-batch',
        investigationKind: 'laboratory',
        operations: [{
          kind: 'upsert-row',
          fieldPath: 'investigation.items',
          rowId: 'lab-1',
          value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
        }],
      },
      {
        groupKind: 'prescription-sheet',
        operations: [{
          kind: 'upsert-row',
          fieldPath: 'prescription.items',
          rowId: 'rx-1',
          value: {
            catalogItemId: 'medication-oseltamivir',
            doseText: '75 mg',
            frequencyCode: 'BID',
            routeCode: 'PO',
            quantity: 10,
            courseDays: 5,
          },
        }],
      },
    ])
    const drafted = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const labGroup = drafted.groups.find(g => g.groupKind === 'investigation-batch' && g.status === 'draft')!
    const rxGroup = drafted.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    const selectedGroupIds = [labGroup.groupId, rxGroup.groupId]
    const preview = await s.previewSign(drafted.rev, selectedGroupIds)

    s.runtime.database.driver.exec(`
      CREATE TEMP TRIGGER fail_sign_cmd_receipt_w330
      BEFORE INSERT ON command_receipt
      WHEN NEW.operation = 'clinical-changeset.sign'
      BEGIN
        SELECT RAISE(ABORT, 'injected sign command receipt failure');
      END
    `)
    const proposal = s.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    proposal.setTestHooks?.({
      onBeforeGroupCommit: ({ groupId }) => {
        if (groupId === labGroup.groupId) throw new Error('合成内部组提交异常')
      },
    })

    const signRes = await s.sign(preview.rev, selectedGroupIds, preview.payloadDigest)
    proposal.setTestHooks?.(undefined)
    s.runtime.database.driver.exec('DROP TRIGGER fail_sign_cmd_receipt_w330')
    expect(signRes.status, await signRes.clone().text()).toBe(500)

    const afterAbort = await s.read()
    expect(afterAbort.status).toBe('attention-required')
    expect(afterAbort.attentionReason).toBe('group-failed')
    expect(afterAbort.groups.find(g => g.groupId === labGroup.groupId)?.status).toBe('failed')
    expect(afterAbort.groups.find(g => g.groupId === rxGroup.groupId)?.status).toBe('draft')

    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const auditQuery = new AuditQuery(s.runtime.database)
    const failedSignAuditEvents = auditQuery.list(scope)
      .filter(entry => entry.operation === 'clinical-changeset.sign' && entry.outcome === 'failed')
      .map(entry => fhirResourceSchema.parse(s.runtime.fhir.read(scope, 'AuditEvent', entry.auditId)))
    expect(failedSignAuditEvents).toContainEqual(expect.objectContaining({
      entity: expect.arrayContaining([expect.objectContaining({
        role: { text: 'clinical-changeset-sign' },
        what: {
          identifier: expect.objectContaining({
            value: `ClinicalChangeset/${afterAbort.changesetId}`,
          }),
        },
        detail: expect.arrayContaining([
          { type: { text: 'interruptedGroupIds' }, valueString: labGroup.groupId },
        ]),
      })]),
    }))
    expect(auditQuery.verifyChain(scope).ok).toBe(true)

    const retryRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      groupId: labGroup.groupId,
      action: 'retry-original-key',
      expectedGroupStatus: 'failed',
    })
    expect(retryRes.status, await retryRes.clone().text()).toBe(200)
    const retried = recoverClinicalChangesetResponseSchema.parse(await retryRes.json()).data
    expect(retried.group.status).toBe('committed')
    expect(retried.changeset.status).toBe('open')

    const detailRes = await s.runtime.app.request(`/api/his/v1/doctor/cases/${s.encounter.caseId}`, {
      headers: { cookie: s.doctor },
    })
    const detail = doctorCaseDetailSchema.parse(await detailRes.json())
    expect(detail.laboratoryRequests?.requests).toHaveLength(1)
  })

  it('结构化指令组 executing 期间内层失败收口抛错：abortStuckSignRun 置 failed 且变更进 attention-required，零回执残留', async () => {
    const s = await setupOutpatient({ mode: 'directive-rx' })
    const base = await s.signNoteAndDiagnosis()

    const editRes = await s.edit(base.rev, [{
      groupKind: 'prescription-sheet',
      operations: [{
        kind: 'upsert-row',
        fieldPath: 'prescription.items',
        rowId: 'rx-1',
        value: {
          catalogItemId: 'medication-oseltamivir',
          doseText: '75 mg',
          frequencyCode: 'BID',
          routeCode: 'PO',
          quantity: 10,
          courseDays: 5,
        },
      }],
    }])
    const drafted = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const rxGroup = drafted.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    const preview = await s.previewSign(drafted.rev, [rxGroup.groupId])

    s.runtime.database.driver.exec(`
      CREATE TEMP TRIGGER fail_directive_inner_catch_w330
      BEFORE UPDATE ON clinical_changeset_group
      WHEN NEW.group_id = '${rxGroup.groupId}' AND NEW.status = 'failed'
        AND json_extract(NEW.error_json, '$.reason') IS NOT 'unexpected-sign-error'
      BEGIN
        SELECT RAISE(ABORT, 'injected inner catch failure');
      END
    `)
    const proposal = s.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    proposal.setTestHooks?.({
      onBeforeGroupCommit: ({ groupId }) => {
        if (groupId === rxGroup.groupId) throw new Error('合成结构化指令提交失败')
      },
    })

    const signRes = await s.sign(preview.rev, [rxGroup.groupId], preview.payloadDigest)
    proposal.setTestHooks?.(undefined)
    s.runtime.database.driver.exec('DROP TRIGGER fail_directive_inner_catch_w330;')
    expect(signRes.status, await signRes.clone().text()).toBe(500)

    const afterAbort = await s.read()
    expect(afterAbort.status).toBe('attention-required')
    expect(afterAbort.attentionReason).toBe('group-failed')
    expect(afterAbort.groups.find(g => g.groupId === rxGroup.groupId)).toMatchObject({
      status: 'failed',
      executionBinding: 'structured-directive',
      directiveReceipt: null,
    })

    const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const auditQuery = new AuditQuery(s.runtime.database)
    const directiveAbortAuditEvents = auditQuery.list(scope)
      .filter(entry => entry.operation === 'clinical-changeset.sign' && entry.outcome === 'failed')
      .map(entry => fhirResourceSchema.parse(s.runtime.fhir.read(scope, 'AuditEvent', entry.auditId)))
    expect(directiveAbortAuditEvents).toContainEqual(expect.objectContaining({
      entity: expect.arrayContaining([expect.objectContaining({
        role: { text: 'clinical-changeset-sign' },
        detail: expect.arrayContaining([
          { type: { text: 'interruptedGroupIds' }, valueString: rxGroup.groupId },
        ]),
      })]),
    }))
    expect(auditQuery.verifyChain(scope).ok).toBe(true)
  })

  it('启动恢复兜底扫描变更已为 open 但仍残留孤立外部 executing 组，重启恢复后冻结对账且原键重试零重复执行', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clinmesh-w3-30-restart-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'his.sqlite')

    const adapter = createReferenceExternalClinicalWriteAdapter()
    const submitSpy = vi.spyOn(adapter, 'submitCommand')
    const s = await setupOutpatient({
      mode: 'external-rx',
      databasePath: dbPath,
      externalWriteAdapter: adapter,
    })
    const base = await s.signNoteAndDiagnosis()

    const editRes = await s.edit(base.rev, [{
      groupKind: 'prescription-sheet',
      operations: [{
        kind: 'upsert-row',
        fieldPath: 'prescription.items',
        rowId: 'rx-1',
        value: {
          catalogItemId: 'medication-oseltamivir',
          doseText: '75 mg',
          frequencyCode: 'BID',
          routeCode: 'PO',
          quantity: 10,
          courseDays: 5,
        },
      }],
    }])
    const drafted = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const rxGroup = drafted.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    const preview = await s.previewSign(drafted.rev, [rxGroup.groupId])

    const proposal = s.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    proposal.setTestHooks?.({
      onBeforeExternalSubmit: () => {
        // 模拟旧版 P1-2 遗留的孤立状态：在外部组处于 executing 时变更被错误写回 open，随后执行中断
        s.runtime.database.driver.prepare(`
          UPDATE clinical_changeset
          SET status = 'open', execution_run_id = NULL, execution_started_at = NULL, attention_reason = NULL
          WHERE changeset_id = ?
        `).run(drafted.changesetId)
        throw new Error('模拟旧版异常中断')
      },
    })
    await s.sign(preview.rev, [rxGroup.groupId], preview.payloadDigest)
    proposal.setTestHooks?.(undefined)

    // 确认重启前确实是变更 open + 外部组孤立 executing
    const beforeRestart = await s.read()
    expect(beforeRestart.status).toBe('open')
    expect(beforeRestart.groups.find(g => g.groupId === rxGroup.groupId)?.status).toBe('executing')

    const caseId = s.encounter.caseId
    const closeIdx = closeFns.indexOf(s.closeFn)
    if (closeIdx >= 0) closeFns.splice(closeIdx, 1)
    await s.runtime.close()

    // 真实重启 runtime，启动阶段自动执行 recoverExecutingChangesetsOnStartup
    const adapter2 = createReferenceExternalClinicalWriteAdapter()
    const submitSpy2 = vi.spyOn(adapter2, 'submitCommand')
    const restarted = await createClinMeshRuntimeWithTestRoleClient({
      authBaseUrl: 'http://localhost',
      authSecret: 'w3-30-test-secret-at-least-thirty-two-characters',
      cursorSecret: 'w3-30-cursor-secret-at-least-thirty-two-characters',
      databasePath: dbPath,
      demoPassword: PASSWORD,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      assembly: {
        capabilityScope: 'specialist-lite',
        paymentGatePolicy: 'waived',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'outpatient',
          'clinical-evidence',
          'cds',
          'clinical-proposal',
        ],
        externalPorts: [{
          token: EXTERNAL_CLINICAL_WRITE_PORT,
          implementation: adapter2,
          providerModuleId: 'external',
        }],
      },
    })
    closeFns.push(() => restarted.close())

    const doctor2 = await signIn(restarted, 'doctor@demo.clinmesh.local', PASSWORD)
    const readRes = await restarted.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`,
      { headers: { cookie: doctor2 } },
    )
    expect(readRes.status).toBe(200)
    const recovered = readClinicalChangesetResponseSchema.parse(await readRes.json()).changeset!
    expect(recovered.status).toBe('attention-required')
    expect(recovered.attentionReason).toBe('outcome-ambiguous')
    expect(recovered.groups.find(g => g.groupId === rxGroup.groupId)).toMatchObject({
      status: 'ambiguous',
      reconciliationState: 'frozen',
    })

    // 幂等性验证
    const restartedProposal = restarted.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    expect(restartedProposal.recoverExecutingChangesetsOnStartup!()).toEqual({
      recoveredChangesetCount: 0,
      interruptedInternalGroupCount: 0,
      interruptedExternalGroupCount: 0,
      revertedQueuedGroupCount: 0,
    })

    const verdictRes = await restarted.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctor2),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseId,
          groupId: rxGroup.groupId,
          action: 'reconcile-verdict',
          reconciliationVerdict: 'confirmed-not-applied',
          expectedGroupStatus: 'ambiguous',
        },
      }),
    })
    expect(verdictRes.status, await verdictRes.clone().text()).toBe(200)

    const retryRes = await restarted.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctor2),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseId,
          groupId: rxGroup.groupId,
          action: 'retry-original-key',
          expectedGroupStatus: 'failed',
        },
      }),
    })
    expect(retryRes.status, await retryRes.clone().text()).toBe(200)
    expect(recoverClinicalChangesetResponseSchema.parse(await retryRes.json()).data.group.status).toBe('committed')
    expect(submitSpy2).toHaveBeenCalledTimes(1)
    expect(submitSpy).toHaveBeenCalledTimes(0)
  })

  it('启动恢复兜底扫描变更已为 open 但残留孤立内部 executing 组，恢复为 failed + attention-required 并支持原键重试零重复', async () => {
    const s = await setupOutpatient()
    const base = await s.signNoteAndDiagnosis()

    const editRes = await s.edit(base.rev, [{
      groupKind: 'investigation-batch',
      investigationKind: 'laboratory',
      operations: [{
        kind: 'upsert-row',
        fieldPath: 'investigation.items',
        rowId: 'lab-1',
        value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
      }],
    }])
    const drafted = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const labGroup = drafted.groups.find(g => g.groupKind === 'investigation-batch' && g.status === 'draft')!
    const preview = await s.previewSign(drafted.rev, [labGroup.groupId])

    const proposal = s.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    proposal.setTestHooks?.({
      onBeforeGroupCommit: () => { throw new Error('合成初次失败') },
    })
    const signRes = await s.sign(preview.rev, [labGroup.groupId], preview.payloadDigest)
    proposal.setTestHooks?.(undefined)
    expect(signRes.status, await signRes.clone().text()).toBe(200)

    s.runtime.database.driver.prepare(`
      UPDATE clinical_changeset
      SET status = 'open', execution_run_id = NULL, execution_started_at = NULL, attention_reason = NULL
      WHERE changeset_id = ?
    `).run(drafted.changesetId)
    s.runtime.database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET status = 'executing', error_json = NULL
      WHERE changeset_id = ? AND group_id = ?
    `).run(drafted.changesetId, labGroup.groupId)

    const summary = proposal.recoverExecutingChangesetsOnStartup!()
    expect(summary).toEqual({
      recoveredChangesetCount: 1,
      interruptedInternalGroupCount: 1,
      interruptedExternalGroupCount: 0,
      revertedQueuedGroupCount: 0,
    })

    const recovered = await s.read()
    expect(recovered.status).toBe('attention-required')
    expect(recovered.attentionReason).toBe('group-failed')
    expect(recovered.groups.find(g => g.groupId === labGroup.groupId)?.status).toBe('failed')

    const retryRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      groupId: labGroup.groupId,
      action: 'retry-original-key',
      expectedGroupStatus: 'failed',
    })
    expect(retryRes.status, await retryRes.clone().text()).toBe(200)
    expect(recoverClinicalChangesetResponseSchema.parse(await retryRes.json()).data.group.status).toBe('committed')

    const detailRes = await s.runtime.app.request(`/api/his/v1/doctor/cases/${s.encounter.caseId}`, {
      headers: { cookie: s.doctor },
    })
    expect(doctorCaseDetailSchema.parse(await detailRes.json()).laboratoryRequests?.requests).toHaveLength(1)
  })

  it('旧签批批次晚到抛出 StaleExternalLeaseError 时，abortStuckSignRun 按 runId 隔离且不干扰正在执行的新重试批次', async () => {
    const adapter = createReferenceExternalClinicalWriteAdapter()
    const origSubmit = adapter.submitCommand.bind(adapter)
    let releaseAttempt1!: () => void
    let markAttempt1Entered!: () => void
    const attempt1Entered = new Promise<void>((resolve) => { markAttempt1Entered = resolve })
    const attempt1Gate = new Promise<void>((resolve) => { releaseAttempt1 = resolve })
    let releaseAttempt2!: () => void
    let markAttempt2Entered!: () => void
    const attempt2Entered = new Promise<void>((resolve) => { markAttempt2Entered = resolve })
    const attempt2Gate = new Promise<void>((resolve) => { releaseAttempt2 = resolve })

    let callIndex = 0
    adapter.submitCommand = async (req) => {
      callIndex += 1
      if (callIndex === 1) {
        markAttempt1Entered()
        await attempt1Gate
        return origSubmit(req)
      }
      markAttempt2Entered()
      await attempt2Gate
      return origSubmit(req)
    }

    const s = await setupOutpatient({
      mode: 'external-rx',
      externalWriteAdapter: adapter,
    })
    const base = await s.signNoteAndDiagnosis()

    const editRes = await s.edit(base.rev, [{
      groupKind: 'prescription-sheet',
      operations: [{
        kind: 'upsert-row',
        fieldPath: 'prescription.items',
        rowId: 'rx-1',
        value: {
          catalogItemId: 'medication-oseltamivir',
          doseText: '75 mg',
          frequencyCode: 'BID',
          routeCode: 'PO',
          quantity: 10,
          courseDays: 5,
        },
      }],
    }])
    const drafted = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const rxGroup = drafted.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    const preview = await s.previewSign(drafted.rev, [rxGroup.groupId])

    // 1. 启动第 1 批签批（runId #1, leaseVersion = 1）并暂停在外部端口
    const attempt1Promise = s.sign(preview.rev, [rxGroup.groupId], preview.payloadDigest)
    await attempt1Entered

    // 2. 启动恢复冻结 -> 人工核实未执行 -> 启动第 2 批原键重试（runId #2, leaseVersion = 2）并暂停
    const proposal = s.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    expect(proposal.recoverExecutingChangesetsOnStartup!().interruptedExternalGroupCount).toBe(1)

    const verdictRes = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      groupId: rxGroup.groupId,
      action: 'reconcile-verdict',
      reconciliationVerdict: 'confirmed-not-applied',
      expectedGroupStatus: 'ambiguous',
    })
    expect(verdictRes.status).toBe(200)

    const attempt2Promise = s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      groupId: rxGroup.groupId,
      action: 'retry-original-key',
      expectedGroupStatus: 'failed',
    })
    await attempt2Entered

    // 3. 放行晚到的 attempt1 -> 命中 StaleExternalLeaseError -> 409 CHANGESET_FENCING_LOST，
    //    其外层 abortStuckSignRun 绝不可干扰正在执行的 attempt2！
    releaseAttempt1()
    const attempt1Res = await attempt1Promise
    expect(attempt1Res.status).toBe(409)
    expect(apiErrorSchema.parse(await attempt1Res.json()).error.code).toBe('CHANGESET_FENCING_LOST')

    // 确认 attempt2 仍平稳处于 executing
    const midState = await s.read()
    expect(midState.status).toBe('executing')
    expect(midState.groups.find(g => g.groupId === rxGroup.groupId)?.status).toBe('executing')

    // 4. 放行 attempt2 -> 正常提交成功
    releaseAttempt2()
    const attempt2Res = await attempt2Promise
    expect(attempt2Res.status, await attempt2Res.clone().text()).toBe(200)
    expect(recoverClinicalChangesetResponseSchema.parse(await attempt2Res.json()).data.group.status).toBe('committed')
  })
})
