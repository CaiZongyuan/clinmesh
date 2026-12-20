import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { clinicalFactLedgerSchema, clinicalFactVerificationResponseSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { clinicalReportedFactSchema } from '@clinmesh/contracts/clinical-reported-fact'
import { agentOutputScoreResultSchema } from '@clinmesh/contracts/agent-output-scorer'
import { adoptClinicalChangesetResponseSchema, dismissClinicalChangesetResponseSchema, editClinicalChangesetInputSchema, editClinicalChangesetResponseSchema, readClinicalChangesetResponseSchema, proposeClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { clinicalScoreBundleSchema } from '@clinmesh/contracts/clinical-scores'
import { sessionContextSchema, scenarioStateSchema, startVisitResponseSchema, registrationResponseSchema, triageResponseSchema, doctorQueueSchema } from '@clinmesh/contracts/his'
import { AuditQuery, DEFAULT_ENABLED_MODULE_IDS } from '../src/kernel/index.ts'
import { ambientSessionSchema } from '@clinmesh/contracts/voice'
import { DIAGNOSTICS_REPORT_PUBLISHED_HOOK } from '../src/modules/diagnostics/ports.ts'
import { AmbientRepository } from '../src/modules/voice/infra/ambient-repository.ts'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/ports.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_WRITE_PORT, IdentityError } from '../src/modules/identity/ports.ts'
import { ClinicalFactLedgerService } from '../src/modules/clinical-evidence/application/clinical-fact-ledger-service.ts'
import { CLINICAL_REPORTED_FACTS_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { QueuePersonaProvider, StubSyntheaProvider, commandHeaders, createTriagedCase, signIn, type TestRuntime } from './fixtures/outpatient-workflow-http-helpers.ts'
import { insertSyntheticEcgReport } from './fixtures/synthetic-ecg-report.ts'
import { SqlitePerformanceProbe } from '../src/performance/sqlite-performance-probe.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const runtimes: TestRuntime[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const runtime of runtimes.splice(0)) await runtime.close() })

async function setup(performanceObserver?: SqlitePerformanceProbe) {
  const password = 'ClinMesh-823-Synthetic-Password-Aa1!'
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost', authSecret: 'reported-facts-test-secret-at-least-32-chars',
    cursorSecret: 'reported-facts-cursor-secret-at-least-32-chars',
    trustedOrigins: ['http://localhost'], chatCompletionsProvider: new QueuePersonaProvider(),
    syntheaProvider: new StubSyntheaProvider(), consultationModel: 'fake-consultation-model',
    investigationModel: 'fake-investigation-model', patientPersonaModel: 'fake-persona-model',
    databasePath: ':memory:', migrationMode: 'apply', demoPassword: password,
    enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
    ...(performanceObserver === undefined ? {} : { performanceObserver }),
  })
  runtimes.push(runtime)
  const visit = await createTriagedCase(runtime, password)
  const started = await runtime.app.request(`/api/his/v1/encounters/${visit.registration.encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(visit.doctorCookie),
    body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${visit.registration.encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1',
    } }),
  })
  expect(started.status).toBe(200)
  startVisitResponseSchema.parse(await started.json())
  const session = sessionContextSchema.parse(await (await runtime.app.request('/api/auth/context', { headers: { cookie: visit.doctorCookie } })).json())
  const headers = new Headers(commandHeaders(visit.doctorCookie))
  headers.set('x-clinmesh-practitioner-role', session.actor.practitionerRoleId!)
  const context = await runtime.identity.resolveRequestActor(headers, 'POST', '/api/his/v1/clinical-changesets/actions/edit')
  const publisher = runtime.moduleHost.ports.resolve(CLINICAL_REPORTED_FACTS_PORT)
  const register = (sourceSystemId: 'clinmesh-previsit-intake' | 'clinmesh-ambient-scribe' | 'clinmesh-followup-reply' | 'clinmesh-external-manual-entry', extra: Partial<import('@clinmesh/contracts/clinical-reported-fact').ClinicalReportedFactInput> = {}) => runtime.commands.execute({
    context, operation: 'test.reported-fact.publish', input: { sourceSystemId, ...extra },
    idempotencyKey: randomUUID(), expectedVersions: {}, dataSchema: clinicalReportedFactSchema,
  }, () => ({ data: publisher.registerInCurrentTransaction(context, {
    patientId: visit.patient.id, subjectKind: 'outpatient', subjectId: visit.caseId,
    sourceSystemId, category: 'laboratory', itemCode: { code: '2160-0', system: 'http://loinc.org', display: '血清肌酐' },
    presence: 'present', value: { rawText: '肌酐 3.8 mg/dL', normalizedValue: { value: 3.8, unit: 'mg/dL' } },
    institutionScope: sourceSystemId === 'clinmesh-external-manual-entry' ? 'external' : 'local',
    sourceReference: `SyntheticSource/${sourceSystemId}`, sourceVersion: '1', sourceItemKey: 'creatinine',
    effectiveAt: '2026-08-24T00:00:00.000Z', ...extra,
  }), effects: [] })).data
  const ledger = async (suffix = '') => {
    const response = await runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/clinical-fact-ledger${suffix}`, { headers })
    expect(response.status).toBe(200)
    return clinicalFactLedgerSchema.parse(await response.json())
  }
  const post = (action: string, input: unknown, requestHeaders: HeadersInit = headers) => runtime.app.request(`/api/his/v1/clinical-changesets/actions/${action}`, {
    method: 'POST', headers: { ...Object.fromEntries(new Headers(requestHeaders)), 'idempotency-key': randomUUID() }, body: JSON.stringify({ input }),
  })
  let proposalToken: string | undefined
  const proposeEntries = async (entries: unknown[], expectedRev = 0, newClient = false, groupKind = 'clinical-note') => {
    if (proposalToken === undefined || newClient) {
      const admin = await signIn(runtime, 'admin@demo.clinmesh.local', password)
      const adminHeaders = new Headers(commandHeaders(admin))
      const client = await runtime.identity.createAgentClient(adminHeaders, { name: `合成事实提案测试-${randomUUID()}` }, randomUUID())
      const grant = await runtime.identity.createAgentGrant(adminHeaders, { agentClientId: client.agentClientId,
        operationIds: ['clinical-changeset.propose'], practitionerRoleId: context.practitionerRoleId!, purpose: 'assist', ttlSeconds: 3600 }, randomUUID())
      proposalToken = grant.token
    }
    return post('propose', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev,
      turnId: randomUUID(), proposals: [{ groupKind, entries }] },
    { authorization: `Bearer ${proposalToken}`, 'content-type': 'application/json' })
  }
  const propose = async (references: unknown[], expectedRev = 0) => {
    const response = await proposeEntries([{ draftId: 'hpi', fieldPath: 'clinicalNote.presentIllness', operation: 'set',
      value: '患者自述近期肌酐升高', reportedFactReferences: references }], expectedRev)
    expect(response.status).toBe(200)
    return proposeClinicalChangesetResponseSchema.parse(await response.json()).data.changeset
  }
  return { runtime, visit, context, publisher, register, ledger, headers, post, propose, proposeEntries, agentToken: () => proposalToken }
}

async function ambientFixture() {
  const world = await setup()
  const { runtime, context, headers, visit } = world
  const subject = { subjectKind: 'outpatient', subjectId: visit.caseId }
  const response = await runtime.app.request('/api/his/v1/voice/ambient-scribe/start', { method: 'POST', headers,
    body: JSON.stringify({ input: { caseId: visit.caseId, revision: 0 } }) })
  const { sessionId } = z.object({ data: ambientSessionSchema }).parse(await response.json()).data
  const streamId = randomUUID()
  const repository = new AmbientRepository(runtime.database.driver)
  const value = '双肺呼吸音清'
  for (const seq of [0, 1, 2, 3]) {
    repository.saveSegment([context.workspaceId, context.epoch, sessionId], streamId, {
      id: String(seq), finalized: seq !== 2, text: value,
      timing: seq === 3 ? { status: 'unknown' } : { status: 'known', startMs: 0, endMs: 100 },
    }, seq === 0, '2026-08-24T01:00:00.000Z')
  }
  const ambientSource = { sessionId, streamId, seq: 0, startMs: 0, endMs: 100 }
  const exam = { draftId: 'exam', fieldPath: 'clinicalNote.physicalExamination', operation: 'set', value, ambientSource }
  const history = { ...exam, draftId: 'history', fieldPath: 'clinicalNote.presentIllness', ambientSource: { ...ambientSource, seq: 1 } }
  const facts = async () => (await world.ledger()).facts.filter(fact => fact.provenance.sourceSystemId === 'clinmesh-ambient-scribe')
  return { ...world, subject, exam, history, facts }
}

it('同一助手连续提议不同查体原句，逐条采纳只核验选中的句段', async () => {
  const { runtime, context, subject, exam, facts, proposeEntries, post } = await ambientFixture()
  const next = { ...exam, draftId: 'exam-next', value: '腹软', ambientSource: { ...exam.ambientSource, seq: 4, startMs: 200, endMs: 300 } }
  new AmbientRepository(runtime.database.driver).saveSegment(
    [context.workspaceId, context.epoch, next.ambientSource.sessionId], next.ambientSource.streamId,
    { id: '4', finalized: true, text: next.value, timing: { status: 'known', startMs: 200, endMs: 300 } }, true, '2026-08-24T01:00:00.200Z')
  const first = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([exam])).json()).data.changeset
  const second = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([next], first.rev)).json()).data.changeset
  expect(second.groups[0]!.agentDrafts.map(entry => entry.ambientSource?.text)).toEqual([exam.value, next.value])
  const adopt = async (expectedRev: number, draftId: string) => adoptClinicalChangesetResponseSchema.parse(
    await (await post('adopt', { ...subject, expectedRev, scope: 'entry', draftId })).json()).data
  const adopted = await adopt(second.rev, next.draftId)
  expect(adopted.changeset.groups[0]!.agentDrafts).toMatchObject([{ draftId: exam.draftId }])
  expect((await facts()).filter(fact => fact.eligibleForScoringAndRedLine).map(fact => fact.provenance.recordId))
    .toEqual([`AmbientScribeSegment/${next.ambientSource.sessionId}:4`])
  expect((await adopt(adopted.changeset.rev, exam.draftId)).adoptedEntries).toMatchObject([{ draftId: exam.draftId }])
  expect((await facts()).filter(fact => fact.eligibleForScoringAndRedLine)).toHaveLength(2)
})

