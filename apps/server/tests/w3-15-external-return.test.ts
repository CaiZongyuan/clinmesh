import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { editClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema, readClinicalChangesetResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { apiErrorSchema, encounterCompletionPreviewSchema, createPatientResponseSchema, directIntakeResponseSchema, registrationCatalogSchema } from '@clinmesh/contracts/his'
import { z } from 'zod'
import { afterEach, expect, it } from 'vitest'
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
  return { runtime: runtime as ClinMeshSliceRuntime, adapter, doctor, post, read, scope, ingest, encounter, group }
}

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
  const after = await s.runtime.app.request(`/api/his/v1/encounters/${s.encounter.encounterId}/completion`, { headers: { cookie: s.doctor } })
  expect(encounterCompletionPreviewSchema.parse(await after.json())).toMatchObject({ canComplete: true })
})

it.each(['abandoned', 'resubmitted'] as const)('已处理退回仍接受较新状态并保留处理历史：%s', async resolution => {
  const s = await setup()
  const returned = s.adapter.returnSubmission(s.group.executionIdempotencyKey!, { returnReason: '医院审方退回', returnedBy: '医院药房', stateSequence: 2 })
  expect(await s.ingest(returned.envelope)).toMatchObject({ outcome: 'accepted' })
  if (resolution === 'abandoned') {
    const response = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/recover', { input: { subjectKind: 'outpatient', subjectId: s.encounter.caseId, groupId: s.group.groupId, expectedGroupStatus: 'committed', action: 'discard' } })
    expect(response.status).toBe(200)
  } else {
    const current = await s.read()
    const edit = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/edit', { input: { subjectKind: 'outpatient', subjectId: s.encounter.caseId, expectedRev: current.rev,
      edits: [{ groupKind: 'prescription-sheet', operations: Object.entries(current.groups.find(group => group.groupId === s.group.groupId)!.payload).map(([field, value]) => ({ kind: 'set', fieldPath: `prescription.${field}`, value })) }] } })
    const draft = editClinicalChangesetResponseSchema.parse(await edit.json()).data.changeset
    const input = { subjectKind: 'outpatient', subjectId: s.encounter.caseId, expectedRev: draft.rev, selectedGroupIds: draft.groups.filter(group => group.status === 'draft').map(group => group.groupId) }
    const preview = previewClinicalChangesetSignResponseSchema.parse(await (await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/preview-sign', { input })).json())
    const signed = await s.post(s.doctor, '/api/his/v1/clinical-changesets/actions/sign', { input: { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest } })
    expect(signClinicalChangesetResponseSchema.parse(await signed.json()).data.outcome).toBe('committed')
  }
  const resolved = (await s.read()).groups.find(group => group.groupId === s.group.groupId)!
  expect(resolved.returnResolution).toBe(resolution)
  const accepted = s.adapter.transitionDownstreamStatus(s.group.executionIdempotencyKey!, { status: 'accepted', stateSequence: 3, updatedAt: '2026-08-24T03:00:00.000Z' })
  if (resolution === 'abandoned') {
    const now = s.runtime.businessClock.now(s.scope)
    s.runtime.businessClock.advanceTo(s.scope, new Date(Date.parse(now) + 60_000).toISOString())
    await s.runtime.businessClock.waitForDueWork(s.scope)
    expect((await s.read()).groups.find(group => group.groupId === s.group.groupId)).toMatchObject({ downstreamStatus: 'accepted', downstreamStatusSeq: 3 })
  }
  expect(await s.ingest(accepted.envelope)).toMatchObject({ outcome: resolution === 'abandoned' ? 'ignored-stale' : 'accepted' })
  expect((await s.read()).groups.find(group => group.groupId === s.group.groupId)).toMatchObject({ downstreamStatus: 'accepted', downstreamStatusSeq: 3, returnResolution: null })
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
  expect(await s.read()).toMatchObject({ status: 'attention-required', attentionReason: 'downstream-returned' })
  expect((await s.read()).groups.find(group => group.groupId === s.group.groupId)).toMatchObject({ downstreamStatus: 'returned', downstreamStatusSeq: 5, returnResolution: null })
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
