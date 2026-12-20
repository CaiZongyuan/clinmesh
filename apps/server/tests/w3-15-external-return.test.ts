import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changesetReturnHistorySchema, editClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema, readClinicalChangesetResponseSchema, recoverClinicalChangesetResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { apiErrorSchema, encounterCompletionPreviewSchema, createPatientResponseSchema, directIntakeResponseSchema, registrationCatalogSchema } from '@clinmesh/contracts/his'
import { z } from 'zod'
import { afterEach, expect, it, vi } from 'vitest'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/index.ts'
import { createReferenceExternalClinicalWriteAdapter } from '../src/adapters/index.ts'
import { EXTERNAL_CLINICAL_WRITE_PORT } from '../src/kernel/index.ts'
import type { ClinMeshSliceRuntime } from '../src/runtime.ts'
import { structuredClinicalDocument } from './fixtures/outpatient-workflow-http-helpers.ts'
import { createClinMeshRuntimeWithTestRoleClient } from './fixtures/request-role.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const PASSWORD = 'ClinMesh-W3-15-Synthetic-Password-Aa1!'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-downstream-external-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const adapter = createReferenceExternalClinicalWriteAdapter()
  const runtime = await createClinMeshRuntimeWithTestRoleClient({ authBaseUrl: 'http://localhost', authSecret: 'w3-15-test-secret-at-least-thirty-two-characters',
    cursorSecret: 'w3-15-cursor-secret-at-least-thirty-two-characters', databasePath: join(directory, 'his.sqlite'), demoPassword: PASSWORD,
    migrationMode: 'apply', trustedOrigins: ['http://localhost'], passwordHasher: FAST_TEST_PASSWORD_HASHER, skipStartupExamVerification: true,
    dataGovernance: { runtimeDataDir: directory, syncOnBoot: false }, assembly: { capabilityScope: 'specialist-lite', paymentGatePolicy: 'waived',
      enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'outpatient', 'clinical-evidence', 'cds', 'clinical-proposal'],
      externalPorts: [{ token: EXTERNAL_CLINICAL_WRITE_PORT, implementation: adapter, providerModuleId: 'external' }] } })
  cleanups.push(() => runtime.close())
  const login = async (email: string) => {
    const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ email, password: PASSWORD }) })
    expect(response.status).toBe(200)
    return response.headers.get('set-cookie')!.split(';', 1)[0]!
  }
  const doctor = await login('doctor@demo.clinmesh.local'), registrar = await login('registrar@demo.clinmesh.local')
  const post = async (cookie: string, path: string, body: unknown) => runtime.app.request(path, { method: 'POST', headers: {
    cookie, 'content-type': 'application/json', origin: 'http://localhost', 'idempotency-key': randomUUID(),
  }, body: JSON.stringify(body) })
  const patientResponse = await post(registrar, '/api/his/v1/patients', { expectedVersions: {}, input: {
    birthDate: '1988-06-15', gender: 'male', identifier: `W315-EXT-${randomUUID()}`, name: '外部退回合成患者',
  } })
  expect(patientResponse.status).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientResponse.json()).data.patient
  const catalog = registrationCatalogSchema.parse(await (await runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: registrar } })).json())
  const intakeResponse = await post(doctor, '/api/his/v1/outpatient/cases/actions/direct-intake', { expectedVersions: { [`Patient/${patient.id}`]: patient.versionId }, input: {
    departmentId: catalog.departments[0]!.id, locationId: catalog.locations[0]!.id, patientId: patient.id, visitDate: catalog.virtualDate,
    visitTypeId: catalog.visitTypes[0]!.id, intakeSource: 'direct-intake', initialStatus: 'first-visit',
  } })
  expect(intakeResponse.status, await intakeResponse.clone().text()).toBe(200)
  const encounter = directIntakeResponseSchema.parse(await intakeResponse.json()).data
  const fields = { chiefComplaint: structuredClinicalDocument.chiefComplaint, presentIllness: structuredClinicalDocument.historyOfPresentIllness,
    physicalExamination: structuredClinicalDocument.physicalExamination, assessment: structuredClinicalDocument.assessment,
    disposition: structuredClinicalDocument.disposition, followUp: structuredClinicalDocument.followUp }
  const editedResponse = await post(doctor, '/api/his/v1/clinical-changesets/actions/edit', { input: {
    subjectKind: 'outpatient', subjectId: encounter.caseId, expectedRev: 0, edits: [
      { groupKind: 'clinical-note', operations: Object.entries(fields).map(([key, value]) => ({ kind: 'set', fieldPath: `clinicalNote.${key}`, value })) },
      { groupKind: 'diagnosis-set', operations: [{ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1', value: { catalogItemId: 'diagnosis-influenza', role: 'primary' } }] },
      { groupKind: 'prescription-sheet', operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: { catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10, courseDays: 5 } }] },
    ],
  } })
  expect(editedResponse.status, await editedResponse.clone().text()).toBe(200)
  const draft = editClinicalChangesetResponseSchema.parse(await editedResponse.json()).data.changeset
  const signInput = { subjectKind: 'outpatient', subjectId: encounter.caseId, expectedRev: draft.rev, selectedGroupIds: draft.groups.map(group => group.groupId) }
  const previewResponse = await post(doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', { input: signInput })
  expect(previewResponse.status, await previewResponse.clone().text()).toBe(200)
  const preview = previewClinicalChangesetSignResponseSchema.parse(await previewResponse.json())
  const signedResponse = await post(doctor, '/api/his/v1/clinical-changesets/actions/sign', { input: { ...signInput, expectedRev: preview.rev, previewDigest: preview.payloadDigest } })
  expect(signedResponse.status, await signedResponse.clone().text()).toBe(200)
  const signed = signClinicalChangesetResponseSchema.parse(await signedResponse.json()).data
  expect(signed.outcome, JSON.stringify(signed.groups)).toBe('committed')
  const group = signed.groups.find(group => group.groupKind === 'prescription-sheet')!
  const read = async () => readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encounter.caseId}`, { headers: { cookie: doctor } })).json()).changeset!
  const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
  const ingest = async (raw: unknown) => runtime.inboundReliability.ingestRawMessage({ ...scope, portKey: 'external-clinical-write', sourceSystem: 'reference-hospital-clinical-write', rawPayload: JSON.stringify(raw) })
  return { runtime: runtime as ClinMeshSliceRuntime, adapter, doctor, registrar, post, read, scope, ingest, encounter, group }
}

async function advanceMinute(s: Awaited<ReturnType<typeof setup>>) {
  const clock = s.runtime.businessClock
  clock.advanceTo(s.scope, new Date(Date.parse(clock.now(s.scope)) + 60_000).toISOString())
  await clock.waitForDueWork(s.scope)
}

it.each(['推送', '在途查询'])('完成推送后收到更高序号退回只记一次更正，保留完诊资格并拒绝重签：%s', async channel => {
  const s = await setup()
  const key = s.group.executionIdempotencyKey!
  const submit = vi.spyOn(s.adapter, 'submitCommand')
  const completed = s.adapter.transitionDownstreamStatus(key, { status: 'completed', stateSequence: 3, updatedAt: '2026-08-24T03:00:00.000Z' })
  const returned = s.adapter.returnSubmission(key, { returnReason: '核实已执行剂量', returnedBy: '医院药房', stateSequence: 5 })
  const lookup = s.adapter.lookupReceipt.bind(s.adapter)
  const queries = vi.spyOn(s.adapter, 'lookupReceipt')
  if (channel === '在途查询') {
    queries.mockImplementation(async input => {
      const result = await lookup(input)
      if (input.idempotencyKey === key) await s.ingest(completed.envelope)
      return result
    })
    await advanceMinute(s)
  } else {
    expect(await s.ingest(completed.envelope)).toMatchObject({ outcome: 'accepted' })
    expect(await s.ingest(returned.envelope)).toMatchObject({ outcome: 'accepted' })
  }
  const corrected = await s.read()
  expect(corrected).toMatchObject({ status: 'open', attentionReason: null })
  const group = corrected.groups.find(g => g.groupId === s.group.groupId)!
  expect(group).toMatchObject({ status: 'committed', downstreamStatus: 'completed', downstreamStatusSeq: 3,
    returnHistory: [{ downstreamStatusSeq: 5, returnResolution: 'correction', returnedBy: '医院药房', downstreamReason: '核实已执行剂量' }] })
  expect(await s.ingest(returned.envelope)).toMatchObject({ outcome: channel === '推送' ? 'duplicate' : 'ignored-stale' })
  const stale = s.adapter.returnSubmission(key, { returnReason: '旧理由', returnedBy: '医院药房', stateSequence: 4 })
  expect(await s.ingest(stale.envelope)).toMatchObject({ outcome: 'ignored-stale' })
  await advanceMinute(s)
  expect(queries.mock.calls.filter(([input]) => input.idempotencyKey === key)).toHaveLength(channel === '推送' ? 0 : 1)
  expect((await s.read()).groups.find(g => g.groupId === group.groupId)).toEqual(group)
  const audit = s.runtime.database.driver.prepare(`
    SELECT json_extract(d.value, '$.valueString') AS snapshot FROM fhir_resource r
    JOIN json_each(r.content_json, '$.entity') e JOIN json_each(e.value, '$.detail') d
    WHERE r.resource_type = 'AuditEvent' AND json_extract(d.value, '$.type.text') = 'downstream-correction'
  `).all()
  expect(audit).toEqual([{ snapshot: JSON.stringify(group.returnHistory![0]) }])
  const completion = await s.runtime.app.request(`/api/his/v1/encounters/${s.encounter.encounterId}/completion`, { headers: { cookie: s.doctor } })
  expect(encounterCompletionPreviewSchema.parse(await completion.json()).canComplete).toBe(true)
  for (const downstreamStatusSeq of [3, 5]) {
    const edit = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/edit', { input: {
      subjectKind: 'outpatient', subjectId: s.encounter.caseId, expectedRev: corrected.rev,
      edits: [{ groupKind: 'prescription-sheet', returnSource: { changesetId: corrected.changesetId, groupId: group.groupId, downstreamStatusSeq },
        operations: Object.entries(group.payload).map(([field, value]) => ({ kind: 'set', fieldPath: `prescription.${field}`, value })) }],
    } })
    expect(edit.status).toBe(409)
    expect(apiErrorSchema.parse(await edit.json()).error.code).toBe('CHANGESET_GROUP_MISMATCH')
  }
  const myItems = await s.runtime.app.request('/api/his/v1/clinical-changesets/my-items', { headers: { cookie: s.doctor } })
  expect(myItems.status).toBe(200)
  expect((await myItems.json() as { items: unknown[] }).items).toEqual([])
  const discard = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', {
    input: {
      subjectKind: 'outpatient',
      subjectId: s.encounter.caseId,
      groupId: group.groupId,
      expectedGroupStatus: 'committed',
      action: 'discard',
    },
  })
  expect(discard.status).toBe(409)
  expect(submit).not.toHaveBeenCalled()
})

it('退回更正必须注明退回方，取消更正省略退回方', () => {
  const correction = { downstreamStatus: 'returned', downstreamStatusSeq: 5, downstreamSource: 'external-system',
    downstreamReason: '核对剂量', downstreamUpdatedAt: '2026-08-24T05:00:00.000Z', returnResolution: 'correction' }
  expect(changesetReturnHistorySchema.safeParse([correction]).success).toBe(false)
  expect(changesetReturnHistorySchema.safeParse([{ ...correction, returnedBy: '  ' }]).success).toBe(false)
  expect(changesetReturnHistorySchema.safeParse([{ ...correction, downstreamStatus: 'cancelled', returnedBy: '药房' }]).success).toBe(false)
})

it('再次完成不覆盖既有更正，两次退回各保留一条历史与审计', async () => {
  const s = await setup()
  const key = s.group.executionIdempotencyKey!
  for (const [completedSeq, returnedSeq] of [[3, 5], [6, 7]] as const) {
    const completed = s.adapter.transitionDownstreamStatus(key, {
      status: 'completed', stateSequence: completedSeq, updatedAt: `2026-08-24T0${completedSeq}:00:00.000Z`,
    })
    expect(await s.ingest(completed.envelope)).toMatchObject({ outcome: 'accepted' })
    const returned = s.adapter.returnSubmission(key, { returnReason: `更正 ${returnedSeq}`, returnedBy: '医院药房', stateSequence: returnedSeq })
    expect(await s.ingest(returned.envelope)).toMatchObject({ outcome: 'accepted' })
    expect(await s.ingest(returned.envelope)).toMatchObject({ outcome: 'duplicate' })
  }
  const group = (await s.read()).groups.find(g => g.groupId === s.group.groupId)!
  expect(group.downstreamStatusSeq).toBe(3)
  expect(group.returnHistory?.map(item => item.downstreamStatusSeq)).toEqual([5, 7])
  const snapshots = s.runtime.database.driver.prepare(`
    SELECT json_extract(d.value, '$.valueString') FROM fhir_resource r
    JOIN json_each(r.content_json, '$.entity') e JOIN json_each(e.value, '$.detail') d
    WHERE r.resource_type = 'AuditEvent' AND json_extract(d.value, '$.type.text') = 'downstream-correction'
  `).pluck().all()
  expect(snapshots).toHaveLength(2)
  expect(snapshots).toEqual(expect.arrayContaining(group.returnHistory!.map(item => JSON.stringify(item))))
})

it.each(['推送', '在途查询'])('重复完成推进序号后忽略旧退回：%s', async channel => {
  const s = await setup()
  const key = s.group.executionIdempotencyKey!
  const first = s.adapter.transitionDownstreamStatus(key, { status: 'completed', stateSequence: 3, updatedAt: '2026-08-24T03:00:00.000Z' })
  const staleReturn = () => s.adapter.returnSubmission(key, { returnReason: '过期退回', returnedBy: '医院药房', stateSequence: 5 })
  const pushCompletions = async () => {
    const latest = s.adapter.transitionDownstreamStatus(key, { status: 'completed', stateSequence: 6, updatedAt: '2026-08-24T06:00:00.000Z' })
    expect(await s.ingest(first.envelope)).toMatchObject({ outcome: 'accepted' })
    expect(await s.ingest(latest.envelope)).toMatchObject({ outcome: 'accepted' })
  }
  if (channel === '推送') {
    await pushCompletions()
    expect(await s.ingest(staleReturn().envelope)).toMatchObject({ outcome: 'ignored-stale' })
  } else {
    const lookup = s.adapter.lookupReceipt.bind(s.adapter)
    const queries = vi.spyOn(s.adapter, 'lookupReceipt').mockImplementation(async input => {
      const result = await lookup(input)
      if (input.idempotencyKey !== key) return result
      const delayed = { ...result, downstreamStatus: { status: 'returned' as const, stateSequence: 5,
        updatedAt: '2026-08-24T05:00:00.000Z', returnedAt: '2026-08-24T05:00:00.000Z', returnReason: '过期退回', returnedBy: '医院药房' } }
      await pushCompletions()
      return delayed
    })
    await advanceMinute(s)
    expect(queries.mock.calls.filter(([input]) => input.idempotencyKey === key)).toHaveLength(1)
  }
  const group = (await s.read()).groups.find(g => g.groupId === s.group.groupId)!
  expect(group).toMatchObject({
    downstreamStatus: 'completed', downstreamStatusSeq: 3, downstreamUpdatedAt: '2026-08-24T03:00:00.000Z',
  })
  expect(group.returnHistory).toBeUndefined()
  const submit = vi.spyOn(s.adapter, 'submitCommand')
  const cancel = s.adapter.transitionDownstreamStatus(key, { status: 'cancelled', stateSequence: 7,
    updatedAt: '2026-08-24T07:00:00.000Z', reason: '执行后取消通知' })
  expect(await s.ingest(cancel.envelope)).toMatchObject({ outcome: 'accepted' })
  expect(await s.ingest(cancel.envelope)).toMatchObject({ outcome: 'duplicate' })
  const corrected = await s.read()
  expect(corrected).toMatchObject({ status: 'open', attentionReason: null })
  expect(corrected.groups.find(g => g.groupId === group.groupId)).toEqual({ ...group, returnHistory: [{
    downstreamStatus: 'cancelled', downstreamStatusSeq: 7, downstreamUpdatedAt: '2026-08-24T07:00:00.000Z',
    downstreamReason: '执行后取消通知', downstreamSource: 'external-system', returnResolution: 'correction',
  }] })
  expect(submit).not.toHaveBeenCalled()
})

it('执行前查询退回仍可放弃，后续查询确认完成即停止轮询', async () => {
  const s = await setup()
  const key = s.group.executionIdempotencyKey!
  const lookup = vi.spyOn(s.adapter, 'lookupReceipt')
  s.adapter.returnSubmission(key, { returnReason: '核实疗程', returnedBy: '医院药房', stateSequence: 2 })
  await advanceMinute(s)
  expect(await s.read()).toMatchObject({ status: 'attention-required', attentionReason: 'downstream-returned' })
  const response = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', { input: {
    subjectKind: 'outpatient', subjectId: s.encounter.caseId, groupId: s.group.groupId, expectedGroupStatus: 'committed', action: 'discard',
  } })
  expect(response.status).toBe(200)
  expect(recoverClinicalChangesetResponseSchema.parse(await response.json()).data).toMatchObject({ action: 'discard', groupId: s.group.groupId })
  s.adapter.transitionDownstreamStatus(key, { status: 'completed', stateSequence: 3, updatedAt: '2026-08-24T04:00:00.000Z' })
  await advanceMinute(s)
  expect((await s.read()).groups.find(g => g.groupId === s.group.groupId)).toMatchObject({
    downstreamStatus: 'completed', returnHistory: [{ returnResolution: 'abandoned', downstreamReason: '核实疗程' }],
  })
  await advanceMinute(s)
  expect(lookup.mock.calls.filter(([input]) => input.idempotencyKey === key)).toHaveLength(2)
})

it('医院推送经内核入站更新组，乱序不回退，坏报文进入死信', async () => {
  const s = await setup()
  const returned = s.adapter.returnSubmission(s.group.executionIdempotencyKey!, { returnReason: '医院审方退回', returnedBy: '医院药房', stateSequence: 3 })
  expect(await s.ingest(returned.envelope)).toMatchObject({ outcome: 'accepted' })
  expect(await s.read()).toMatchObject({ status: 'attention-required', attentionReason: 'downstream-returned' })
  expect((await s.read()).groups.find(group => group.groupId === s.group.groupId)).toMatchObject({ status: 'committed', downstreamStatus: 'returned', downstreamStatusSeq: 3, downstreamReason: '医院审方退回' })
  const completion = await s.runtime.app.request(`/api/his/v1/encounters/${s.encounter.encounterId}/completion`, { headers: { cookie: s.doctor } })
  const blocked = encounterCompletionPreviewSchema.parse(await completion.json())
  expect(blocked.canComplete).toBe(false)
  expect(blocked.items).toContainEqual(expect.objectContaining({ code: 'medication-conclusion-recorded', status: 'incomplete' }))
  const complete = await s.post(s.doctor, `/api/his/v1/encounters/${s.encounter.encounterId}/actions/complete`, {
    input: {}, expectedVersions: { [`Encounter/${s.encounter.encounterId}`]: blocked.encounterVersion },
  })
  expect(complete.status).toBe(409)
  expect(apiErrorSchema.parse(await complete.json())).toMatchObject({ error: { code: 'ENCOUNTER_COMPLETION_BLOCKED' } })
  const stale = s.adapter.transitionDownstreamStatus(s.group.executionIdempotencyKey!, { status: 'accepted', stateSequence: 2, updatedAt: '2026-08-24T01:00:00.000Z' })
  await s.ingest(stale.envelope)
  expect((await s.read()).groups.find(group => group.groupId === s.group.groupId)?.downstreamStatusSeq).toBe(3)
  if (returned.envelope.eventKind !== 'status') throw new Error('参考适配器应返回状态事件')
  const broken = { ...returned.envelope, messageId: 'bad-return', stateSequence: 4,
    payload: { ...returned.envelope.payload, downstreamStatus: { ...returned.envelope.payload!.downstreamStatus, returnReason: ' ' } } }
  expect(await s.ingest(broken)).toMatchObject({ outcome: 'dead-lettered' })
})

it.each(['并发放弃', '冻结后来源失效', '在途来源失效'])('重签拒绝跨就诊、重复创建及已处理的来源：%s', async race => {
  const s = await setup()
  await s.ingest(s.adapter.returnSubmission(s.group.executionIdempotencyKey!, { returnReason: '核对处方', returnedBy: '药房', stateSequence: 2 }).envelope)
  const current = await s.read()
  const subject = { subjectKind: 'outpatient', subjectId: s.encounter.caseId }
  const source = { changesetId: current.changesetId, groupId: s.group.groupId, downstreamStatusSeq: 2 }
  const edit = async (returnSource: typeof source) => s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/edit', { input: {
    ...subject, expectedRev: (await s.read()).rev, edits: [{ groupKind: 'prescription-sheet', returnSource,
      operations: Object.entries(current.groups.find(g => g.groupId === source.groupId)!.payload).map(([field, value]) => ({ kind: 'set', fieldPath: `prescription.${field}`, value })) }],
  } })
  expect((await edit({ ...source, changesetId: randomUUID() })).status).toBe(409)
  expect((await edit({ ...source, downstreamStatusSeq: 1 })).status).toBe(409)
  const draft = editClinicalChangesetResponseSchema.parse(await (await edit(source)).json()).data.changeset
  expect((await edit(source)).status).toBe(409)
  const input = { ...subject, expectedRev: draft.rev, selectedGroupIds: draft.groups.filter(g => g.status === 'draft').map(g => g.groupId) }
  const preview = previewClinicalChangesetSignResponseSchema.parse(await (await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', { input })).json())
  if (race === '在途来源失效') {
    const send = s.adapter.submitCommand.bind(s.adapter)
    let receiptId = ''
    const submit = vi.spyOn(s.adapter, 'submitCommand').mockImplementationOnce(async command => {
      const result = await send(command)
      if (result.status === 'submitted') receiptId = result.externalReceiptId
      const newer = s.adapter.returnSubmission(s.group.executionIdempotencyKey!, { returnReason: '再次退回', returnedBy: '药房', stateSequence: 3 })
      expect(await s.ingest(newer.envelope)).toMatchObject({ outcome: 'accepted' })
      return result
    })
    const response = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', { input: { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest } })
    expect(receiptId).not.toBe('')
    expect(response.status, await response.clone().text()).toBe(200)
    const signed = signClinicalChangesetResponseSchema.parse(await response.json()).data
    const key = submit.mock.calls[0]![0].idempotencyKey
    expect(signed.groups[0]).toMatchObject({ status: 'ambiguous', reconciliationState: 'frozen', executionIdempotencyKey: key, receipt: { externalReceiptId: receiptId } })
    const groupId = input.selectedGroupIds[0]!
    const frozen = (await s.read()).groups.find(g => g.groupId === groupId)
    expect(frozen).toMatchObject({ status: 'ambiguous', executionIdempotencyKey: key, error: { reason: 'stale-return-source' } })
    const recover = (action: string, reconciliationVerdict?: string) => s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', { input: {
      ...subject, groupId, expectedGroupStatus: 'ambiguous', action, reconciliationVerdict, reason: '核实医院回执',
    } })
    expect((await recover('retry-original-key')).status).toBe(409)
    expect((await recover('reconcile-verdict', 'confirmed-not-applied')).status).toBe(409)
    const applied = await recover('reconcile-verdict', 'confirmed-applied')
    expect(applied.status, await applied.clone().text()).toBe(200)
    expect(await applied.json()).toMatchObject({ data: { group: { status: 'committed', receipt: { externalReceiptId: receiptId, idempotencyKey: key } } } })
    const after = await s.read()
    expect(after.groups.find(g => g.groupId === source.groupId)).toMatchObject({ downstreamStatusSeq: 3, returnResolution: null, downstreamReason: '再次退回' })
    expect(after.attentionReason).toBe('downstream-returned')
    expect(submit).toHaveBeenCalledTimes(1)
    return
  }
  if (race === '冻结后来源失效') {
    const submit = vi.spyOn(s.adapter, 'submitCommand')
    const proposal = s.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    proposal.setTestHooks?.({ onBeforeExternalSubmit: async () => {
      const accepted = s.adapter.transitionDownstreamStatus(s.group.executionIdempotencyKey!, { status: 'accepted', stateSequence: 3, updatedAt: '2026-08-24T03:00:00.000Z' })
      expect(await s.ingest(accepted.envelope)).toMatchObject({ outcome: 'accepted' })
    } })
    const response = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', { input: { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest } })
    expect(submit).not.toHaveBeenCalled()
    expect(signClinicalChangesetResponseSchema.parse(await response.json()).data.outcome).toBe('partial-attention-required')
    expect((await s.read()).groups.find(g => g.groupId === source.groupId)).toMatchObject({ downstreamStatus: 'accepted', returnResolution: null })
    return
  }
  const discarded = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', { input: { ...subject, groupId: source.groupId, expectedGroupStatus: 'committed', action: 'discard' } })
  expect(discarded.status).toBe(200)
  expect(recoverClinicalChangesetResponseSchema.parse(await discarded.json()).data).toMatchObject({ action: 'discard', groupId: source.groupId })
  expect((await edit(source)).status).toBe(409)
  const signed = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', { input: { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest } })
  expect(signed.status).toBe(409)
  const after = await s.read()
  expect(after.groups.find(g => g.groupId === source.groupId)?.returnResolution).toBe('abandoned')
  expect(after.groups.filter(g => g.status === 'committed')).toHaveLength(current.groups.length)
  const stale = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', { input: { ...input, expectedRev: after.rev } })
  expect(stale.status).toBe(409)
  expect(apiErrorSchema.parse(await stale.json()).error.code).toBe('CHANGESET_GROUP_MISMATCH')
})

it('无需用药独立提交不解除同槽处方退回', async () => {
  const s = await setup()
  await s.ingest(s.adapter.returnSubmission(s.group.executionIdempotencyKey!, { returnReason: '核对处方', returnedBy: '药房', stateSequence: 2 }).envelope)
  const subject = { subjectKind: 'outpatient', subjectId: s.encounter.caseId }
  const edit = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/edit', { input: { ...subject, expectedRev: (await s.read()).rev,
    edits: [{ groupKind: 'medication-conclusion', operations: [
      { kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' },
      { kind: 'set', fieldPath: 'medicationConclusion.reason', value: '症状轻微，观察随访' },
    ] }] } })
  const draft = editClinicalChangesetResponseSchema.parse(await edit.json()).data.changeset
  const input = { ...subject, expectedRev: draft.rev, selectedGroupIds: draft.groups.filter(g => g.status === 'draft').map(g => g.groupId) }
  const preview = previewClinicalChangesetSignResponseSchema.parse(await (await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', { input })).json())
  const signed = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', { input: { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest } })
  expect(signClinicalChangesetResponseSchema.parse(await signed.json()).data.outcome).toBe('committed')
  expect((await s.read()).groups.find(g => g.groupId === s.group.groupId)?.returnResolution).toBeNull()
})

it('同槽独立检验不处理退回，明确重签只解除所选原组，另一组仍阻止完诊', async () => {
  const s = await setup()
  const subject = { subjectKind: 'outpatient', subjectId: s.encounter.caseId }
  const submit = async (groupId: string, returnSource?: unknown) => {
    const edit = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/edit', { input: {
      ...subject, expectedRev: (await s.read()).rev, edits: [{ groupId, groupKind: 'investigation-batch', investigationKind: 'laboratory', returnSource,
        operations: [{ kind: 'upsert-row', fieldPath: 'investigation.items', rowId: 'lab-1', value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' } }] }],
    } })
    expect(edit.status, await edit.clone().text()).toBe(200)
    const draft = editClinicalChangesetResponseSchema.parse(await edit.json()).data.changeset
    const input = { ...subject, expectedRev: draft.rev, selectedGroupIds: [groupId] }
    const preview = previewClinicalChangesetSignResponseSchema.parse(await (await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', { input })).json())
    if (returnSource) {
      const current = await s.read()
      expect(current.groups.find(g => g.groupId === groupId)).toMatchObject({ returnSource })
      expect(current.groups.find(g => g.groupId === 'first')?.returnResolution).toBeNull()
    }
    const signed = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', { input: { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest } })
    expect(signed.status, await signed.clone().text()).toBe(200)
    return signClinicalChangesetResponseSchema.parse(await signed.json()).data.groups[0]!
  }
  const first = await submit('first'), second = await submit('second')
  for (const group of [first, second]) {
    const returned = s.adapter.returnSubmission(group.executionIdempotencyKey!, { returnReason: '核对申请', returnedBy: '检验科', stateSequence: 2 })
    expect(await s.ingest(returned.envelope)).toMatchObject({ outcome: 'accepted' })
  }
  await submit('third')
  const pending = await s.read()
  expect(pending.groups.filter(g => g.downstreamStatus === 'returned').map(g => g.returnResolution)).toEqual([null, null])
  const replacement = await submit('replacement', { changesetId: pending.changesetId, groupId: first.groupId, downstreamStatusSeq: 2 })
  expect(replacement.executionIdempotencyKey).not.toBe(first.executionIdempotencyKey)
  const after = await s.read()
  expect(after.groups.find(g => g.groupId === first.groupId)).toMatchObject({ returnResolution: 'resubmitted', returnResolvedByGroupId: replacement.groupId })
  expect(after.groups.find(g => g.groupId === second.groupId)?.returnResolution).toBeNull()
  const path = `/api/his/v1/encounters/${s.encounter.encounterId}`
  const blocked = encounterCompletionPreviewSchema.parse(await (await s.runtime.app.request(`${path}/completion`, { headers: { cookie: s.doctor } })).json())
  const complete = await s.post(s.doctor, `${path}/actions/complete`, { input: {}, expectedVersions: { [`Encounter/${s.encounter.encounterId}`]: blocked.encounterVersion } })
  expect(complete.status).toBe(409)
  expect(apiErrorSchema.parse(await complete.json()).error.code).toBe('ENCOUNTER_COMPLETION_BLOCKED')
})

it('医院取消未处理检查阻止完诊，医生放弃后解除检查门禁', async () => {
  const s = await setup()
  const current = await s.read()
  const editResponse = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/edit', { input: {
    subjectKind: 'outpatient', subjectId: s.encounter.caseId, expectedRev: current.rev,
    edits: [{ groupKind: 'investigation-batch', investigationKind: 'laboratory', operations: [{ kind: 'upsert-row', fieldPath: 'investigation.items', rowId: 'lab-1', value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' } }] }],
  } })
  expect(editResponse.status, await editResponse.clone().text()).toBe(200)
  const draft = editClinicalChangesetResponseSchema.parse(await editResponse.json()).data.changeset
  const selectedGroupIds = draft.groups.filter(group => group.status === 'draft').map(group => group.groupId)
  const input = { subjectKind: 'outpatient', subjectId: s.encounter.caseId, expectedRev: draft.rev, selectedGroupIds }
  const previewResponse = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', { input })
  const preview = previewClinicalChangesetSignResponseSchema.parse(await previewResponse.json())
  const signResponse = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', { input: { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest } })
  expect(signResponse.status, await signResponse.clone().text()).toBe(200)
  const signed = signClinicalChangesetResponseSchema.parse(await signResponse.json()).data
  const group = signed.groups[0]!
  const cancelled = s.adapter.transitionDownstreamStatus(group.executionIdempotencyKey!, { status: 'cancelled', stateSequence: 2, updatedAt: '2026-08-24T02:00:00.000Z', reason: '执行科室取消受理' })
  await s.ingest(cancelled.envelope)
  const completion = await s.runtime.app.request(`/api/his/v1/encounters/${s.encounter.encounterId}/completion`, { headers: { cookie: s.doctor } })
  expect(encounterCompletionPreviewSchema.parse(await completion.json())).toMatchObject({ canComplete: false, items: expect.arrayContaining([expect.objectContaining({ code: 'required-reports-acknowledged', status: 'incomplete' })]) })
  const abandoned = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', { input: { subjectKind: 'outpatient', subjectId: s.encounter.caseId, groupId: group.groupId, expectedGroupStatus: 'committed', action: 'discard' } })
  expect(abandoned.status, await abandoned.clone().text()).toBe(200)
  expect(recoverClinicalChangesetResponseSchema.parse(await abandoned.json()).data).toMatchObject({ action: 'discard', groupId: group.groupId })
  const after = await s.runtime.app.request(`/api/his/v1/encounters/${s.encounter.encounterId}/completion`, { headers: { cookie: s.doctor } })
  expect(encounterCompletionPreviewSchema.parse(await after.json())).toMatchObject({ canComplete: true })
})

it.each(['abandoned', 'resubmitted'] as const)('已处理退回仍接受较新状态并保留处理历史：%s', async resolution => {
  const s = await setup()
  const returned = s.adapter.returnSubmission(s.group.executionIdempotencyKey!, { returnReason: '医院审方退回', returnedBy: '医院药房', stateSequence: 2 })
  expect(await s.ingest(returned.envelope)).toMatchObject({ outcome: 'accepted' })
  expect(await s.ingest(returned.envelope)).toMatchObject({ outcome: 'duplicate' })
  const query = (cookie: string, suffix = '') => s.runtime.app.request(`/api/his/v1/clinical-changesets/my-items${suffix}`, { headers: { cookie } })
  const list = await query(s.doctor)
  expect(list.status).toBe(200)
  const { items: [item] } = z.object({ items: z.tuple([z.object({ key: z.string(), kind: z.literal('downstream-return') })]) }).parse(await list.json())
  const detail = `?key=${item.key}`
  expect(await (await query(s.doctor, detail)).json()).toMatchObject({ items: [{ target: { subjectId: s.encounter.caseId, groupId: s.group.groupId, downstreamStatusSeq: 2, section: 'prescription' } }] })
  expect((await query(s.registrar, detail)).status).toBe(403)
  expect((await query(s.doctor, '?actorId=other')).status).toBe(400)
  if (resolution === 'abandoned') {
    const response = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', { input: { subjectKind: 'outpatient', subjectId: s.encounter.caseId, groupId: s.group.groupId, expectedGroupStatus: 'committed', action: 'discard' } })
    expect(response.status).toBe(200)
    expect(recoverClinicalChangesetResponseSchema.parse(await response.json()).data).toMatchObject({ action: 'discard', groupId: s.group.groupId })
  } else {
    const current = await s.read()
    const edit = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/edit', { input: { subjectKind: 'outpatient', subjectId: s.encounter.caseId, expectedRev: current.rev,
      edits: [{ groupKind: 'prescription-sheet', returnSource: { changesetId: current.changesetId, groupId: s.group.groupId, downstreamStatusSeq: 2 }, operations: Object.entries(current.groups.find(group => group.groupId === s.group.groupId)!.payload).map(([field, value]) => ({ kind: 'set', fieldPath: `prescription.${field}`, value })) }] } })
    const draft = editClinicalChangesetResponseSchema.parse(await edit.json()).data.changeset
    const input = { subjectKind: 'outpatient', subjectId: s.encounter.caseId, expectedRev: draft.rev, selectedGroupIds: draft.groups.filter(group => group.status === 'draft').map(group => group.groupId) }
    const preview = previewClinicalChangesetSignResponseSchema.parse(await (await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', { input })).json())
    const signed = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', { input: { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest } })
    expect(signClinicalChangesetResponseSchema.parse(await signed.json()).data.outcome).toBe('committed')
  }
  const resolved = (await s.read()).groups.find(group => group.groupId === s.group.groupId)!
  expect(resolved.returnResolution).toBe(resolution)
  expect(await (await query(s.doctor)).json()).toEqual({ items: [] })
  expect((await query(s.doctor, detail)).status).toBe(404)
  const accepted = s.adapter.transitionDownstreamStatus(s.group.executionIdempotencyKey!, { status: 'accepted', stateSequence: 3, updatedAt: '2026-08-24T03:00:00.000Z' })
  if (resolution === 'abandoned') {
    const now = s.runtime.businessClock.now(s.scope)
    s.runtime.businessClock.advanceTo(s.scope, new Date(Date.parse(now) + 60_000).toISOString())
    await s.runtime.businessClock.waitForDueWork(s.scope)
    expect((await s.read()).groups.find(group => group.groupId === s.group.groupId)).toMatchObject({ downstreamStatus: 'accepted', downstreamStatusSeq: 3 })
  }
  expect(await s.ingest(accepted.envelope)).toMatchObject({ outcome: resolution === 'abandoned' ? 'ignored-stale' : 'accepted' })
  expect((await s.read()).groups.find(group => group.groupId === s.group.groupId)).toMatchObject({ downstreamStatus: 'accepted', downstreamStatusSeq: 3, returnResolution: null })
  expect((await s.read()).groups.find(g => g.groupId === s.group.groupId)).toMatchObject({ returnHistory: [{
    downstreamStatusSeq: 2, downstreamStatus: 'returned', downstreamReason: '医院审方退回', returnResolution: resolution,
    returnResolvedByGroupId: resolved.returnResolvedByGroupId, returnResolvedAt: resolved.returnResolvedAt,
  }] })
  const history = z.array(z.object({ snapshot: z.string() })).parse(s.runtime.database.driver.prepare(`
    SELECT json_extract(d.value, '$.valueString') AS snapshot FROM fhir_resource r
    JOIN json_each(r.content_json, '$.entity') e JOIN json_each(e.value, '$.detail') d
    WHERE r.resource_type = 'AuditEvent' AND json_extract(d.value, '$.type.text') = 'downstream-return'
  `).all())
  expect(history).toContainEqual({ snapshot: JSON.stringify({ downstreamStatus: resolved.downstreamStatus, downstreamStatusSeq: resolved.downstreamStatusSeq,
    downstreamSource: resolved.downstreamSource, downstreamReason: resolved.downstreamReason, downstreamUpdatedAt: resolved.downstreamUpdatedAt,
    returnResolution: resolution, returnResolvedByGroupId: resolved.returnResolvedByGroupId, returnResolvedAt: resolved.returnResolvedAt }) })
  s.adapter.transitionDownstreamStatus(s.group.executionIdempotencyKey!, { status: 'completed', stateSequence: 4, updatedAt: '2026-08-24T04:00:00.000Z' })
  const now = s.runtime.businessClock.now(s.scope)
  s.runtime.businessClock.advanceTo(s.scope, new Date(Date.parse(now) + 60_000).toISOString())
  await s.runtime.businessClock.waitForDueWork(s.scope)
  expect((await s.read()).groups.find(group => group.groupId === s.group.groupId)).toMatchObject({ downstreamStatus: 'completed', downstreamStatusSeq: 4 })
  expect(await s.ingest(returned.envelope)).toMatchObject({ outcome: 'duplicate' })
  expect((await s.read()).groups.find(group => group.groupId === s.group.groupId)?.downstreamStatusSeq).toBe(4)
  const again = s.adapter.returnSubmission(s.group.executionIdempotencyKey!, { returnReason: '再次核对新问题', returnedBy: '医院药房', stateSequence: 5 })
  expect(await s.ingest(again.envelope)).toMatchObject({ outcome: 'accepted' })
  const corrected = await s.read()
  expect(corrected).toMatchObject({ status: 'open', attentionReason: null })
  expect(corrected.groups.find(group => group.groupId === s.group.groupId)).toMatchObject({
    downstreamStatus: 'completed', downstreamStatusSeq: 4, returnResolution: null,
    returnHistory: [
      { downstreamStatusSeq: 2, returnResolution: resolution },
      { downstreamStatusSeq: 5, downstreamSource: 'external-system', downstreamStatus: 'returned',
        downstreamReason: '再次核对新问题', returnResolution: 'correction' },
    ],
  })
})

it('业务时钟驱动按原幂等键查询回执，迟到退回保留关闭态且仍可读取', async () => {
  const s = await setup()
  const completion = await s.runtime.app.request(`/api/his/v1/encounters/${s.encounter.encounterId}/completion`, { headers: { cookie: s.doctor } })
  expect(completion.status, await completion.clone().text()).toBe(200)
  const ready = encounterCompletionPreviewSchema.parse(await completion.json())
  const complete = await s.post(s.doctor, `/api/his/v1/encounters/${s.encounter.encounterId}/actions/complete`, {
    expectedVersions: { [`Encounter/${s.encounter.encounterId}`]: ready.encounterVersion }, input: {},
  })
  expect(complete.status, await complete.clone().text()).toBe(200)
  s.adapter.returnSubmission(s.group.executionIdempotencyKey!, { returnReason: '迟到退回', returnedBy: '医院药房', stateSequence: 2 })
  const now = s.runtime.businessClock.now(s.scope)
  s.runtime.businessClock.advanceTo(s.scope, new Date(Date.parse(now) + 60_000).toISOString())
  await s.runtime.businessClock.waitForDueWork(s.scope)
  const after = await s.read()
  expect(after.status).toBe('closed')
  expect(after.groups.find(group => group.groupId === s.group.groupId)).toMatchObject({ status: 'committed', downstreamStatus: 'returned', downstreamReason: '迟到退回' })
})

it('在途查询收到已完成后的更高序号取消更正（无退回方）且不重复执行；已完诊关闭态仍记录更正', async () => {
  const s = await setup()
  const key = s.group.executionIdempotencyKey!
  const submit = vi.spyOn(s.adapter, 'submitCommand')
  const completed = s.adapter.transitionDownstreamStatus(key, { status: 'completed', stateSequence: 3, updatedAt: '2026-08-24T03:00:00.000Z' })
  s.adapter.transitionDownstreamStatus(key, { status: 'cancelled', reason: '发药完成后院内作废单据更正', stateSequence: 6, updatedAt: '2026-08-24T06:00:00.000Z' })
  const lookup = s.adapter.lookupReceipt.bind(s.adapter)
  vi.spyOn(s.adapter, 'lookupReceipt').mockImplementation(async input => {
    const result = await lookup(input)
    if (input.idempotencyKey === key) await s.ingest(completed.envelope)
    return result
  })
  await advanceMinute(s)
  const corrected = await s.read()
  expect(corrected).toMatchObject({ status: 'open', attentionReason: null })
  expect(corrected.groups.find(g => g.groupId === s.group.groupId)).toMatchObject({
    status: 'committed',
    downstreamStatus: 'completed',
    downstreamStatusSeq: 3,
    returnHistory: [{
      downstreamStatus: 'cancelled',
      downstreamStatusSeq: 6,
      returnResolution: 'correction',
      downstreamReason: '发药完成后院内作废单据更正',
    }],
  })
  const firstHistory = corrected.groups.find(g => g.groupId === s.group.groupId)?.returnHistory?.[0]
  expect(firstHistory).toBeDefined()
  expect(firstHistory !== undefined && 'returnedBy' in firstHistory && firstHistory.returnedBy !== undefined).toBe(false)

  // 完诊进入 closed 后再收到更高序号退回更正，保持 closed 态并保留更正历史
  const completion = await s.runtime.app.request(`/api/his/v1/encounters/${s.encounter.encounterId}/completion`, { headers: { cookie: s.doctor } })
  const ready = encounterCompletionPreviewSchema.parse(await completion.json())
  expect(ready.canComplete).toBe(true)
  const complete = await s.post(s.doctor, `/api/his/v1/encounters/${s.encounter.encounterId}/actions/complete`, {
    expectedVersions: { [`Encounter/${s.encounter.encounterId}`]: ready.encounterVersion }, input: {},
  })
  expect(complete.status, await complete.clone().text()).toBe(200)
  const laterReturn = s.adapter.returnSubmission(key, { returnReason: '完诊后迟到退回更正', returnedBy: '医院药房', stateSequence: 8 })
  expect(await s.ingest(laterReturn.envelope)).toMatchObject({ outcome: 'accepted' })
  const closed = await s.read()
  expect(closed.status).toBe('closed')
  expect(closed.groups.find(g => g.groupId === s.group.groupId)).toMatchObject({
    downstreamStatus: 'completed',
    returnHistory: [
      { downstreamStatus: 'cancelled', downstreamStatusSeq: 6, returnResolution: 'correction' },
      { downstreamStatus: 'returned', downstreamStatusSeq: 8, returnedBy: '医院药房', downstreamReason: '完诊后迟到退回更正', returnResolution: 'correction' },
    ],
  })
  expect(submit).not.toHaveBeenCalled()
})