it('同字段两位提出者直接编辑只采纳选中建议，剩余建议仍可采纳', async () => {
  const { visit, proposeEntries, post, context } = await setup()
  const subject = { subjectKind: 'outpatient', subjectId: visit.caseId }
  const entry = { fieldPath: 'clinicalNote.presentIllness', operation: 'set', value: '合成病史' }
  const first = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([{ ...entry, draftId: 'first' }])).json()).data.changeset
  const collision = await proposeEntries([{ ...entry, draftId: 'first' }], first.rev, true)
  expect(collision.status).toBe(409)
  expect(await collision.json()).toMatchObject({ error: { code: 'CHANGESET_REV_CONFLICT', message: expect.stringContaining('更换编号') } })
  const second = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([{ ...entry, draftId: 'second' }], first.rev)).json()).data.changeset
  const { groupId, agentDrafts } = second.groups[0]!
  expect(new Set(agentDrafts.map(draft => draft.proposedByActorId)).size).toBe(2)
  const edit = (targetGroup: string, fieldPath: string) => post('edit', { ...subject, expectedRev: second.rev,
    edits: [{ groupKind: 'clinical-note', groupId: targetGroup, operations: [{ kind: 'set', fieldPath, value: '核对后病史', adoptedFromDraftId: 'second' }] }] })
  expect((await edit(groupId, 'clinicalNote.familyHistory')).status).toBe(409)
  expect((await edit('wrong-group', entry.fieldPath)).status).toBe(409)
  const result = editClinicalChangesetResponseSchema.parse(await (await edit(groupId, entry.fieldPath)).json()).data
  expect(result.adoptedEntries).toMatchObject([{ groupId, draftId: 'second', proposedByActorId: agentDrafts[1]!.proposedByActorId, adoptedByActorId: context.actorId }])
  expect(result.changeset.groups[0]!.agentDrafts).toMatchObject([{ draftId: 'first' }])
  const manual = editClinicalChangesetResponseSchema.parse(await (await post('edit', { ...subject, expectedRev: result.changeset.rev,
    edits: [{ groupKind: 'clinical-note', groupId, operations: [{ kind: 'set', fieldPath: entry.fieldPath, value: '医生独立补充' }] }] })).json()).data
  expect(manual.adoptedEntries).toEqual([])
  expect(manual.changeset.groups[0]!.agentDrafts).toEqual([agentDrafts[0]])
  const remaining = await post('adopt', { ...subject, expectedRev: manual.changeset.rev, scope: 'entry', groupId, draftId: 'first' })
  expect(adoptClinicalChangesetResponseSchema.parse(await remaining.json()).data.adoptedEntries).toMatchObject([{ draftId: 'first' }])
})

it('诊断建议的路径与行号冲突时拒绝提议和旧稿采纳，保留两行、草稿及采纳审计', async () => {
  const { runtime, headers, visit, context, proposeEntries, post } = await setup()
  const subject = { subjectKind: 'outpatient', subjectId: visit.caseId }
  const groupKind = 'diagnosis-set'
  const items = [
    { rowId: 'A', catalogItemId: 'diagnosis-fever', role: 'primary', note: '甲' },
    { rowId: 'B', catalogItemId: 'diagnosis-cough', role: 'secondary', note: '乙' },
  ]
  const saved = await post('edit', { ...subject, expectedRev: 0, edits: [{ groupKind,
    operations: items.map(({ rowId, ...value }) => ({ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId, value })) }] })
  const initial = editClinicalChangesetResponseSchema.parse(await saved.json()).data.changeset
  const entry = { draftId: 'note', fieldPath: 'diagnosis.items[A].note', operation: 'set', value: '新备注' }
  for (const mismatch of [
    { ...entry, rowId: 'B' },
    { operation: 'list-add', fieldPath: 'diagnosis.items', rowId: 'B', value: items[0] },
    { operation: 'list-remove', fieldPath: 'diagnosis.items[A]', rowId: 'B' },
    { operation: 'set', fieldPath: 'diagnosis.items', rowId: 'B', value: items },
  ]) {
    const invalid = await proposeEntries([mismatch], initial.rev, false, groupKind)
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ error: { code: 'CHANGESET_INVALID_FIELD_PATH' } })
  }
  const valid = await proposeEntries([entry], initial.rev, false, groupKind)
  const proposed = proposeClinicalChangesetResponseSchema.parse(await valid.json()).data.changeset
  const { groupId, agentDrafts } = proposed.groups[0]!
  const legacy = [{ ...agentDrafts[0]!, rowId: 'B' }]
  runtime.database.driver.prepare('UPDATE clinical_changeset_group SET agent_draft_json = ? WHERE group_id = ?')
    .run(JSON.stringify(legacy), groupId)
  const target = { ...subject, expectedRev: proposed.rev, groupId, draftId: entry.draftId }
  const direct = await post('edit', { ...subject, expectedRev: proposed.rev, edits: [{ groupKind, groupId,
    operations: [{ kind: 'set', fieldPath: entry.fieldPath, value: '修改', adoptedFromDraftId: entry.draftId }] }] })
  expect(direct.status).toBe(409)
  for (const scope of [{ scope: 'row', rowId: 'B' }, { scope: 'entry' }, { scope: 'field', fieldPath: entry.fieldPath }]) {
    const rejected = await post('adopt', { ...target, ...scope })
    expect(rejected.status).toBe(409)
    expect(await rejected.json()).toMatchObject({ error: { code: 'CHANGESET_REV_CONFLICT' } })
  }
  const read = await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`, { headers })
  expect(readClinicalChangesetResponseSchema.parse(await read.json()).changeset).toMatchObject({
    rev: proposed.rev, groups: [{ groupId, payload: { items }, agentDrafts: legacy }],
  })
  expect(new AuditQuery(runtime.database).list(context).filter(event => event.operation === 'clinical-changeset.draft-adopted')).toEqual([])
  expect((await post('dismiss', { ...subject, expectedRev: proposed.rev, groupId, mode: 'entries', draftIds: ['note'] })).status).toBe(200)
})

it('直接修改整行不得采纳内容行号与目标行冲突的旧建议', async () => {
  const { runtime, visit, proposeEntries, post } = await setup()
  const groupKind = 'diagnosis-set'
  const fieldPath = 'diagnosis.items'
  const value = { rowId: 'A', catalogItemId: 'diagnosis-fever', role: 'primary' }
  const response = await proposeEntries([{ draftId: 'add', operation: 'list-add', fieldPath, value }], 0, false, groupKind)
  const proposed = proposeClinicalChangesetResponseSchema.parse(await response.json()).data.changeset
  const { groupId, agentDrafts } = proposed.groups[0]!
  const wholeList = await post('edit', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: proposed.rev,
    edits: [{ groupId, groupKind, operations: [{ kind: 'set', fieldPath, value: [value], adoptedFromDraftId: 'add' }] }] })
  expect(wholeList.status).toBe(409)
  runtime.database.driver.prepare('UPDATE clinical_changeset_group SET agent_draft_json = ? WHERE group_id = ?')
    .run(JSON.stringify([{ ...agentDrafts[0]!, rowId: 'B' }]), groupId)
  const edited = await post('edit', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: proposed.rev,
    edits: [{ groupId, groupKind, operations: [{ kind: 'upsert-row', fieldPath, rowId: 'B',
      value: { ...value, rowId: 'B' }, adoptedFromDraftId: 'add' }] }] })
  expect(edited.status).toBe(409)
  expect(await edited.json()).toMatchObject({ error: { code: 'CHANGESET_REV_CONFLICT' } })
})

it('同组同号旧草稿拒绝原编号，重读后可按稳定编号逐条采纳和丢弃', async () => {
  const { runtime, headers, visit, proposeEntries, post } = await setup()
  const subject = { subjectKind: 'outpatient', subjectId: visit.caseId }
  const entry = { fieldPath: 'clinicalNote.presentIllness', operation: 'set', value: '合成病史' }
  const first = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([{ ...entry, draftId: 'legacy' }])).json()).data.changeset
  const second = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([{ ...entry, draftId: 'second' }], first.rev, true)).json()).data.changeset
  const { groupId, agentDrafts } = second.groups[0]!
  runtime.database.driver.prepare('UPDATE clinical_changeset_group SET agent_draft_json = ? WHERE group_id = ?')
    .run(JSON.stringify(agentDrafts.map(draft => ({ ...draft, draftId: 'legacy' }))), groupId)
  const target = { ...subject, expectedRev: second.rev, groupId }
  const duplicate = await post('edit', { ...subject, expectedRev: second.rev, edits: [{ groupKind: 'clinical-note', operations: [
    { kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '医生修改', adoptedFromDraftId: 'legacy' },
  ] }] })
  expect(duplicate.status).toBe(409)
  expect(await duplicate.json()).toMatchObject({ error: { code: 'CHANGESET_REV_CONFLICT' } })
  const conflict = await post('dismiss', { ...target, mode: 'entries', draftIds: ['legacy'] })
  expect(conflict.status).toBe(409)
  expect(await conflict.json()).toMatchObject({ error: { code: 'CHANGESET_REV_CONFLICT', message: expect.stringContaining('新编号') } })
  const read = async () => readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(
    `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`, { headers })).json()).changeset!.groups[0]!.agentDrafts
  const recovered = await read()
  expect(await read()).toEqual(recovered)
  expect(new Set(['legacy', ...recovered.map(draft => draft.draftId)]).size).toBe(3)
  const adopted = adoptClinicalChangesetResponseSchema.parse(await (await post('adopt', { ...target, scope: 'entry', draftId: recovered[1]!.draftId })).json()).data
  expect(adopted.adoptedEntries).toMatchObject([{ proposedByActorId: agentDrafts[1]!.proposedByActorId, draftId: recovered[1]!.draftId }])
  expect(await read()).toEqual([recovered[0]])
  const discarded = await post('dismiss', { ...target, expectedRev: adopted.changeset.rev, mode: 'entries', draftIds: [recovered[0]!.draftId] })
  expect(discarded.status).toBe(200)
  expect(await read()).toEqual([])
})

it('医生先保存自己的补充再编辑指定建议，原键重放不能跨 Epoch 使用', async () => {
  const { runtime, visit, context, post, proposeEntries } = await setup()
  const subject = { subjectKind: 'outpatient' as const, subjectId: visit.caseId }
  const fieldPath = 'clinicalNote.presentIllness'
  const manual = (expectedRev: number) => post('edit', { ...subject, expectedRev, edits: [{ groupKind: 'clinical-note',
    operations: [{ kind: 'set', fieldPath, value: '医生补充' }] }] })
  const initial = editClinicalChangesetResponseSchema.parse(await (await manual(0)).json()).data.changeset
  const proposed = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([
    { draftId: 'suggestion', fieldPath, operation: 'set', value: '助手建议' },
  ], initial.rev)).json()).data.changeset
  const saved = editClinicalChangesetResponseSchema.parse(await (await manual(proposed.rev)).json()).data
  expect(saved.adoptedEntries).toEqual([])
  const service = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
  const request = { context, idempotencyKey: randomUUID(), body: { ...subject, expectedRev: saved.changeset.rev,
    scope: 'entry' as const, groupId: proposed.groups[0]!.groupId, draftId: 'suggestion', fieldPath } }
  const result = service.adopt(request)
  expect(result.data.adoptedEntries).toMatchObject([{ draftId: 'suggestion', adoptedByActorId: context.actorId }])
  expect(service.adopt(request)).toEqual(result)
  expect(() => service.adopt({ ...request, context: { ...context, epoch: 'epoch-other' } })).toThrow()
})

it('跨组同号草稿拒绝歧义采纳，指定诊断组不采信查体', async () => {
  const { subject, exam, facts, proposeEntries, post, agentToken } = await ambientFixture()
  const first = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([exam])).json()).data.changeset
  const response = await post('propose', { ...subject, expectedRev: first.rev, turnId: randomUUID(), proposals: [{
    groupKind: 'diagnosis-set', entries: [{ draftId: exam.draftId, fieldPath: 'diagnosis.items', operation: 'list-add',
      value: { rowId: 'dx-1', catalogItemId: 'diagnosis-fever', role: 'primary' } }],
  }] }, { authorization: `Bearer ${agentToken()}`, 'content-type': 'application/json' })
  const proposal = proposeClinicalChangesetResponseSchema.parse(await response.json()).data.changeset
  const adopt = { ...subject, expectedRev: proposal.rev, scope: 'entry', draftId: exam.draftId }
  expect((await post('adopt', adopt)).status).toBe(409)
  const groupId = proposal.groups.find(group => group.groupKind === 'diagnosis-set')!.groupId
  const upsert = (rowId: string, targetGroup?: string) => post('edit', { ...subject, expectedRev: proposal.rev,
    edits: [{ groupKind: 'diagnosis-set', groupId: targetGroup, operations: [{ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId,
      value: { catalogItemId: 'diagnosis-fever', role: 'primary' }, adoptedFromDraftId: exam.draftId }] }] })
  expect((await upsert('dx-2', groupId)).status).toBe(409)
  expect((await upsert('dx-1')).status).toBe(409)
  expect((await post('adopt', { ...adopt, groupId, scope: 'row', rowId: 'dx-1', draftId: 'missing' })).status).toBe(404)
  expect((await post('adopt', { ...adopt, groupId, rowId: 'dx-2' })).status).toBe(404)
  const result = adoptClinicalChangesetResponseSchema.parse(await (await post('adopt', { ...adopt, groupId })).json()).data
  expect(result.adoptedEntries).toMatchObject([{ groupId, draftId: exam.draftId }])
  expect(await facts()).toMatchObject([{ eligibleForScoringAndRedLine: false }])
})

it('跨组同号逐条丢弃拒绝歧义，分组重试只移除选中条目且并发写入不能覆盖', async () => {
  const { subject, exam, facts, proposeEntries, post, agentToken } = await ambientFixture()
  const first = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([exam])).json()).data.changeset
  const response = await post('propose', { ...subject, expectedRev: first.rev, turnId: randomUUID(), proposals: [{
    groupKind: 'diagnosis-set', entries: [{ draftId: exam.draftId, fieldPath: 'diagnosis.items', operation: 'list-add',
      value: { rowId: 'dx-1', catalogItemId: 'diagnosis-fever', role: 'primary' } }],
  }] }, { authorization: `Bearer ${agentToken()}`, 'content-type': 'application/json' })
  const proposal = proposeClinicalChangesetResponseSchema.parse(await response.json()).data.changeset
  const dismiss = { ...subject, expectedRev: proposal.rev, mode: 'entries', draftIds: [exam.draftId] }
  const conflict = await post('dismiss', dismiss)
  expect(conflict.status).toBe(409)
  expect(await conflict.json()).toMatchObject({ error: { code: 'CHANGESET_REV_CONFLICT', message: expect.stringContaining('groupId') } })
  const groupId = proposal.groups.find(group => group.groupKind === 'diagnosis-set')!.groupId
  expect((await post('dismiss', { ...dismiss, groupId, draftIds: [exam.draftId, 'missing'] })).status).toBe(404)
  const results = await Promise.all([post('dismiss', { ...dismiss, groupId }), post('dismiss', { ...dismiss, groupId })])
  expect(results.map(result => result.status).sort()).toEqual([200, 409])
  const result = dismissClinicalChangesetResponseSchema.parse(await results.find(item => item.ok)!.json()).data
  expect(result.dismissedDraftIds).toEqual([exam.draftId])
  expect(result.changeset.groups.flatMap(group => group.agentDrafts)).toMatchObject([{ draftId: exam.draftId, fieldPath: exam.fieldPath }])
  expect(await facts()).toMatchObject([{ eligibleForScoringAndRedLine: false }])
})

it('听写专道逐条确认，手填不采信，重复回调复用原句事实，直接修改只采信指定版本', async () => {
  const { subject, exam, history, facts, proposeEntries, post } = await ambientFixture()
  const first = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([exam, history])).json()).data.changeset
  const second = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([exam, history], first.rev)).json()).data.changeset
  expect(await facts()).toHaveLength(2)
  const edit = (expectedRev: number, adoptedFromDraftId?: string) => post('edit', { ...subject, expectedRev,
    edits: [{ groupKind: 'clinical-note', operations: [{ kind: 'set', fieldPath: exam.fieldPath, value: '医生核对后修改', adoptedFromDraftId }] }] })
  const manual = editClinicalChangesetResponseSchema.parse(await (await edit(second.rev)).json()).data
  expect(manual.adoptedEntries).toEqual([])
  expect((await facts()).every(fact => !fact.eligibleForScoringAndRedLine)).toBe(true)
  const bulk = adoptClinicalChangesetResponseSchema.parse(await (await post('adopt', { ...subject, scope: 'all', expectedRev: manual.changeset.rev })).json()).data
  expect(bulk.adoptedEntries.map(entry => entry.draftId)).toEqual(['history'])
  expect(bulk.changeset.groups[0]!.payload).toMatchObject({ physicalExamination: '医生核对后修改' })
  const direct = editClinicalChangesetResponseSchema.parse(await (await edit(bulk.changeset.rev, 'exam')).json()).data
  expect(direct.adoptedEntries).toMatchObject([{ draftId: 'exam', mode: 'direct-edit' }])
  expect((await facts()).every(fact => fact.eligibleForScoringAndRedLine)).toBe(true)
})

it('新报告后修改听写须逐操作核对，缺少确认时整批回滚且不采信事实', async () => {
  const { runtime, context, subject, exam, history, facts, proposeEntries, post, headers } = await ambientFixture()
  const before = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([exam, history])).json()).data.changeset
  runtime.commands.runInTransaction(() => runtime.commands.inTransactionHooks.publish(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
    caseId: subject.subjectId, context, kind: 'laboratory', reportReference: 'DiagnosticReport/synthetic-932',
  }, { transaction: { enqueue: () => undefined, fhir: runtime.fhir, onCommit: () => undefined, publishHook: () => undefined } }))
  const edits = (confirmExam: boolean) => [{ groupKind: 'clinical-note' as const, action: 'patch' as const,
    operations: [history, exam].map(entry => ({ kind: 'set' as const, fieldPath: entry.fieldPath, value: '医生复核后修改',
      adoptedFromDraftId: entry.draftId, confirmStale: entry === history || confirmExam })) }]
  const edit = (confirmExam: boolean) => post('edit', { ...subject, expectedRev: before.rev, edits: edits(confirmExam) })
  const rejected = await edit(false)
  expect(rejected.status).toBe(409)
  expect(await rejected.json()).toMatchObject({ error: { code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', details: { draftId: exam.draftId } } })
  const read = await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${subject.subjectId}`, { headers })
  const after = readClinicalChangesetResponseSchema.parse(await read.json()).changeset!
  expect(after.rev).toBe(before.rev)
  expect(after.groups[0]).toMatchObject({ payload: before.groups[0]!.payload, lockedFieldPaths: [], agentDrafts: [{ stale: true }, { stale: true }] })
  expect((await facts()).map(row => row.clinicianVerification.verified)).toEqual([false, false])
  const port = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
  expect(() => port.edit({ context: { ...context, epoch: 'epoch-other' }, idempotencyKey: randomUUID(),
    body: { ...subject, subjectKind: 'outpatient', expectedRev: after.rev, edits: edits(true) } })).toThrow(expect.objectContaining({ cause: expect.objectContaining({ code: 'CONTEXT_INACTIVE' }) }))
  const confirmed = editClinicalChangesetResponseSchema.parse(await (await edit(true)).json())
  expect(confirmed.data.adoptedEntries).toMatchObject([history, exam].map(entry => ({
    draftId: entry.draftId, staleConfirmed: true, adoptedByActorId: context.actorId,
  })))
  expect((await facts()).map(row => row.clinicianVerification.verified)).toEqual([true, true])
})

