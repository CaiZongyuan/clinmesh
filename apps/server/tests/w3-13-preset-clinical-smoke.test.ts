import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { z } from 'zod'
import { acknowledgeClinicalDirectiveResponseSchema, readClinicalChangesetResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { apiErrorSchema, clinicalDocumentDraftResponseSchema, encounterCompletionPreviewSchema, encounterCompletionResponseSchema } from '@clinmesh/contracts/his'
import { activeHisOperationsResponseSchema } from '@clinmesh/contracts/his-operations'
import { ASSEMBLY_PRESET_IDS } from '@clinmesh/contracts/runtime-assembly'
import { afterEach, describe, expect, it } from 'vitest'
import { withLockedPreview } from './fixtures/locked-preview.ts'
import type { ExternalClinicalWritePort } from '@clinmesh/contracts/narrow-ports'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/ports.ts'
import { IDENTITY_PORT } from '../src/modules/identity/ports.ts'
import { createReferenceExternalClinicalWriteAdapter } from '../src/adapters/index.ts'
import { bindInProcessDelegatedSessionRequest, EXTERNAL_CLINICAL_WRITE_PORT } from '../src/kernel/index.ts'
import { OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT } from '../src/modules/outpatient/ports.ts'
import { structuredClinicalDocument } from './fixtures/outpatient-workflow-http-helpers.ts'
import {
  createPresetSmokeRuntime, presetSmokeLogin, presetSmokeDoctor, presetSmokeCase,
  presetSmokeEdits, presetSmokeEdit, presetSmokeSign, presetSmokePreview, presetSmokeTypicalDraft,
  type PresetSmokeRuntime, type PresetSmokeLogin,
} from './fixtures/preset-smoke.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })

async function completion(runtime: PresetSmokeRuntime, doctor: PresetSmokeLogin, encounterId: string) {
  const response = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/completion`, { headers: doctor.headers })
  expect(response.status, await response.clone().text()).toBe(200)
  return encounterCompletionPreviewSchema.parse(await response.json())
}

async function expectCompletionBlocked(runtime: PresetSmokeRuntime, doctor: PresetSmokeLogin, encounterId: string, condition: string, message = condition) {
  const preview = await completion(runtime, doctor, encounterId)
  expect(preview.items).toContainEqual(expect.objectContaining({ code: condition, status: 'incomplete' }))
  const response = await doctor.post(`/api/his/v1/encounters/${encounterId}/actions/complete`, {
    input: {}, expectedVersions: { [`Encounter/${encounterId}`]: preview.encounterVersion },
  })
  expect(response.status, await response.clone().text()).toBe(409)
  const error = apiErrorSchema.parse(await response.json()).error
  expect(error.code).toBe('ENCOUNTER_COMPLETION_BLOCKED')
  expect(error.message).toContain(message)
}

describe('W3-13 预设真实装配与临床签批冒烟', () => {
  it.each([
    ...ASSEMBLY_PRESET_IDS.map(preset => ({ preset, includeOutpatient: false })),
    { preset: 'p-03' as const, includeOutpatient: true },
  ])('$preset / includeOutpatient=$includeOutpatient 的模块、路由与操作面一致', async ({ preset, includeOutpatient }) => {
    const harness = await createPresetSmokeRuntime(preset, { includeOutpatient })
    cleanups.push(harness.close)
    const { runtime } = harness
    const admin = await presetSmokeLogin(runtime, harness.adminEmail)
    const enabled = ['full-hospital', 'specialist-lite', 'p-01'].includes(preset) || includeOutpatient
    expect(runtime.bootedModules.includes('clinical-proposal')).toBe(enabled)
    expect(runtime.tryResolvePort(CLINICAL_PROPOSAL_PORT) !== undefined).toBe(enabled)
    const operations = await runtime.app.request('/api/his/v1/operations', { headers: admin.headers })
    expect(operations.status).toBe(200)
    const surface = activeHisOperationsResponseSchema.parse(await operations.json())
    expect(surface.operations.some(operation => operation.ownerModule === 'clinical-proposal')).toBe(enabled)
    if (!enabled) {
      const response = await admin.post('/api/his/v1/clinical-changesets/actions/edit', { input: {} })
      expect(response.status).toBe(503)
      expect(apiErrorSchema.parse(await response.json()).error.code).toBe('MODULE_DISABLED')
    }
  }, 45_000)

  it.each([
    { preset: 'specialist-lite', medication: 'prescription-sheet' },
    { preset: 'specialist-lite', medication: 'medication-conclusion' },
    { preset: 'p-01', medication: 'prescription-sheet' },
    { preset: 'p-01', medication: 'medication-conclusion' },
  ] as const)('$preset 的 $medication 与检查按结构化指令签批，人工确认录入后才能完诊', async ({ preset, medication }) => {
    const harness = await createPresetSmokeRuntime(preset)
    cleanups.push(harness.close)
    const { runtime } = harness
    const admin = await presetSmokeLogin(runtime, harness.adminEmail)
    const doctor = await presetSmokeDoctor(runtime, admin)
    const encounter = await presetSmokeCase(runtime, doctor)
    const draft = await presetSmokeEdit(doctor, encounter.caseId, 0, presetSmokeEdits(medication))
    await expectCompletionBlocked(runtime, doctor, encounter.encounterId, 'no-unsigned-adopted-changeset')
    const signed = await presetSmokeSign(doctor, draft)
    expect(signed.outcome, JSON.stringify(signed.groups)).toBe('committed')
    expect(signed.groups).toHaveLength(4)
    const directives = signed.groups.filter(group => group.executionBinding === 'structured-directive')
    expect(directives.map(group => group.groupKind).toSorted()).toEqual(['investigation-batch', medication].toSorted())
    expect(signed.groups.filter(group => group.executionBinding === 'internal-command').map(group => group.groupKind)).toEqual(['clinical-note', 'diagnosis-set'])
    const pending = await completion(runtime, doctor, encounter.encounterId)
    expect(pending.items).toContainEqual(expect.objectContaining({ code: 'medication-conclusion-recorded', status: 'complete' }))
    await expectCompletionBlocked(runtime, doctor, encounter.encounterId, 'structured-directives-acknowledged')
    for (const group of directives) {
      expect(group.directiveReceipt?.status).toBe('pending-copy-acknowledgement')
      const response = await doctor.post('/api/his/v1/clinical-changesets/directives/actions/acknowledge', { input: {
        subjectKind: 'outpatient', subjectId: encounter.caseId,
        directiveId: group.directiveReceipt!.directiveId, expectedStatus: 'pending-copy-acknowledgement',
      } })
      expect(response.status, await response.clone().text()).toBe(200)
      expect(acknowledgeClinicalDirectiveResponseSchema.parse(await response.json()).data.directive.status).toBe('acknowledged')
    }
    const ready = await completion(runtime, doctor, encounter.encounterId)
    expect(ready.canComplete, JSON.stringify(ready.items)).toBe(true)
    const completed = await doctor.post(`/api/his/v1/encounters/${encounter.encounterId}/actions/complete`, {
      input: {}, expectedVersions: { [`Encounter/${encounter.encounterId}`]: ready.encounterVersion },
    })
    expect(completed.status, await completed.clone().text()).toBe(200)
    encounterCompletionResponseSchema.parse(await completed.json())
    const read = await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encounter.caseId}`, { headers: doctor.headers })
    expect(readClinicalChangesetResponseSchema.parse(await read.json()).changeset?.status).toBe('closed')
  }, 45_000)

  it.each([
    { preset: 'specialist-lite', medication: 'prescription-sheet' },
    { preset: 'specialist-lite', medication: 'medication-conclusion' },
    { preset: 'p-01', medication: 'prescription-sheet' },
    { preset: 'p-01', medication: 'medication-conclusion' },
  ] as const)('$preset 的外部 $medication 与检查原键对账，退回阻止完诊，改后重签恢复', async ({ preset, medication }) => {
    const adapter = createReferenceExternalClinicalWriteAdapter()
    const submittedKeys: string[] = []
    const lookupKeys: string[] = []
    const port: ExternalClinicalWritePort = {
      ...adapter,
      async submitCommand(input) {
        submittedKeys.push(input.idempotencyKey)
        return adapter.submitCommand(input)
      },
      async lookupReceipt(input) {
        lookupKeys.push(input.idempotencyKey)
        return adapter.lookupReceipt(input)
      },
    }
    const harness = await createPresetSmokeRuntime(preset, { externalPorts: [{
      token: EXTERNAL_CLINICAL_WRITE_PORT, implementation: port, providerModuleId: 'external',
    }] })
    cleanups.push(harness.close)
    const { runtime } = harness
    const admin = await presetSmokeLogin(runtime, harness.adminEmail)
    const doctor = await presetSmokeDoctor(runtime, admin)
    const encounter = await presetSmokeCase(runtime, doctor)
    const draft = await presetSmokeEdit(doctor, encounter.caseId, 0, presetSmokeEdits(medication))
    adapter.faults.enqueueFault('submitCommand', { kind: 'ambiguous-write-committed' })
    const signed = await presetSmokeSign(doctor, draft)
    expect(signed.outcome, JSON.stringify(signed.groups)).toBe('committed')
    const external = signed.groups.filter(group => group.executionBinding === 'external-write-port')
    expect(external.map(group => group.groupKind).toSorted()).toEqual(['investigation-batch', medication].toSorted())
    expect(external.every(group => group.directiveReceipt === null)).toBe(true)
    const laboratory = external.find(group => group.groupKind === 'investigation-batch')!
    expect(lookupKeys).toContain(laboratory.executionIdempotencyKey)
    expect(submittedKeys).toHaveLength(2)
    expect(new Set(submittedKeys).size).toBe(2)
    const ready = await completion(runtime, doctor, encounter.encounterId)
    expect(ready.canComplete, JSON.stringify(ready.items)).toBe(true)
    expect(ready.items).toContainEqual(expect.objectContaining({ code: 'medication-conclusion-recorded', status: 'complete' }))
    const original = external.find(group => group.groupKind === medication)!
    const returned = adapter.returnSubmission(original.executionIdempotencyKey!, {
      returnReason: '合成医院退回：请重新核对用药结论', returnedBy: '合成药房', stateSequence: 2,
    })
    expect(await runtime.inboundReliability.ingestRawMessage({
      workspaceId: doctor.context.actor.workspaceId, epoch: doctor.context.actor.epoch,
      portKey: 'external-clinical-write', sourceSystem: 'reference-hospital-clinical-write',
      rawPayload: JSON.stringify(returned.envelope),
    })).toMatchObject({ outcome: 'accepted' })
    await expectCompletionBlocked(runtime, doctor, encounter.encounterId, 'medication-conclusion-recorded', '下游退回')
    const read = await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encounter.caseId}`, { headers: doctor.headers })
    const attention = readClinicalChangesetResponseSchema.parse(await read.json()).changeset!
    expect(attention).toMatchObject({ status: 'attention-required', attentionReason: 'downstream-returned' })
    const edited = await presetSmokeEdit(doctor, encounter.caseId, attention.rev, presetSmokeEdits(medication).filter(edit => edit.groupKind === medication))
    const resigned = await presetSmokeSign(doctor, edited)
    expect(resigned.outcome).toBe('committed')
    const replacement = resigned.groups[0]!
    expect(replacement.executionIdempotencyKey).not.toBe(original.executionIdempotencyKey)
    expect(resigned.changeset.groups.find(group => group.groupId === original.groupId)).toMatchObject({
      status: 'committed', downstreamStatus: 'returned', returnResolution: 'resubmitted', returnResolvedByGroupId: replacement.groupId,
    })
    expect(submittedKeys).toHaveLength(3)
    expect(new Set(submittedKeys).size).toBe(3)
    const final = await completion(runtime, doctor, encounter.encounterId)
    expect(final.canComplete, JSON.stringify(final.items)).toBe(true)
    const complete = await doctor.post(`/api/his/v1/encounters/${encounter.encounterId}/actions/complete`, {
      input: {}, expectedVersions: { [`Encounter/${encounter.encounterId}`]: final.encounterVersion },
    })
    expect(complete.status, await complete.clone().text()).toBe(200)
    encounterCompletionResponseSchema.parse(await complete.json())
  }, 45_000)

  it('典型门诊四组预演覆盖三项检验与三行处方，正式记录和回执无残留', async () => {
    const harness = await createPresetSmokeRuntime('full-hospital')
    cleanups.push(harness.close)
    const { runtime } = harness
    const admin = await presetSmokeLogin(runtime, harness.adminEmail)
    const doctor = await presetSmokeDoctor(runtime, admin)
    const draft = await presetSmokeTypicalDraft(runtime, admin, doctor)
    const tables = ['signed_clinical_document', 'diagnosis_confirmation', 'laboratory_request', 'prescription', 'command_receipt', 'audit_log', 'action_trace', 'outbox_event']
    const counts = () => tables.map(table => z.object({ count: z.number() }).parse(runtime.database.driver.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).count)
    const before = counts()
    const proposal = runtime.resolvePort(CLINICAL_PROPOSAL_PORT)
    const writer = new Database(runtime.database.databasePath, { timeout: 0, fileMustExist: true })
    cleanups.push(async () => { writer.close() })
    let acquisitions = 0
    proposal.setTestHooks!({
      nowMs: () => 0,
      onPreviewGroupStart() {
        writer.exec('BEGIN IMMEDIATE')
        acquisitions++
        writer.exec('ROLLBACK')
      },
    })
    const preview = await presetSmokePreview(doctor, draft)
    proposal.setTestHooks!(undefined)
    expect(acquisitions).toBe(4)
    expect(preview.degraded).toBe(false)
    expect(preview.groups.map(group => group.status), JSON.stringify(preview.groups)).toEqual(['ready', 'ready', 'ready', 'ready'])
    expect(preview.groups).toHaveLength(4)
    expect(preview.groups.map(group => group.executionBinding)).toEqual(Array(4).fill('internal-command'))
    expect(preview.canSign, JSON.stringify(preview.groups)).toBe(true)
    expect(preview.groups.flatMap(group => group.issues)).toEqual([])
    expect(draft.groups.find(group => group.groupKind === 'investigation-batch')?.payload.items).toHaveLength(3)
    expect(draft.groups.find(group => group.groupKind === 'prescription-sheet')?.payload.items).toHaveLength(3)
    expect(counts()).toEqual(before)
    const compareLocked = async (preview: Awaited<ReturnType<typeof presetSmokePreview>>) => {
      const locked = await withLockedPreview(runtime.database, () => presetSmokePreview(doctor, draft))
      expect({ ...locked, checkedAt: preview.checkedAt }).toEqual(preview)
      expect(counts()).toEqual(before)
    }
    proposal.setTestHooks!({ nowMs: () => 0 })
    await compareLocked(preview)
    writer.exec(`
      CREATE TRIGGER fail_second_lab BEFORE INSERT ON laboratory_request
      WHEN EXISTS (SELECT 1 FROM laboratory_request WHERE case_id = NEW.case_id)
      BEGIN SELECT RAISE(ABORT, 'second lab refused'); END;
      CREATE TRIGGER reject_leaked_lab BEFORE INSERT ON prescription
      WHEN EXISTS (SELECT 1 FROM laboratory_request WHERE case_id = NEW.case_id)
      BEGIN SELECT RAISE(ABORT, 'lab escaped savepoint'); END;
    `)
    const failed = await presetSmokePreview(doctor, draft)
    expect(failed.groups.map(group => group.status)).toEqual(['ready', 'ready', 'blocked', 'ready'])
    expect(failed.groups[2]!.issues).toContainEqual(expect.objectContaining({ severity: 'hard-block', message: 'second lab refused' }))
    expect(failed.canSign).toBe(false)
    await compareLocked(failed)
    proposal.setTestHooks!(undefined)
  }, 45_000)

  it('跨连接写入使运行中的快照失效，冻结时再次复核快照', async () => {
    const harness = await createPresetSmokeRuntime('full-hospital')
    cleanups.push(harness.close)
    const { runtime } = harness
    const admin = await presetSmokeLogin(runtime, harness.adminEmail)
    const doctor = await presetSmokeDoctor(runtime, admin)
    const draft = await presetSmokeTypicalDraft(runtime, admin, doctor)
    const writer = new Database(runtime.database.databasePath, { timeout: 0, fileMustExist: true })
    cleanups.push(async () => { writer.close() })
    const proposal = runtime.resolvePort(CLINICAL_PROPOSAL_PORT)
    const input = {
      subjectKind: 'outpatient', subjectId: draft.subjectId, expectedRev: draft.rev,
      selectedGroupIds: draft.groups.map(group => group.groupId),
    }
    const expectStale = async (response: Response) => {
      expect(response.status).toBe(409)
      expect(apiErrorSchema.parse(await response.json()).error.code).toBe('CHANGESET_PREVIEW_STALE')
    }
    proposal.setTestHooks!({
      nowMs: () => 0,
      onPreviewGroupStart({ index }) {
        if (index === 1) writer.pragma('user_version = 1')
      },
    })
    await expectStale(await doctor.post('/api/his/v1/clinical-changesets/actions/preview-sign', { input }))
    proposal.setTestHooks!({ nowMs: () => 0 })
    const preview = await presetSmokePreview(doctor, draft)
    proposal.setTestHooks!({ onBeforeFreeze: async () => { writer.pragma('user_version = 2') } })
    await expectStale(await doctor.post('/api/his/v1/clinical-changesets/actions/sign', {
      input: { ...input, previewDigest: preview.payloadDigest },
    }))
    const replayedGroups: string[] = []
    proposal.setTestHooks!({ onPreviewGroupStart: ({ groupId }) => { replayedGroups.push(groupId) } })
    const signed = await doctor.post('/api/his/v1/clinical-changesets/actions/sign', {
      input: { ...input, previewDigest: preview.payloadDigest },
    })
    proposal.setTestHooks!(undefined)
    expect(signed.status, await signed.clone().text()).toBe(200)
    expect(replayedGroups).toEqual(preview.selectedGroupIds)
    expect(signClinicalChangesetResponseSchema.parse(await signed.json()).data.outcome).toBe('committed')
  }, 45_000)

  it('关闭 clinical-proposal 后低层旧草稿与完诊扩展退化为空操作', async () => {
    const harness = await createPresetSmokeRuntime('full-hospital', { disableClinicalProposal: true })
    cleanups.push(harness.close)
    const { runtime } = harness
    const admin = await presetSmokeLogin(runtime, harness.adminEmail)
    const doctor = await presetSmokeDoctor(runtime, admin)
    const encounter = await presetSmokeCase(runtime, doctor)
    expect(runtime.tryResolvePort(OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT)).toBeUndefined()
    const disabled = await doctor.post('/api/his/v1/clinical-changesets/actions/edit', { input: {} })
    expect(disabled.status).toBe(503)
    expect(apiErrorSchema.parse(await disabled.json()).error.code).toBe('MODULE_DISABLED')
    const response = await runtime.app.request(`/api/his/v1/encounters/${encounter.encounterId}/clinical-document/draft`, {
      method: 'PUT', headers: { ...doctor.headers, 'idempotency-key': randomUUID() }, body: JSON.stringify({
        expectedVersions: { [`Encounter/${encounter.encounterId}`]: encounter.encounterVersion },
        input: { document: structuredClinicalDocument, expectedDraftVersion: 0 },
      }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    expect(clinicalDocumentDraftResponseSchema.parse(await response.json()).data.draftVersion).toBe(1)
    const preview = await completion(runtime, doctor, encounter.encounterId)
    expect(preview.items.map(item => item.code)).not.toContain('no-unsigned-adopted-changeset')
    expect(preview.items.map(item => item.code)).not.toContain('structured-directives-acknowledged')
    const operations = await runtime.app.request('/api/his/v1/operations', { headers: admin.headers })
    expect(activeHisOperationsResponseSchema.parse(await operations.json()).operations.some(operation => operation.ownerModule === 'clinical-proposal')).toBe(false)
  }, 45_000)

  it('P-01 按端口能力声明将处方交给外部端口，检查回退为结构化指令', async () => {
    const adapter = createReferenceExternalClinicalWriteAdapter({ supportedWriteKinds: ['medication-order-draft'] })
    const harness = await createPresetSmokeRuntime('p-01', { externalPorts: [{
      token: EXTERNAL_CLINICAL_WRITE_PORT, implementation: adapter, providerModuleId: 'external',
    }] })
    cleanups.push(harness.close)
    const admin = await presetSmokeLogin(harness.runtime, harness.adminEmail)
    const doctor = await presetSmokeDoctor(harness.runtime, admin)
    const encounter = await presetSmokeCase(harness.runtime, doctor)
    const draft = await presetSmokeEdit(doctor, encounter.caseId, 0, presetSmokeEdits('prescription-sheet'))
    const signed = await presetSmokeSign(doctor, draft)
    expect(signed.outcome).toBe('committed')
    expect(signed.groups.find(group => group.groupKind === 'prescription-sheet')).toMatchObject({ executionBinding: 'external-write-port', directiveReceipt: null })
    expect(signed.groups.find(group => group.groupKind === 'investigation-batch')).toMatchObject({ executionBinding: 'structured-directive', directiveReceipt: { status: 'pending-copy-acknowledgement' } })
    await expectCompletionBlocked(harness.runtime, doctor, encounter.encounterId, 'structured-directives-acknowledged')
  }, 45_000)

  it.each(['specialist-lite', 'p-01'] as const)('%s 拒绝内置助手与外部智能体直接编辑、预演与签署临床记录', async preset => {
    const harness = await createPresetSmokeRuntime(preset)
    cleanups.push(harness.close)
    const { runtime } = harness
    const admin = await presetSmokeLogin(runtime, harness.adminEmail)
    const doctor = await presetSmokeDoctor(runtime, admin, true)
    const encounter = await presetSmokeCase(runtime, doctor)
    const identity = runtime.resolvePort(IDENTITY_PORT)
    const client = await identity.createAgentClient(new Headers(admin.headers), { name: '合成外部助手' }, randomUUID())
    if (runtime.worldMode === 'live') {
      const policy = await runtime.app.request('/api/his/v1/admin/deployment-policy', {
        method: 'PUT', headers: { ...admin.headers, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ externalAgentGrants: true }),
      })
      expect(policy.status, await policy.clone().text()).toBe(200)
    }
    const issuerHeaders = runtime.worldMode === 'live'
      ? { ...doctor.headers, 'x-clinmesh-practitioner-role': doctor.context.availableRoles.find(role => role.code === 'administrator')!.id }
      : admin.headers
    const grant = await identity.createAgentGrant(new Headers(issuerHeaders), {
      agentClientId: client.agentClientId, practitionerRoleId: doctor.context.actor.practitionerRoleId!,
      operationIds: ['clinical-changeset.read', 'clinical-changeset.propose'], purpose: 'assist', ttlSeconds: 300,
    }, randomUUID())
    const binding = await identity.resolveDelegatedSessionBinding!(new Headers(doctor.headers))
    const actor = doctor.context.actor
    const delegatedContext = {
      ...actor, actorId: 'actor-clinician-assistant', delegatingActorId: actor.actorId,
      delegatedSessionId: binding.authSessionId, practitionerId: actor.practitionerId!,
      practitionerRoleId: actor.practitionerRoleId!, organizationId: actor.organizationId!, locationId: actor.locationId!,
    }
    for (const kind of ['builtin', 'external'] as const) {
      const request = new Request(`http://localhost/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encounter.caseId}`, {
        headers: kind === 'external' ? { authorization: `Bearer ${grant.token}` } : {},
      })
      if (kind === 'builtin') bindInProcessDelegatedSessionRequest(request.headers, delegatedContext)
      const read = await runtime.app.fetch(request)
      expect(read.status, `${kind}: ${await read.clone().text()}`).toBe(200)
      readClinicalChangesetResponseSchema.parse(await read.json())
    }
    const requests = [
      ['/api/his/v1/clinical-changesets/actions/edit', { input: { subjectKind: 'outpatient', subjectId: encounter.caseId, expectedRev: 0, edits: presetSmokeEdits('prescription-sheet') } }],
      ['/api/his/v1/clinical-changesets/actions/preview-sign', { input: { subjectKind: 'outpatient', subjectId: encounter.caseId, expectedRev: 0, selectedGroupIds: ['unauthorized'] } }],
      ['/api/his/v1/clinical-changesets/actions/sign', { input: { subjectKind: 'outpatient', subjectId: encounter.caseId, expectedRev: 0, selectedGroupIds: ['unauthorized'], previewDigest: '0'.repeat(64) } }],
      [`/api/his/v1/encounters/${encounter.encounterId}/clinical-document/actions/sign`, { input: { previewId: randomUUID(), commitToken: 'unauthorized-token-for-agent' }, expectedVersions: {} }],
      [`/api/his/v1/encounters/${encounter.encounterId}/diagnosis/actions/confirm`, { input: { expectedDraftVersion: 1 }, expectedVersions: {} }],
    ] as const
    for (const [path, body] of requests) {
      for (const kind of ['builtin', 'external'] as const) {
        const request = new Request(`http://localhost${path}`, {
          method: 'POST', headers: {
            'content-type': 'application/json', origin: 'http://localhost', 'idempotency-key': randomUUID(),
            ...(kind === 'external' ? { authorization: `Bearer ${grant.token}` } : {}),
          }, body: JSON.stringify(body),
        })
        if (kind === 'builtin') bindInProcessDelegatedSessionRequest(request.headers, delegatedContext)
        const denied = await runtime.app.fetch(request)
        expect(denied.status, `${kind} ${path}: ${await denied.clone().text()}`).toBe(403)
        expect(apiErrorSchema.parse(await denied.json()).error.code).toMatch(/^OPERATION_(IDENTITY_)?NOT_ALLOWED$/)
      }
    }
    const read = await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encounter.caseId}`, { headers: doctor.headers })
    expect(readClinicalChangesetResponseSchema.parse(await read.json()).changeset).toBeNull()
    for (const table of ['signed_clinical_document', 'diagnosis_confirmation', 'clinical_directive_receipt']) {
      const count = z.object({ count: z.number() }).parse(runtime.database.driver.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get())
      expect(count.count, table).toBe(0)
    }
  }, 45_000)
})
