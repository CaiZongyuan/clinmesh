import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { clinicalFactLedgerSchema, clinicalFactVerificationResponseSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { adoptClinicalChangesetResponseSchema, editClinicalChangesetResponseSchema, readClinicalChangesetResponseSchema, proposeClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { clinicalScoreBundleSchema } from '@clinmesh/contracts/clinical-scores'
import { sessionContextSchema, scenarioStateSchema, startVisitResponseSchema } from '@clinmesh/contracts/his'
import { DEFAULT_ENABLED_MODULE_IDS } from '../src/kernel/index.ts'
import { CARE_TEAM_WRITE_PORT } from '../src/modules/identity/ports.ts'
import { CLINICAL_REPORTED_FACTS_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { QueuePersonaProvider, StubSyntheaProvider, commandHeaders, createTriagedCase, signIn, type TestRuntime } from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const runtimes: TestRuntime[] = []
afterEach(async () => { for (const runtime of runtimes.splice(0)) await runtime.close() })

async function setup() {
  const password = 'ClinMesh-823-Synthetic-Password-Aa1!'
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost', authSecret: 'reported-facts-test-secret-at-least-32-chars',
    cursorSecret: 'reported-facts-cursor-secret-at-least-32-chars',
    trustedOrigins: ['http://localhost'], chatCompletionsProvider: new QueuePersonaProvider(),
    syntheaProvider: new StubSyntheaProvider(), consultationModel: 'fake-consultation-model',
    investigationModel: 'fake-investigation-model', patientPersonaModel: 'fake-persona-model',
    databasePath: ':memory:', migrationMode: 'apply', demoPassword: password,
    enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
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
    idempotencyKey: randomUUID(), expectedVersions: {}, dataSchema: z.object({ reportedFactId: z.string() }).loose(),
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
  const propose = async (references: unknown[], expectedRev = 0) => {
    if (proposalToken === undefined) {
      const admin = await signIn(runtime, 'admin@demo.clinmesh.local', password)
      const adminHeaders = new Headers(commandHeaders(admin))
      const client = await runtime.identity.createAgentClient(adminHeaders, { name: '合成事实提案测试' }, randomUUID())
      const grant = await runtime.identity.createAgentGrant(adminHeaders, { agentClientId: client.agentClientId,
        operationIds: ['clinical-changeset.propose'], practitionerRoleId: context.practitionerRoleId!, purpose: 'assist', ttlSeconds: 3600 }, randomUUID())
      proposalToken = grant.token
    }
    const response = await post('propose', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev,
      turnId: randomUUID(), proposals: [{ groupKind: 'clinical-note', entries: [{ draftId: 'hpi',
        fieldPath: 'clinicalNote.presentIllness', operation: 'set', value: '患者自述近期肌酐升高', reportedFactReferences: references }] }] },
    { authorization: `Bearer ${proposalToken}`, 'content-type': 'application/json' })
    expect(response.status).toBe(200)
    return proposeClinicalChangesetResponseSchema.parse(await response.json()).data.changeset
  }
  return { runtime, visit, context, publisher, register, ledger, headers, post, propose, agentToken: () => proposalToken }
}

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
  const edited = await post('edit', { subjectKind: 'outpatient', subjectId: visit.caseId, expectedRev: latest.rev,
    edits: [{ groupKind: 'clinical-note', operations: [{ kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '医生核对后的病史' }] }] })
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
  expect(foreignAdopt.status).toBe(422)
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