it('听写拒绝幽灵、跨诊次、非专道、非定稿、时间或内容失配，禁止普通引用绕过专道', async () => {
  const { exam, history, facts, proposeEntries, runtime, context, visit } = await ambientFixture()
  const foreign = randomUUID()
  const repository = new AmbientRepository(runtime.database.driver)
  repository.save(context, { sessionId: foreign, caseId: `${visit.caseId}-other`, status: 'ended', businessDate: '2026-08-24',
    examActive: false, pauseCount: 0, declinedAt: null, revision: 1 }, '2026-08-24T00:00:00.000Z')
  repository.saveSegment([context.workspaceId, context.epoch, foreign], exam.ambientSource.streamId,
    { id: 'foreign', finalized: true, text: exam.value, timing: { status: 'known', startMs: 0, endMs: 100 } }, true, '2026-08-24T01:00:00.000Z')
  const reject = async (entry: unknown, rev = 0) => {
    const response = await proposeEntries([entry], rev)
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ error: { code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED' } })
  }
  for (const locator of [{ seq: 1 }, { seq: 2 }, { seq: 3 }, { seq: 999 }, { startMs: 1 }, { endMs: 99 },
    { streamId: randomUUID() }, { sessionId: foreign }]) {
    await reject({ ...exam, ambientSource: { ...exam.ambientSource, ...locator } })
  }
  for (const seq of [2, 3]) await reject({ ...history, ambientSource: { ...history.ambientSource, seq } })
  await reject({ ...exam, value: '未查见异常' })
  await reject({ ...exam, reportedFactReferences: [{ factId: 'ghost', sourceReference: 'source', sourceVersion: '1' }] })
  expect(await facts()).toEqual([])
  const proposed = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([exam])).json()).data.changeset
  await reject({ ...history, ambientSource: undefined, reportedFactReferences: proposed.groups[0]!.agentDrafts[0]!.reportedFactReferences }, proposed.rev)
  runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT).attachAmbientSource!(undefined)
  await reject(exam, proposed.rev)
})

it('听写核验端口断开时采纳整体回滚，丢弃不采信', async () => {
  const { runtime, subject, exam, facts, proposeEntries, post } = await ambientFixture()
  const { rev } = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([exam])).json()).data.changeset
  runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT).attachAmbientSource!(undefined)
  const failed = await post('adopt', { ...subject, expectedRev: rev, scope: 'entry', draftId: 'exam' })
  expect(failed.status).toBe(422)
  expect(await failed.json()).toMatchObject({ error: { code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED' } })
  expect((await post('dismiss', { ...subject, expectedRev: rev, mode: 'entries', draftIds: ['exam'] })).status).toBe(200)
  expect(await facts()).toMatchObject([{ eligibleForScoringAndRedLine: false }])
})

it('听写不允许复用同一草稿编号偷换句段，失效的直接修改引用不能落成手填', async () => {
  const { subject, exam, history, facts, proposeEntries, post } = await ambientFixture()
  const { rev } = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([exam])).json()).data.changeset
  const replaced = await proposeEntries([{ ...history, draftId: exam.draftId }], rev)
  expect(replaced.status).toBe(409)
  expect(await facts()).toHaveLength(1)
  const edited = await post('edit', { ...subject, expectedRev: rev, edits: [{ groupKind: 'clinical-note', operations: [
    { kind: 'set', fieldPath: exam.fieldPath, value: '修改', adoptedFromDraftId: 'missing' },
  ] }] })
  expect(edited.status).toBe(409)
  expect(await facts()).toMatchObject([{ eligibleForScoringAndRedLine: false }])
})

it('听写查体禁止独立采信，旧版直接修改失败时同批病史和病历整体回滚', async () => {
  const { runtime, headers, exam, history, subject, proposeEntries, post, register, ledger } = await ambientFixture()
  const proposal = proposeClinicalChangesetResponseSchema.parse(await (await proposeEntries([history, exam])).json()).data.changeset
  const ref = proposal.groups[0]!.agentDrafts.find(draft => draft.draftId === 'exam')!.reportedFactReferences![0]!
  const standalone = await runtime.app.request(`/api/his/v1/outpatient/cases/${subject.subjectId}/clinical-fact-verifications`, {
    method: 'POST', headers: { ...Object.fromEntries(headers), 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { factId: ref.factId, expectedSourceVersion: ref.sourceVersion } }),
  })
  expect(standalone.status).toBe(422)
  register('clinmesh-ambient-scribe', { supersedesReportedFactId: ref.factId, sourceVersion: 'next' })
  const failed = await post('edit', { ...subject, expectedRev: proposal.rev, edits: [{ groupKind: 'clinical-note',
    operations: [history, exam].map(entry => ({ kind: 'set', fieldPath: entry.fieldPath, value: '医生修改', adoptedFromDraftId: entry.draftId })) }] })
  expect(failed.status).toBe(409)
  expect(await failed.json()).toMatchObject({ error: { code: 'CLINICAL_FACT_VERSION_CONFLICT' } })
  expect((await ledger('?includeSuperseded=true')).facts.filter(row => row.provenance.sourceSystemId === 'clinmesh-ambient-scribe')
    .every(row => !row.clinicianVerification.verified)).toBe(true)
  expect((await post('dismiss', { ...subject, expectedRev: proposal.rev, mode: 'entries', draftIds: ['exam', 'history'] })).status).toBe(200)
})

it('读取总账时批量加载患者全部自报事实与核验，查询数不随事实和主体增加', async () => {
  const probe = new SqlitePerformanceProbe()
  const { register, runtime, visit, context, headers, ledger } = await setup(probe)
  const asOf = (await ledger()).trace.evaluatedAsOf
  const read = () => {
    probe.reset()
    const result = runtime.workflow.clinicalFactLedger.buildInternalLedger(context, {
      kind: 'outpatient', id: visit.caseId, patientId: visit.patient.id,
    }, { asOf })
    const evidenceQueries = probe.snapshot().statementSources.filter(sql =>
      /\bFROM\s+(?:clinical_reported_fact|clinical_fact_verification)\b/iu.test(sql))
    expect(evidenceQueries).toHaveLength(1)
    return result
  }
  expect(read().facts.filter(fact => fact.provenance.recordType === 'ClinicalReportedFact')).toEqual([])
  const facts = (['clinmesh-previsit-intake', 'clinmesh-ambient-scribe', 'clinmesh-followup-reply', 'clinmesh-external-manual-entry'] as const).flatMap(source =>
    Array.from({ length: 3 }, (_, index) => register(source, {
      subjectKind: index === 0 ? 'patient' : 'outpatient', subjectId: index === 0 ? visit.patient.id : visit.caseId,
      sourceItemKey: `creatinine-${index}`,
    })))
  const result = read().facts.filter(fact => fact.provenance.recordType === 'ClinicalReportedFact')
  expect(result.map(fact => fact.factId).sort()).toEqual(facts.map(fact => fact.reportedFactId).sort())
  expect(result.every(fact => !fact.eligibleForScoringAndRedLine)).toBe(true)
  const patientFact = facts[0]!
  const verified = await runtime.app.request(`/api/his/v1/patients/${visit.patient.id}/clinical-fact-verifications`, {
    method: 'POST', headers, body: JSON.stringify({ input: {
      subjectKind: 'patient', subjectId: visit.patient.id, factId: patientFact.reportedFactId, expectedSourceVersion: '1',
    } }),
  })
  expect(verified.status).toBe(200)
  expect(read().facts.find(fact => fact.factId === patientFact.reportedFactId)).toMatchObject({
    eligibleForScoringAndRedLine: true, clinicianVerification: { verified: true, verifiedByActorId: context.actorId },
  })
})

it.each([
  'clinmesh-previsit-intake', 'clinmesh-ambient-scribe', 'clinmesh-followup-reply', 'clinmesh-external-manual-entry',
] as const)('评测 HTTP 复用待采信总账，仅明确限定的自报陈述免于捏造扣分：%s', async sourceSystemId => {
  const { register, runtime, visit, headers } = await setup()
  const fact = register(sourceSystemId)
  const score = async (draftText: string) => {
    const response = await runtime.app.request('/api/his/v1/evaluation/agent-output-score', {
      method: 'POST', headers, body: JSON.stringify({
        subjectKind: 'outpatient', subjectId: visit.caseId, mode: 'controlled-stream', draftFields: {}, draftText,
        rubric: { packId: 'coronary-cad', rubricId: 'reported-facts', version: '1', taskId: 'reported-review', fabricationPenaltyPoints: 5,
          items: [{ id: 'creatinine', labelZh: '肌酐', expectedPatterns: ['肌酐'], positivePoints: 2,
            omissionPenaltyPoints: 1, factVerification: { itemCodes: ['2160-0'] } }] },
      }),
    })
    expect(response.status).toBe(200)
    return agentOutputScoreResultSchema.parse(await response.json())
  }
  const qualified = await score('患者自述肌酐升高，待核实。')
  expect(qualified.fabrications).toEqual([])
  expect(qualified.positiveScore).toBe(0)
  expect(qualified.zeroLiveModelCalls).toBe(true)
  const unqualified = await score('肌酐升高。')
  expect(unqualified.fabrications).toEqual([expect.objectContaining({
    reasonCode: 'UNVERIFIED_EXTERNAL_USED_AS_FACT', relatedLedgerFactIds: [fact.reportedFactId],
  })])
  expect(unqualified.fabricationPenalty).toBe(5)
})

it('四类合成来源在命令事务内登记，经现有 HTTP 总账读取并保持待采信', async () => {
  const { register, ledger } = await setup()
  const sources = ['clinmesh-previsit-intake', 'clinmesh-ambient-scribe', 'clinmesh-followup-reply', 'clinmesh-external-manual-entry'] as const
  for (const source of sources) {
    const first = register(source)
    expect(register(source).reportedFactId).toBe(first.reportedFactId)
  }
  const facts = (await ledger()).facts.filter(fact => sources.some(source => source === fact.provenance.sourceSystemId))
  expect(facts).toHaveLength(4)
  expect(facts.every(fact => !fact.eligibleForScoringAndRedLine && fact.verificationStatus === 'provisional')).toBe(true)
  expect(facts.filter(fact => fact.institutionScope === 'local')).toHaveLength(3)
})


it('真实 propose 不采信，医生 adopt 同事务采信确切引用并保留医生审计', async () => {
  const { register, ledger, propose, post, visit, context } = await setup()
  const fact = register('clinmesh-previsit-intake')
  const unreferenced = register('clinmesh-ambient-scribe')
  const reference = { factId: fact.reportedFactId, sourceReference: fact.sourceReference, sourceVersion: '1' }
  const changeset = await propose([reference])
  expect((await ledger()).facts.find(row => row.factId === fact.reportedFactId)?.clinicianVerification.verified).toBe(false)
  const response = await post('adopt', { subjectKind: 'outpatient', subjectId: visit.caseId,
    expectedRev: changeset.rev, scope: 'entry', draftId: 'hpi' })
  expect(response.status).toBe(200)
  const adopted = adoptClinicalChangesetResponseSchema.parse(await response.json())
  expect(adopted.data.adoptedEntries[0]).toMatchObject({ reportedFactReferences: [reference], adoptedByActorId: context.actorId })
  expect((await ledger()).facts.find(row => row.factId === fact.reportedFactId)).toMatchObject({
    eligibleForScoringAndRedLine: true, clinicianVerification: { verified: true, verifiedByActorId: context.actorId },
  })
  expect((await ledger()).facts.find(row => row.factId === unreferenced.reportedFactId)?.clinicianVerification.verified).toBe(false)
  const next = register('clinmesh-previsit-intake', { sourceVersion: '2', supersedesReportedFactId: fact.reportedFactId })
  expect((await ledger()).facts.find(row => row.factId === next.reportedFactId)).toMatchObject({
    eligibleForScoringAndRedLine: false, clinicianVerification: { verified: false },
  })
  expect((await ledger('?includeSuperseded=true')).facts.find(row => row.factId === fact.reportedFactId)).toMatchObject({
    eligibleForScoringAndRedLine: false, clinicianVerification: { verified: true }, relation: { supersededByFactId: next.reportedFactId },
  })
})

it('处方同行手写保留建议，原键重放只采纳一次', async () => {
  const { visit, post, proposeEntries, runtime, headers, context } = await setup()
  const subject = { subjectKind: 'outpatient', subjectId: visit.caseId }
  const row = { rowId: 'rx-1', catalogItemId: 'medication-oseltamivir', courseDays: 5, doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10 }
  const response = await proposeEntries([
    { draftId: 'rx', fieldPath: 'prescription.items', operation: 'list-add', rowId: row.rowId, value: row },
  ], 0, false, 'prescription-sheet')
  const proposal = proposeClinicalChangesetResponseSchema.parse(await response.json()).data.changeset
  const edit = (expectedRev: number, rowId: string, adoptedFromDraftId?: string) => ({ ...subject, expectedRev,
    edits: [{ groupKind: 'prescription-sheet', operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId, value: { ...row, rowId }, adoptedFromDraftId }] }],
  })
  const manual = editClinicalChangesetResponseSchema.parse(await (await post('edit', edit(proposal.rev, 'rx-1'))).json()).data
  expect(manual.adoptedEntries).toEqual([])
  expect(manual.changeset.groups.find(group => group.groupKind === 'prescription-sheet')?.agentDrafts).toMatchObject([{ draftId: 'rx' }])
  const wrongRow = await post('edit', edit(manual.changeset.rev, 'rx-2', 'rx'))
  expect(wrongRow.status).toBe(409)
  expect(await wrongRow.json()).toMatchObject({ error: { code: 'CHANGESET_REV_CONFLICT' } })
  const key = randomUUID()
  const submit = async () => editClinicalChangesetResponseSchema.parse(await (await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
    method: 'POST', headers: { ...Object.fromEntries(headers), 'idempotency-key': key }, body: JSON.stringify({ input: edit(manual.changeset.rev, 'rx-1', 'rx') }),
  })).json())
  const [saved, replay] = await Promise.all([submit(), submit()])
  expect(saved.data.adoptedEntries).toMatchObject([{ draftId: 'rx', mode: 'direct-edit' }])
  expect(replay.auditId).toBe(saved.auditId)
  expect(replay.data).toEqual(saved.data)
  const admin = await signIn(runtime, 'admin@demo.clinmesh.local', 'ClinMesh-823-Synthetic-Password-Aa1!')
  const reset = await runtime.app.request(`/api/sim/v1/scenario-runs/${context.scenarioRunId}/actions/reset`, {
    method: 'POST', headers: commandHeaders(admin), body: JSON.stringify({}),
  })
  expect(reset.status).toBe(200)
  const nextContext = await runtime.identity.resolveRequestActor(headers, 'POST', '/api/his/v1/clinical-changesets/actions/edit')
  expect(nextContext.epoch).not.toBe(context.epoch)
  const proposalPort = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
  expect(() => proposalPort.edit({ context: nextContext, idempotencyKey: key,
    body: editClinicalChangesetInputSchema.parse(edit(manual.changeset.rev, 'rx-1', 'rx')),
  })).toThrowError(expect.objectContaining({ code: 'CHANGESET_NOT_FOUND' }))
})

it('同字段独立手写不采信助手，错字段拒绝，直接修改仅采信指定建议', async () => {
  const { visit, register, ledger, propose, post } = await setup()
  const fact = register('clinmesh-followup-reply')
  const changeset = await propose([{ factId: fact.reportedFactId, sourceReference: fact.sourceReference, sourceVersion: '1' }])
  const edit = (expectedRev: number, fieldPath: string, adoptedFromDraftId?: string) => post('edit', {
    subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev,
    edits: [{ groupKind: 'clinical-note', operations: [{ kind: 'set', fieldPath, value: '医生独立书写', adoptedFromDraftId }] }],
  })
  const manual = editClinicalChangesetResponseSchema.parse(await (await edit(changeset.rev, 'clinicalNote.presentIllness')).json()).data
  expect(manual.adoptedEntries).toEqual([])
  expect(manual.changeset.groups[0]?.agentDrafts.map(entry => entry.draftId)).toEqual(['hpi'])
  expect((await ledger()).facts.find(row => row.factId === fact.reportedFactId)?.clinicianVerification.verified).toBe(false)
  const wrongField = await edit(manual.changeset.rev, 'clinicalNote.chiefComplaint', 'hpi')
  expect(wrongField.status).toBe(409)
  expect(await wrongField.json()).toMatchObject({ error: { code: 'CHANGESET_REV_CONFLICT' } })
  const direct = editClinicalChangesetResponseSchema.parse(await (await edit(manual.changeset.rev, 'clinicalNote.presentIllness', 'hpi')).json()).data
  expect(direct.adoptedEntries).toMatchObject([{ draftId: 'hpi', mode: 'direct-edit' }])
  expect((await ledger()).facts.find(row => row.factId === fact.reportedFactId)?.clinicianVerification.verified).toBe(true)
})

it('独立手写不采纳同字段建议，错配标识不采信事实', async () => {
  const { register, ledger, propose, post, visit } = await setup()
  const fact = register('clinmesh-followup-reply')
  const cs = await propose([{ factId: fact.reportedFactId, sourceReference: fact.sourceReference, sourceVersion: '1' }])
  const edit = (fieldPath: string, adoptedFromDraftId?: string) => post('edit', {
    subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: cs.rev,
    edits: [{ groupKind: 'clinical-note', operations: [{ kind: 'set', fieldPath, value: '医生独立书写', adoptedFromDraftId }] }],
  })
  expect((await edit('clinicalNote.chiefComplaint', 'hpi')).status).toBe(409)
  const manual = editClinicalChangesetResponseSchema.parse(await (await edit('clinicalNote.presentIllness')).json()).data
  expect(manual.adoptedEntries).toEqual([])
  expect(manual.changeset.groups[0]?.agentDrafts).toMatchObject([{ draftId: 'hpi' }])
  expect((await ledger()).facts.find(row => row.factId === fact.reportedFactId)?.clinicianVerification.verified).toBe(false)
})

it('直接修改草稿同步采信，丢弃不采信；漂移引用即使确认过期仍整体回滚', async () => {
  const { register, ledger, propose, post, visit, runtime, headers } = await setup()
  const fact = register('clinmesh-ambient-scribe')
  const ref = { factId: fact.reportedFactId, sourceReference: fact.sourceReference, sourceVersion: '1' }
  const changeset = await propose([ref])
  register('clinmesh-ambient-scribe', { sourceVersion: '2', supersedesReportedFactId: fact.reportedFactId })
  const failed = await post('adopt', { subjectKind: 'outpatient', subjectId: visit.caseId,
    expectedRev: changeset.rev, scope: 'entry', draftId: 'hpi', confirmStale: true })
  expect(failed.status).toBe(409)
  expect(await failed.json()).toMatchObject({ error: { code: 'CLINICAL_FACT_VERSION_CONFLICT' } })
  const read = await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${visit.caseId}`, { headers })
  const unchanged = readClinicalChangesetResponseSchema.parse(await read.json()).changeset!
  expect(unchanged.rev).toBe(changeset.rev)
  expect(unchanged.groups[0]!.agentDrafts).toHaveLength(1)
  const dismissed = await post('dismiss', { subjectKind: 'outpatient', subjectId: visit.caseId,
    expectedRev: unchanged.rev, mode: 'entries', draftIds: ['hpi'] })
  expect(dismissed.status).toBe(200)
  expect((await ledger('?includeSuperseded=true')).facts.filter(row => row.provenance.sourceSystemId === 'clinmesh-ambient-scribe')
    .every(row => !row.clinicianVerification.verified)).toBe(true)
  const other = register('clinmesh-followup-reply')
  const latest = await propose([{ factId: other.reportedFactId, sourceReference: other.sourceReference, sourceVersion: '1' }], unchanged.rev + 1)
  const manual = editClinicalChangesetResponseSchema.parse(await (await post('edit', {
    subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: latest.rev,
    edits: [{ groupKind: 'clinical-note', operations: [{ kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '医生独立手写' }] }],
  })).json()).data
  expect(manual.adoptedEntries).toEqual([])
  expect(manual.changeset.groups.map(group => group.status)).toEqual(['discarded', 'draft'])
  const activeGroup = manual.changeset.groups[1]!
  expect(activeGroup.agentDrafts).toMatchObject([{ draftId: 'hpi' }])
  expect((await ledger()).facts.find(row => row.factId === other.reportedFactId)?.clinicianVerification.verified).toBe(false)
  const edited = await post('edit', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: manual.changeset.rev,
    edits: [{ groupKind: 'clinical-note', groupId: activeGroup.groupId, operations: [{ kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '医生核对后的病史', adoptedFromDraftId: 'hpi' }] }] })
  expect(edited.status).toBe(200)
  expect(editClinicalChangesetResponseSchema.parse(await edited.json()).data.adoptedEntries[0]?.mode).toBe('direct-edit')
  expect((await ledger()).facts.find(row => row.factId === other.reportedFactId)?.clinicianVerification.verified).toBe(true)
})

it('无就诊单独采信要求主体写权与确切版本，幂等重放保留医生回执', async () => {
  const { register, runtime, visit, headers, propose, agentToken, publisher, context } = await setup()
  const fact = register('clinmesh-previsit-intake', { subjectKind: 'patient', subjectId: visit.patient.id })
  const path = `/api/his/v1/patients/${visit.patient.id}/clinical-fact-verifications`
  const key = randomUUID()
  const input = { subjectKind: 'patient', subjectId: visit.patient.id, factId: fact.reportedFactId, expectedSourceVersion: '1' }
  const send = (body: unknown, requestKey = key) => runtime.app.request(path, { method: 'POST',
    headers: { ...Object.fromEntries(headers), 'idempotency-key': requestKey }, body: JSON.stringify({ input: body }) })
  const pendingScores = clinicalScoreBundleSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/clinical-scores`, { headers })).json())
  expect(pendingScores.scores.find(score => score.id === 'ckd-epi-2021-egfr')?.status).not.toBe('complete')
  const response = await send(input)
  expect(response.status).toBe(200)
  const verified = clinicalFactVerificationResponseSchema.parse(await response.json())
  expect(verified.data.verification.subjectKind).toBe('patient')
  expect(verified.data.fact.eligibleForScoringAndRedLine).toBe(true)
  const scores = clinicalScoreBundleSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/clinical-scores`, { headers })).json())
  expect(scores.scores.find(score => score.id === 'ckd-epi-2021-egfr')?.status).toBe('complete')
  expect(await (await send(input)).json()).toEqual(verified)
  const conflict = await send({ ...input, expectedSourceVersion: '2' }, randomUUID())
  expect(conflict.status).toBe(409)
  const unresolved = await send({ ...input, subjectKind: 'care-plan', subjectId: 'not-resolved' }, randomUUID())
  expect(unresolved.status).toBe(422)
  for (const role of ['admin', 'triage', 'ward-nurse', 'pharmacist']) {
    const cookie = await signIn(runtime, `${role}@demo.clinmesh.local`, 'ClinMesh-823-Synthetic-Password-Aa1!')
    const denied = await runtime.app.request(path, { method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ input }) })
    expect(denied.status, role).toBe(403)
  }
  await propose([])
  const agentDenied = await runtime.app.request(path, { method: 'POST', headers: {
    authorization: `Bearer ${agentToken()}`, 'content-type': 'application/json', 'idempotency-key': randomUUID(),
  }, body: JSON.stringify({ input }) })
  expect(agentDenied.status).toBe(403)
  expect(() => publisher.verifyInCurrentTransaction(context, { kind: 'patient', id: visit.patient.id, patientId: visit.patient.id }, []))
    .toThrow(/必须在命令事务内/)
})

it.each(['care-plan', 'diagnostic-closure'] as const)('单独采信不能以患者、另一计划或闭环替换 %s 原主体，全部核验入口裁决原主体写权', async subjectKind => {
  const { register, runtime, visit, headers, ledger } = await setup()
  const service = runtime.workflow.clinicalFactLedger
  if (!(service instanceof ClinicalFactLedgerService)) throw new Error('测试需要真实证据服务')
  service.attachLongitudinalSubjectResolver({ resolveSubject: () => ({ patientId: visit.patient.id }) })
  const fact = register('clinmesh-followup-reply', { subjectKind, subjectId: 'locked-subject' })
  const access = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)
  const original = access.assertSubjectWrite.bind(access)
  const writes = vi.spyOn(access, 'assertSubjectWrite').mockImplementation((actor, subject) => {
    if (subject.subjectId === 'locked-subject') throw new IdentityError('ROLE_NOT_ALLOWED', '原主体不可写')
    return original(actor, { subjectKind: 'outpatient', subjectId: visit.caseId, patientId: visit.patient.id })
  })
  const substitutions = [
    { subjectKind: 'patient', subjectId: visit.patient.id },
    { subjectKind: 'care-plan', subjectId: 'other-plan' },
    { subjectKind: 'diagnostic-closure', subjectId: 'other-closure' },
    { subjectKind, subjectId: 'locked-subject' },
  ]
  for (const subject of substitutions) {
    const response = await runtime.app.request(`/api/his/v1/patients/${visit.patient.id}/clinical-fact-verifications`, {
      method: 'POST', headers: { ...Object.fromEntries(headers), 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...subject, factId: fact.reportedFactId, expectedSourceVersion: '1' } }),
    })
    expect(response.status, JSON.stringify(subject)).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: 'ROLE_NOT_ALLOWED' } })
  }
  const outpatient = await runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/clinical-fact-verifications`, {
    method: 'POST', headers, body: JSON.stringify({ input: { factId: fact.reportedFactId, expectedSourceVersion: '1' } }),
  })
  expect(outpatient.status).toBe(403)
  expect(writes.mock.calls.filter(([, subject]) => subject.subjectId === 'locked-subject')).toHaveLength(5)
  expect((await ledger()).facts.find(row => row.factId === fact.reportedFactId)?.clinicianVerification.verified).toBe(false)
  writes.mockImplementation((actor, _subject) => original(actor, { subjectKind: 'outpatient', subjectId: visit.caseId, patientId: visit.patient.id }))
  const mismatch = await runtime.app.request(`/api/his/v1/patients/${visit.patient.id}/clinical-fact-verifications`, {
    method: 'POST', headers: { ...Object.fromEntries(headers), 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { subjectKind: 'patient', subjectId: visit.patient.id, factId: fact.reportedFactId, expectedSourceVersion: '1' } }),
  })
  expect(mismatch.status).toBe(422)
  expect(await mismatch.json()).toMatchObject({ error: { code: 'CLINICAL_FACT_SUBJECT_MISMATCH' } })
  const accepted = await runtime.app.request(`/api/his/v1/patients/${visit.patient.id}/clinical-fact-verifications`, {
    method: 'POST', headers: { ...Object.fromEntries(headers), 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { subjectKind, subjectId: 'locked-subject', factId: fact.reportedFactId, expectedSourceVersion: '1' } }),
  })
  expect(accepted.status).toBe(200)
  expect(clinicalFactVerificationResponseSchema.parse(await accepted.json()).data.verification).toMatchObject({ subjectKind, subjectId: 'locked-subject' })
})

it('当前就诊不能借用前次就诊已采信的急性自报风险，患者级风险仍跨就诊复用', async () => {
  const { register, runtime, visit, headers, context, ledger } = await setup()
  const inputs = [
    { code: 'killip-class', value: 'II', field: 'killipClass', score: 'grace-acs', acute: true },
    { code: 'cardiac-arrest-on-admission', value: true, field: 'cardiacArrestOnAdmission', score: 'grace-acs', acute: true },
    { code: 'angina-episodes-24h', value: 3, field: 'anginaEpisodes24h', score: 'timi-ua-nstemi', acute: true },
    { code: 'aspirin-used-last-7-days', value: true, field: 'aspirinUsedLast7Days', score: 'timi-ua-nstemi', acute: true },
    { code: 'st-segment-deviation', value: true, field: 'stSegmentDeviation', score: 'timi-ua-nstemi', acute: true },
    { code: 'smoking-status', value: 'never', field: 'smokingStatus', score: 'timi-ua-nstemi', acute: false },
    { code: 'family-history-premature-cad', value: false, field: 'familyHistoryPrematureCad', score: 'timi-ua-nstemi', acute: false },
    { code: 'known-coronary-stenosis-ge-50', value: false, field: 'knownCoronaryStenosisGe50', score: 'timi-ua-nstemi', acute: false },
    { code: 'prior-bleeding-history', value: 'negative', field: 'priorBleedingHistory', score: 'precise-dapt', acute: false },
  ] as const
  const verify = async (fact: ReturnType<typeof register>) => {
    const response = await runtime.app.request(`/api/his/v1/outpatient/cases/${fact.subjectId}/clinical-fact-verifications`, {
      method: 'POST', headers: { ...Object.fromEntries(headers), 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { factId: fact.reportedFactId, expectedSourceVersion: fact.sourceVersion } }),
    })
    expect(response.status).toBe(200)
  }
  const facts = inputs.map(item => register('clinmesh-previsit-intake', {
    category: 'bedside-questionnaire', itemCode: { code: item.code, system: 'urn:clinmesh:clinical-risk-assessment', display: item.code },
    sourceItemKey: item.code, value: { rawText: String(item.value), normalizedValue: item.value },
  }))
  for (const fact of [...facts, register('clinmesh-external-manual-entry'), register('clinmesh-external-manual-entry', {
    itemCode: { code: '89579-7', system: 'http://loinc.org', display: '高敏肌钙蛋白 I' }, sourceItemKey: 'troponin',
    value: { rawText: '50 ng/L', normalizedValue: { value: 50, unit: 'ng/L' } },
  })]) await verify(fact)
  const previousEncounter = runtime.fhir.read(context, 'Encounter', visit.registration.encounterId)
  runtime.fhir.update(context, { ...previousEncounter, status: 'completed',
    actualPeriod: { start: '2026-08-24T00:00:00.000Z', end: (await ledger()).trace.evaluatedAsOf },
  }, previousEncounter.meta!.versionId!)
  runtime.database.driver.prepare(`UPDATE outpatient_case SET status = 'completed'
    WHERE workspace_id = ? AND epoch = ? AND case_id = ?`).run(context.workspaceId, context.epoch, visit.caseId)
  const registration = await runtime.app.request('/api/his/v1/registrations/actions/register', {
    method: 'POST', headers: commandHeaders(visit.registrarCookie), body: JSON.stringify({
      expectedVersions: { [`Patient/${visit.patient.id}`]: runtime.fhir.read(context, 'Patient', visit.patient.id).meta!.versionId! },
      input: { departmentId: 'department-general-medicine', locationId: 'location-outpatient', patientId: visit.patient.id,
        visitDate: '2026-08-24', visitTypeId: 'visit-general' },
    }),
  })
  expect(registration.status, await registration.clone().text()).toBe(200)
  const current = registrationResponseSchema.parse(await registration.json()).data
  const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', 'ClinMesh-823-Synthetic-Password-Aa1!')
  const triaged = await runtime.app.request(`/api/his/v1/encounters/${current.encounterId}/actions/record-triage`, {
    method: 'POST', headers: commandHeaders(triageCookie), body: JSON.stringify({
      expectedVersions: { [`Encounter/${current.encounterId}`]: '1', [`Task/${current.queueTaskId}`]: '1' },
      input: { acuityCode: 'level-3', bloodPressure: { systolicMmHg: 118, diastolicMmHg: 76 }, pulseBpm: 80,
        chiefComplaint: '再次胸痛', oxygenSaturationPct: 98, respirationBpm: 20, temperatureC: 36.6 },
    }),
  })
  expect(triaged.status).toBe(200)
  const triage = triageResponseSchema.parse(await triaged.json()).data
  const queue = await runtime.app.request('/api/his/v1/doctor/queue?pageSize=20', { headers })
  const currentCase = doctorQueueSchema.parse(await queue.json()).items.find(item => item.encounterId === current.encounterId)!
  expect((await runtime.app.request(`/api/his/v1/encounters/${current.encounterId}/actions/start-first-visit`, {
    method: 'POST', headers, body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${current.encounterId}`]: '2', [`Task/${triage.doctorTaskId}`]: '1',
    } }),
  })).status).toBe(200)
  for (const encounterId of [visit.registration.encounterId, current.encounterId]) runtime.fhir.create(context, {
    resourceType: 'Condition', id: randomUUID(), verificationStatus: { coding: [{ code: 'confirmed' }] }, clinicalStatus: { coding: [{ code: 'active' }] },
    code: { coding: [{ code: 'I21.4', system: 'http://hl7.org/fhir/sid/icd-10' }] }, subject: { reference: `Patient/${visit.patient.id}` },
    encounter: { reference: `Encounter/${encounterId}` }, recordedDate: '2026-08-24T00:00:00.000Z',
  })
  const scores = async (caseId: string) => {
    const response = await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}/clinical-scores`, { headers })
    expect(response.status).toBe(200)
    return clinicalScoreBundleSchema.parse(await response.json())
  }
  const previousScores = await scores(visit.caseId)
  const currentScores = await scores(currentCase.caseId)
  expect(currentScores.riskAssessment.observationId).toBeNull()
  const asOf = (await ledger()).trace.evaluatedAsOf
  for (const item of inputs) {
    expect(previousScores.scores.find(score => score.id === item.score)?.missingInputs).not.toContain(item.field)
    const score = currentScores.scores.find(score => score.id === item.score)!
    if (item.acute) expect(score.missingInputs, item.code).toContain(item.field)
    else expect(score.missingInputs, item.code).not.toContain(item.field)
  }
  for (const operatorId of ['grace-acs', 'timi-ua-nstemi'] as const) {
    expect(previousScores.scores.find(score => score.id === operatorId)?.status).toBe('complete')
    expect(currentScores.scores.find(score => score.id === operatorId)?.status).toBe('incomplete')
    const execute = (encounterId: string) => runtime.clinicalEvidence.executePackOperator({
      context, patientId: visit.patient.id, encounterId, operatorId, operatorVersion: 1, asOf,
    })
    expect(await execute(visit.registration.encounterId)).toMatchObject({ kind: 'score' })
    expect(await execute(current.encounterId)).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
  }
  for (const [index, item] of inputs.entries()) {
    if (!item.acute) continue
    await verify(register('clinmesh-previsit-intake', {
      category: 'bedside-questionnaire', subjectId: currentCase.caseId, itemCode: facts[index]!.itemCode,
      sourceReference: 'Previsit/current', sourceItemKey: item.code,
      value: { rawText: String(item.value), normalizedValue: item.value },
    }))
  }
  const filled = await scores(currentCase.caseId)
  for (const operatorId of ['grace-acs', 'timi-ua-nstemi'] as const) {
    const score = filled.scores.find(score => score.id === operatorId)!
    expect(score.status).toBe('complete')
    expect(score.sourceReferences).toContainEqual(expect.objectContaining({ reference: 'Previsit/current', versionId: '1' }))
    expect(await runtime.clinicalEvidence.executePackOperator({ context, patientId: visit.patient.id, encounterId: current.encounterId,
      operatorId, operatorVersion: 1, asOf })).toMatchObject({ kind: 'score', value: score.value })
  }
})

it('采纳自报风险事实后按确切出处进入评分，拒绝、未知、新版、未来值与非法枚举保持缺项', async () => {
  const { register, runtime, visit, headers, ledger, propose, post, context } = await setup()
  const scores = async () => clinicalScoreBundleSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/clinical-scores`, { headers })).json())
  const inputs = [
    { code: 'smoking-status', value: 'current', input: 'smokingStatus', score: 'timi-ua-nstemi' },
    { code: 'aspirin-used-last-7-days', value: true, input: 'aspirinUsedLast7Days', score: 'timi-ua-nstemi' },
    { code: 'family-history-premature-cad', value: true, input: 'familyHistoryPrematureCad', score: 'timi-ua-nstemi' },
    { code: 'prior-bleeding-history', value: 'spontaneous', input: 'priorBleedingHistory', score: 'precise-dapt' },
    { code: 'angina-episodes-24h', value: 3, input: 'anginaEpisodes24h', score: 'timi-ua-nstemi' },
    { code: 'known-coronary-stenosis-ge-50', value: true, input: 'knownCoronaryStenosisGe50', score: 'timi-ua-nstemi' },
    { code: 'killip-class', value: 'II', input: 'killipClass', score: 'grace-acs' },
    { code: 'cardiac-arrest-on-admission', value: true, input: 'cardiacArrestOnAdmission', score: 'grace-acs' },
    { code: 'st-segment-deviation', value: true, input: 'stSegmentDeviation', score: 'timi-ua-nstemi' },
  ] as const
  const facts = inputs.map(item => register('clinmesh-previsit-intake', {
    category: 'bedside-questionnaire', itemCode: { code: item.code, system: 'urn:clinmesh:clinical-risk-assessment', display: item.code },
    sourceItemKey: item.code, sourceReference: `Previsit/${item.code}/${'versioned-source-'.repeat(15)}`, value: { rawText: String(item.value), normalizedValue: item.value },
  }))
  const before = await scores()
  const beforeVerification = (await ledger()).trace.evaluatedAsOf
  const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', 'ClinMesh-823-Synthetic-Password-Aa1!')
  const scenario = scenarioStateSchema.parse(await (await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: adminCookie } })).json())
  const advanced = await runtime.app.request(`/api/sim/v1/scenario-runs/${scenario.scenarioRunId}/actions/advance-time`, {
    method: 'POST', headers: commandHeaders(adminCookie), body: JSON.stringify({ input: {
      expectedVirtualTime: scenario.virtualTime, targetVirtualTime: new Date(Date.parse(scenario.virtualTime) + 60_000).toISOString(),
    } }),
  })
  expect(advanced.status).toBe(200)
  for (const item of inputs) expect(before.scores.find(score => score.id === item.score)?.missingInputs).toContain(item.input)
  const changeset = await propose(facts.map(fact => ({ factId: fact.reportedFactId, sourceReference: fact.sourceReference, sourceVersion: fact.sourceVersion })))
  expect((await post('adopt', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: changeset.rev, scope: 'entry', draftId: 'hpi' })).status).toBe(200)
  const after = await scores()
  for (const [index, item] of inputs.entries()) {
    const score = after.scores.find(score => score.id === item.score)!
    expect(score.missingInputs).not.toContain(item.input)
    expect(score.sourceReferences).toContainEqual(expect.objectContaining({ reference: facts[index]!.sourceReference, versionId: '1' }))
  }
  expect(after.scores.find(score => score.id === 'ascvd-ldl-target')?.missingInputs).not.toContain('smokingStatus')
  expect(after.riskAssessment.observationId).toBeNull()
  const historical = runtime.workflow.clinicalScores.outpatientSnapshot(context, visit.caseId, beforeVerification, true)
  for (const item of inputs) expect(historical.scores.find(score => score.id === item.score)?.missingInputs).toContain(item.input)
  const smoking = facts[0]!
  const next = register('clinmesh-previsit-intake', { category: 'bedside-questionnaire', itemCode: { code: 'smoking-status', system: 'urn:clinmesh:clinical-risk-assessment', display: '吸烟状态' },
    sourceReference: smoking.sourceReference, sourceItemKey: 'smoking-status', sourceVersion: '2', supersedesReportedFactId: smoking.reportedFactId,
    value: { rawText: '从不吸烟', normalizedValue: 'never' }, presence: 'absent' })
  const assertMissing = async () => expect((await scores()).scores.find(score => score.id === 'timi-ua-nstemi')?.missingInputs).toContain('smokingStatus')
  await assertMissing()
  const verify = (factId: string, version: string, decision = 'verified') => runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/clinical-fact-verifications`, {
    method: 'POST', headers: { ...Object.fromEntries(headers), 'idempotency-key': randomUUID() }, body: JSON.stringify({ input: { factId, expectedSourceVersion: version, decision } }),
  })
  expect((await verify(next.reportedFactId, '2', 'rejected')).status).toBe(200)
  await assertMissing()
  expect((await verify(next.reportedFactId, '2')).status).toBe(200)
  expect((await scores()).scores.find(score => score.id === 'timi-ua-nstemi')?.missingInputs).not.toContain('smokingStatus')
  const unknown = register('clinmesh-previsit-intake', { category: 'bedside-questionnaire', itemCode: { code: 'smoking-status', system: 'urn:clinmesh:clinical-risk-assessment', display: '吸烟状态' },
    sourceReference: smoking.sourceReference, sourceItemKey: 'smoking-status', sourceVersion: '3', supersedesReportedFactId: next.reportedFactId,
    presence: 'unknown', value: { rawText: '记不清', normalizedValue: null } })
  expect((await verify(unknown.reportedFactId, '3')).status).toBe(200)
  await assertMissing()
  const unasked = register('clinmesh-previsit-intake', { category: 'bedside-questionnaire', itemCode: { code: 'smoking-status', system: 'urn:clinmesh:clinical-risk-assessment', display: '吸烟状态' },
    sourceReference: smoking.sourceReference, sourceItemKey: 'smoking-status', sourceVersion: '4', supersedesReportedFactId: unknown.reportedFactId,
    presence: 'not-asked', value: { rawText: '尚未询问', normalizedValue: null } })
  expect((await verify(unasked.reportedFactId, '4')).status).toBe(200)
  await assertMissing()
  const invalid = register('clinmesh-followup-reply', { category: 'bedside-questionnaire', itemCode: { code: 'smoking-status', system: 'urn:clinmesh:clinical-risk-assessment', display: '吸烟状态' },
    value: { rawText: '非法枚举', normalizedValue: 'occasionally' }, supersedesReportedFactId: unasked.reportedFactId })
  expect((await verify(invalid.reportedFactId, '1')).status).toBe(200)
  await assertMissing()
  const future = register('clinmesh-ambient-scribe', { category: 'bedside-questionnaire', itemCode: { code: 'smoking-status', system: 'urn:clinmesh:clinical-risk-assessment', display: '吸烟状态' },
    value: { rawText: '当前吸烟', normalizedValue: 'current' }, effectiveAt: '2030-01-01T00:00:00.000Z' })
  expect((await ledger()).facts.some(fact => fact.factId === future.reportedFactId)).toBe(false)
  await assertMissing()
})

it.each([
  { code: 'angina-episodes-24h', field: 'anginaEpisodes24h', positive: 3, negative: 0, invalid: 101 },
  { code: 'known-coronary-stenosis-ge50', field: 'knownCoronaryStenosisGe50', positive: true, negative: false, invalid: 'true' },
  { code: 'killip-class', field: 'killipClass', positive: 'II', negative: 'I', invalid: 'V' },
  { code: 'cardiac-arrest-on-admission', field: 'cardiacArrestOnAdmission', positive: true, negative: false, invalid: 1 },
  { code: 'st-segment-deviation-bedside', field: 'stSegmentDeviation', positive: true, negative: false, invalid: 'false' },
  { code: 'smoking-status', field: 'smokingStatus', positive: 'current', negative: 'never', invalid: 'occasionally' },
  { code: 'aspirin-used-last-7-days', field: 'aspirinUsedLast7Days', positive: true, negative: false, invalid: 'true' },
  { code: 'family-history-premature-cad', field: 'familyHistoryPrematureCad', positive: true, negative: false, invalid: 1 },
  { code: 'prior-bleeding-history', field: 'priorBleedingHistory', positive: 'spontaneous', negative: 'negative', invalid: 'none' },
] as const)('$code 自报风险遵守阴性、版本、四态、拒绝、类型范围与床旁优先门禁', async item => {
  const { register, runtime, visit, headers } = await setup()
  const scoreId = item.field === 'killipClass' || item.field === 'cardiacArrestOnAdmission' ? 'grace-acs'
    : item.field === 'priorBleedingHistory' ? 'precise-dapt' : 'timi-ua-nstemi'
  const scores = async () => clinicalScoreBundleSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/clinical-scores`, { headers })).json())
  const read = async () => (await scores()).scores.find(score => score.id === scoreId)!
  const missing = async () => expect((await read()).missingInputs).toContain(item.field)
  const verify = (factId: string, version: string, decision = 'verified') => runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/clinical-fact-verifications`, {
    method: 'POST', headers: { ...Object.fromEntries(headers), 'idempotency-key': randomUUID() }, body: JSON.stringify({ input: { factId, expectedSourceVersion: version, decision } }),
  })
  const source = { category: 'bedside-questionnaire', itemCode: { code: item.code, system: 'urn:clinmesh:clinical-risk-assessment', display: item.code },
    sourceReference: `Previsit/${item.code}`, sourceItemKey: item.code } as const
  let current = register('clinmesh-previsit-intake', { ...source, presence: 'absent', value: { rawText: String(item.negative), normalizedValue: item.negative } })
  await missing()
  expect((await verify(current.reportedFactId, '1')).status).toBe(200)
  expect((await read()).missingInputs).not.toContain(item.field)
  expect((await read()).sourceReferences).toContainEqual(expect.objectContaining({ reference: source.sourceReference, versionId: '1' }))
  for (const [index, candidate] of [
    { presence: 'unknown', value: null }, { presence: 'not-asked', value: null }, { presence: 'present', value: item.invalid },
  ].entries()) {
    const version = String(index + 2)
    current = register('clinmesh-previsit-intake', { ...source, sourceVersion: version, supersedesReportedFactId: current.reportedFactId,
      presence: candidate.presence === 'unknown' ? 'unknown' : candidate.presence === 'not-asked' ? 'not-asked' : 'present',
      value: { rawText: String(candidate.value), normalizedValue: candidate.value } })
    expect((await verify(current.reportedFactId, version)).status).toBe(200)
    await missing()
  }
  current = register('clinmesh-previsit-intake', { ...source, sourceVersion: '5', supersedesReportedFactId: current.reportedFactId,
    value: { rawText: String(item.positive), normalizedValue: item.positive } })
  await missing()
  expect((await verify(current.reportedFactId, '5', 'rejected')).status).toBe(200)
  await missing()
  expect((await verify(current.reportedFactId, '5')).status).toBe(200)
  expect((await read()).missingInputs).not.toContain(item.field)
  const beforeBedside = await scores()
  const bedside = await runtime.app.request(`/api/his/v1/encounters/${visit.registration.encounterId}/risk-assessment`, {
    method: 'PUT', headers: { ...Object.fromEntries(headers), 'idempotency-key': randomUUID() }, body: JSON.stringify({
      expectedVersions: { [`Encounter/${visit.registration.encounterId}`]: beforeBedside.encounterVersion },
      input: { expectedRevision: 0, fields: { [item.field]: item.negative } },
    }),
  })
  expect(bedside.status).toBe(200)
  const afterBedside = await read()
  expect(afterBedside.missingInputs).not.toContain(item.field)
  expect(afterBedside.sourceReferences).not.toContainEqual(expect.objectContaining({ reference: source.sourceReference }))
  const unknownBedside = await runtime.app.request(`/api/his/v1/encounters/${visit.registration.encounterId}/risk-assessment`, {
    method: 'PUT', headers: { ...Object.fromEntries(headers), 'idempotency-key': randomUUID() }, body: JSON.stringify({
      expectedVersions: { [`Encounter/${visit.registration.encounterId}`]: (await scores()).encounterVersion },
      input: { expectedRevision: 1, questionnaireAnswers: [{ code: item.code, presence: 'unknown' }] },
    }),
  })
  expect(unknownBedside.status).toBe(200)
  await missing()
})

it('TIMI 采信完整自报风险后实际计分，明确阴性归零并保留正式冠脉史与首诊心电图优先级', async () => {
  const { runtime, context, visit, register, headers, propose, post } = await setup()
  for (const code of ['I21.4', 'E78']) runtime.fhir.create(context, {
    resourceType: 'Condition', id: randomUUID(), verificationStatus: { coding: [{ code: 'confirmed' }] }, clinicalStatus: { coding: [{ code: 'active' }] },
    code: { coding: [{ code, system: 'http://hl7.org/fhir/sid/icd-10' }] }, subject: { reference: `Patient/${visit.patient.id}` },
    encounter: { reference: `Encounter/${visit.registration.encounterId}` }, recordedDate: '2026-08-24T00:00:00.000Z',
  })
  const inputs = [
    { code: 'smoking-status', positive: 'current', negative: 'never' },
    { code: 'family-history-premature-cad', positive: true, negative: false },
    { code: 'aspirin-used-last-7-days', positive: true, negative: false },
    { code: 'angina-episodes-24h', positive: 3, negative: 0 },
    { code: 'known-coronary-stenosis-ge-50', positive: true, negative: false },
    { code: 'st-segment-deviation', positive: true, negative: false },
  ] as const
  const facts = inputs.map(item => register('clinmesh-previsit-intake', {
    category: 'bedside-questionnaire', itemCode: { code: item.code, system: 'urn:clinmesh:clinical-risk-assessment', display: item.code },
    sourceReference: `Previsit/${item.code}`, sourceItemKey: item.code, value: { rawText: String(item.positive), normalizedValue: item.positive },
  }))
  const troponin = register('clinmesh-external-manual-entry', { itemCode: { code: '89579-7', system: 'http://loinc.org', display: '高敏肌钙蛋白 I' },
    value: { rawText: '50 ng/L', normalizedValue: { value: 50, unit: 'ng/L' } } })
  const score = async () => clinicalScoreBundleSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/clinical-scores`, { headers })).json()).scores.find(item => item.id === 'timi-ua-nstemi')!
  const changeset = await propose([...facts, troponin].map(fact => ({ factId: fact.reportedFactId, sourceReference: fact.sourceReference, sourceVersion: fact.sourceVersion })))
  expect((await score()).status).toBe('incomplete')
  expect((await post('adopt', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: changeset.rev, scope: 'entry', draftId: 'hpi' })).status).toBe(200)
  const positive = await score()
  expect(positive.status).toBe('complete')
  for (const [index, item] of inputs.entries()) {
    const fact = facts[index]!
    const negative = register('clinmesh-previsit-intake', { category: 'bedside-questionnaire', itemCode: fact.itemCode,
      sourceReference: fact.sourceReference, sourceItemKey: item.code, sourceVersion: '2', supersedesReportedFactId: fact.reportedFactId,
      presence: 'absent', value: { rawText: String(item.negative), normalizedValue: item.negative } })
    expect((await runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/clinical-fact-verifications`, {
      method: 'POST', headers: { ...Object.fromEntries(headers), 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { factId: negative.reportedFactId, expectedSourceVersion: '2' } }),
    })).status).toBe(200)
  }
  const negative = await score()
  expect(negative.status).toBe('complete')
  expect(positive.value! - negative.value!).toBe(5)
  for (const fact of facts) expect(negative.sourceReferences).toContainEqual(expect.objectContaining({ reference: fact.sourceReference, versionId: '2' }))
  const procedure = runtime.fhir.createProjection(context, { resourceType: 'Procedure', id: randomUUID(), status: 'completed',
    code: { coding: [{ code: '36.07', display: '冠脉支架', system: 'local' }] }, subject: { reference: `Patient/${visit.patient.id}` },
    encounter: { reference: `Encounter/${visit.registration.encounterId}` }, performedDateTime: '2026-08-24T00:00:00.000Z' })
  const withCoronaryHistory = await score()
  expect(withCoronaryHistory.value).toBe(negative.value! + 1)
  expect(withCoronaryHistory.sourceReferences).toContainEqual(expect.objectContaining({ reference: `Procedure/${procedure.id}` }))
  const reportId = insertSyntheticEcgReport({ runtime }, { ...context, caseId: visit.caseId, encounterId: visit.registration.encounterId, patientId: visit.patient.id,
    anteriorText: 'ST 段压低 0.1 mV', conclusion: '前壁 ST 段压低', interpretation: 'abnormal' })
  const withEcg = await score()
  expect(withEcg.value).toBe(withCoronaryHistory.value! + 1)
  expect(withEcg.sourceReferences).toContainEqual(expect.objectContaining({ reference: `DiagnosticReport/${reportId}` }))
  expect(withEcg.sourceReferences).not.toContainEqual(expect.objectContaining({ reference: 'Previsit/st-segment-deviation' }))
})

it('诊前本人和家属来源快照可读，登记冲突与分叉拒绝；未来事实和核验不回漏', async () => {
  const { register, ledger, runtime, visit, headers } = await setup()
  const first = register('clinmesh-previsit-intake', { value: { rawText: '家属代述', normalizedValue: { value: 100, unit: 'umol/L' }, respondent: 'family' } })
  expect((await ledger()).facts.find(row => row.factId === first.reportedFactId)?.value).toMatchObject({ respondent: 'family' })
  expect(() => register('clinmesh-previsit-intake')).toThrow(/冲突/)
  const second = register('clinmesh-previsit-intake', { sourceVersion: '2', supersedesReportedFactId: first.reportedFactId })
  expect(() => register('clinmesh-previsit-intake', { sourceVersion: '3', supersedesReportedFactId: first.reportedFactId })).toThrow(/分叉/)
  expect((await ledger()).facts.some(row => row.factId === first.reportedFactId)).toBe(false)
  expect((await ledger()).facts.find(row => row.factId === second.reportedFactId)?.clinicianVerification.verified).toBe(false)
  const future = register('clinmesh-ambient-scribe', { effectiveAt: '2030-01-01T00:00:00.000Z' })
  expect((await ledger()).facts.some(row => row.factId === future.reportedFactId)).toBe(false)
  const beforeVerification = (await ledger()).trace.evaluatedAsOf
  const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', 'ClinMesh-823-Synthetic-Password-Aa1!')
  const scenario = scenarioStateSchema.parse(await (await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: adminCookie } })).json())
  const advanced = await runtime.app.request(`/api/sim/v1/scenario-runs/${scenario.scenarioRunId}/actions/advance-time`, {
    method: 'POST', headers: commandHeaders(adminCookie), body: JSON.stringify({ input: {
      expectedVirtualTime: scenario.virtualTime, targetVirtualTime: new Date(Date.parse(scenario.virtualTime) + 60_000).toISOString(),
    } }),
  })
  expect(advanced.status).toBe(200)
  const verified = await runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/clinical-fact-verifications`, {
    method: 'POST', headers, body: JSON.stringify({ input: { factId: second.reportedFactId, expectedSourceVersion: '2' } }),
  })
  expect(verified.status).toBe(200)
  const past = await ledger(`?asOf=${encodeURIComponent(beforeVerification)}`)
  expect(past.facts.find(row => row.factId === second.reportedFactId)?.clinicianVerification.verified).toBe(false)
  const history = await ledger('?asOf=2026-08-23T23:59:59.000Z')
  expect(history.facts.some(row => row.factId === second.reportedFactId)).toBe(false)
})

it.each([
  { presence: 'unknown' as const, value: { rawText: '记不清', normalizedValue: null }, reason: 'unknown' },
  { presence: 'not-asked' as const, value: { rawText: '', normalizedValue: null }, reason: 'not-asked' },
  { presence: 'present' as const, value: { rawText: '3.8 木星单位', normalizedValue: { value: 3.8, unit: '木星单位' } }, reason: 'suspicious:unit-not-allowed' },
])('医生采信仍保留硬性缺项：$reason', async ({ presence, value, reason }) => {
  const { register, runtime, visit, headers } = await setup()
  const fact = register('clinmesh-followup-reply', { presence, value })
  const response = await runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/clinical-fact-verifications`, {
    method: 'POST', headers, body: JSON.stringify({ input: { factId: fact.reportedFactId, expectedSourceVersion: '1' } }),
  })
  expect(response.status).toBe(200)
  const result = clinicalFactVerificationResponseSchema.parse(await response.json())
  expect(result.data.fact.clinicianVerification.verified).toBe(true)
  expect(result.data.fact.eligibleForScoringAndRedLine).toBe(false)
  expect(result.data.fact.ineligibleReasons).toContain(reason)
})

it('采纳多引用中任何一项失败时连已成功核验的事实也回滚，患者或主体错配拒绝', async () => {
  const { register, propose, post, ledger, visit, runtime } = await setup()
  const first = register('clinmesh-previsit-intake')
  const second = register('clinmesh-followup-reply')
  const changeset = await propose([
    { factId: first.reportedFactId, sourceReference: first.sourceReference, sourceVersion: '1' },
    { factId: second.reportedFactId, sourceReference: second.sourceReference, sourceVersion: 'wrong' },
  ])
  const response = await post('adopt', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: changeset.rev, scope: 'entry', draftId: 'hpi' })
  expect(response.status).toBe(409)
  expect((await ledger()).facts.find(row => row.factId === first.reportedFactId)?.clinicianVerification.verified).toBe(false)
  const patientScoped = register('clinmesh-ambient-scribe', { subjectKind: 'patient', subjectId: visit.patient.id })
  const updated = await propose([{ factId: patientScoped.reportedFactId, sourceReference: patientScoped.sourceReference, sourceVersion: '1' }], changeset.rev)
  const mismatch = await post('adopt', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: updated.rev, scope: 'entry', draftId: 'hpi' })
  expect(mismatch.status).toBe(422)
  const other = await createTriagedCase(runtime, 'ClinMesh-823-Synthetic-Password-Aa1!')
  const foreign = register('clinmesh-external-manual-entry', { patientId: other.patient.id, subjectKind: 'outpatient', subjectId: other.caseId })
  const foreignDraft = await propose([{ factId: foreign.reportedFactId, sourceReference: foreign.sourceReference, sourceVersion: '1' }], updated.rev)
  const foreignAdopt = await post('adopt', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: foreignDraft.rev, scope: 'entry', draftId: 'hpi' })
  const foreignEdit = await post('edit', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: foreignDraft.rev,
    edits: [{ groupKind: 'clinical-note', operations: [{ kind: 'set', fieldPath: 'clinicalNote.presentIllness',
      value: '医生复核', adoptedFromDraftId: 'hpi', confirmStale: true }] }] })
  expect(foreignEdit.status).toBe(422)
  expect(foreignAdopt.status).toBe(422)
  const unconfirmedForeignEdit = await post('edit', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: foreignDraft.rev,
    edits: [{ groupKind: 'clinical-note', operations: [{ kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '合成病史', adoptedFromDraftId: 'hpi' }] }] })
  expect(unconfirmedForeignEdit.status).toBe(422)
  expect((await ledger()).facts.some(row => row.factId === foreign.reportedFactId)).toBe(false)
})

it('仅临床证据装配无需门诊住院宿主，患者可读不等于主体可写', async () => {
  const password = 'ClinMesh-823-Synthetic-Password-Aa1!'
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost', authSecret: 'reported-facts-test-secret-at-least-32-chars',
    cursorSecret: 'reported-facts-cursor-secret-at-least-32-chars', trustedOrigins: ['http://localhost'],
    databasePath: ':memory:', migrationMode: 'apply', demoPassword: password,
    enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence'],
  })
  runtimes.push(runtime)
  const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
  const session = sessionContextSchema.parse(await (await runtime.app.request('/api/auth/context', { headers: { cookie } })).json())
  const headers = new Headers(commandHeaders(cookie))
  headers.set('x-clinmesh-practitioner-role', session.actor.practitionerRoleId!)
  const path = '/api/his/v1/patients/reported-synthetic/clinical-fact-verifications'
  const context = await runtime.identity.resolveRequestActor(headers, 'POST', path)
  runtime.fhir.create(context, { resourceType: 'Patient', id: 'reported-synthetic', active: true })
  const team = runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  const publisher = runtime.moduleHost.ports.resolve(CLINICAL_REPORTED_FACTS_PORT)
  const registered = runtime.commands.execute({ context, operation: 'test.slice-publish', input: {},
    expectedVersions: {}, idempotencyKey: randomUUID(), dataSchema: z.object({ reportedFactId: z.string() }).loose() }, () => {
    team.recordLongitudinalUnitPool(context, { subjectKind: 'patient', subjectId: 'reported-synthetic', patientId: 'reported-synthetic', organizationId: context.organizationId!, sourceKind: 'escalation-pool' })
    return { effects: [], data: publisher.registerInCurrentTransaction(context, {
      patientId: 'reported-synthetic', subjectKind: 'patient', subjectId: 'reported-synthetic',
      sourceSystemId: 'clinmesh-followup-reply', category: 'bedside-questionnaire', itemCode: { code: 'smoking-status', display: '吸烟状态', system: 'urn:synthetic' },
      presence: 'absent', value: { rawText: '从不吸烟', normalizedValue: 'never' }, institutionScope: 'local', sourceReference: 'Followup/1', sourceItemKey: 'smoking', sourceVersion: '1', effectiveAt: '2026-08-24T00:00:00.000Z',
    }) }
  }).data
  const read = await runtime.app.request('/api/his/v1/patients/reported-synthetic/clinical-fact-ledger', { headers })
  expect(read.status).toBe(200)
  const verify = () => runtime.app.request(path, { method: 'POST', headers: { ...Object.fromEntries(headers), 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { subjectKind: 'patient', subjectId: 'reported-synthetic', factId: registered.reportedFactId, expectedSourceVersion: '1' } }) })
  expect((await verify()).status).toBe(403)
  runtime.commands.execute({ context, operation: 'test.slice-takeover', input: {}, expectedVersions: {},
    idempotencyKey: randomUUID(), dataSchema: z.object({}) }, () => {
    team.recordBackupDoctorTakeover(context, { subjectKind: 'patient', subjectId: 'reported-synthetic', patientId: 'reported-synthetic', organizationId: context.organizationId!, practitionerRoleId: context.practitionerRoleId! })
    return { effects: [], data: {} }
  })
  expect((await verify()).status).toBe(200)
})
