import { z } from 'zod'
import { selectAdditionalDoctorRole } from './fixtures/outpatient-workflow-http-helpers.ts'
import { HOSPITAL_CATALOG_PORT } from '../src/modules/hospital-catalog/index.ts'
import { CLINICAL_REPORTED_FACTS_PORT, DISEASE_PACK_DECLARATION_READ_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { clinicalReportedFactSchema } from '@clinmesh/contracts/clinical-reported-fact'
import { clinicalFactVerificationResponseSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { confirmPatientPackBindingResponseSchema, readPatientPackBindingsResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations'
import { runCli } from '../../cli/src/cli.ts'
import { createRuntimeDependencies } from '../../cli/src/runtime.ts'
import { AuditQuery } from '../src/kernel/index.ts'
import { CARE_TEAM_WRITE_PORT } from '../src/modules/identity/ports.ts'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createPatientResponseSchema, doctorQueueSchema, registrationCatalogSchema, registrationResponseSchema, triageResponseSchema, startVisitResponseSchema } from '@clinmesh/contracts/his'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const roots: string[] = []
const runtimes: Awaited<ReturnType<typeof createClinMeshRuntime>>[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
async function open(existingRoot?: string) {
  const root = existingRoot ?? mkdtempSync(join(tmpdir(), 'clinmesh-866-'))
  if (!roots.includes(root)) roots.push(root)
  const runtime = await createClinMeshRuntime({
    databasePath: join(root, 'main.sqlite'), authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-secret-866-at-least-32',
    cursorSecret: 'synthetic-cursor-secret-866-at-least-32', demoPassword: 'Synthetic-Password-Aa1!', migrationMode: 'apply',
    trustedOrigins: ['http://localhost'], skipStartupExamVerification: true, passwordHasher: FAST_TEST_PASSWORD_HASHER,
    chatCompletionsProvider: { completeJson: async () => { throw new Error('禁止模型调用') } },
  })
  runtimes.push(runtime)
  const login = async (email = 'doctor@demo.clinmesh.local') => {
    const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ email, password: 'Synthetic-Password-Aa1!' }) })
    expect(response.status).toBe(200)
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!
    return { cookie, actor: (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor }
  }
  const post = async (email: string, path: string, input: unknown, expectedVersions: Record<string, string> = {}) => {
    const session = await login(email)
    const response = await runtime.app.request(path, { method: 'POST', headers: { cookie: session.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! }, body: JSON.stringify({ input, expectedVersions }) })
    expect(response.status, await response.clone().text()).toBe(200)
    return response.json() as Promise<unknown>
  }
  const doctor = await login()
  const read = (patientId: string, session = doctor) => runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings`, { headers: { cookie: session.cookie, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! } })
  const confirm = (patientId: string, body: unknown, key: string = randomUUID(), session = doctor, origin = 'http://localhost') => runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings/confirm`, {
    method: 'POST', headers: { cookie: session.cookie, origin, 'content-type': 'application/json', 'idempotency-key': key, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! }, body: JSON.stringify({ input: body }),
  })
  return { root, runtime, login, post, doctor, read, confirm }
}
async function startCase(w: Awaited<ReturnType<typeof open>>) {
  const registrar = 'registrar@demo.clinmesh.local'
  const patient = createPatientResponseSchema.parse(await w.post(registrar, '/api/his/v1/patients', { birthDate: '1964-06-15', gender: 'male', identifier: `SYN-866-${randomUUID()}`, name: '合成入组患者' })).data.patient
  const session = await w.login(registrar)
  const catalog = registrationCatalogSchema.parse(await (await w.runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: session.cookie } })).json())
  const registered = registrationResponseSchema.parse(await w.post(registrar, '/api/his/v1/registrations/actions/register', {
    departmentId: catalog.departments[0]!.id, locationId: catalog.locations[0]!.id, patientId: patient.id,
    visitDate: catalog.virtualDate, visitTypeId: catalog.visitTypes[0]!.id,
  }, { [`Patient/${patient.id}`]: patient.versionId })).data
  const triaged = triageResponseSchema.parse(await w.post('triage@demo.clinmesh.local', `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`, {
    acuityCode: 'level-2', chiefComplaint: '胸痛', pulseBpm: 72, temperatureC: 36.5, respirationBpm: 18,
    bloodPressure: { systolicMmHg: 120, diastolicMmHg: 80 }, oxygenSaturationPct: 98,
  }, { [`Encounter/${registered.encounterId}`]: '1', [`Task/${registered.queueTaskId}`]: '1' })).data
  startVisitResponseSchema.parse(await w.post('doctor@demo.clinmesh.local', `/api/his/v1/encounters/${registered.encounterId}/actions/start-first-visit`, {}, { [`Encounter/${registered.encounterId}`]: triaged.encounterVersion, [`Task/${triaged.doctorTaskId}`]: '1' }))
  const queue = doctorQueueSchema.parse(await (await w.runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: w.doctor.cookie } })).json())
  return { patientId: patient.id, caseId: queue.items.find(item => item.encounterId === registered.encounterId)!.caseId }
}
function confirmation(caseId: string, expectedRevision = 0) {
  return { packId: 'coronary-cad', responsibility: { kind: 'outpatient', id: caseId }, expectedRevision, reason: '医生评估需长期冠心病管理', evidence: [{ kind: 'clinician-assessment', note: '已核对病史及本次诊疗资料' }] }
}

it('责任医生经 HTTP 确认长期入组并在重启后读取来源、依据、署名和修订，不含主体选择或包版本', async () => {
  const w = await open()
  const subject = await startCase(w)
  const response = await w.confirm(subject.patientId, confirmation(subject.caseId))
  expect(response.status, await response.clone().text()).toBe(200)
  const receipt = confirmPatientPackBindingResponseSchema.parse(await response.json())
  expect(receipt).toMatchObject({ data: { binding: { patientId: subject.patientId, packId: 'coronary-cad', status: 'active', sourceKind: 'clinician-confirm', revision: 1, packVersion: null, subjectKind: null, subjectId: null, decisionChoices: {}, activatedByActorId: w.doctor.actor.actorId } } })
  const before = readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json())
  expect(before).toMatchObject({ patientId: subject.patientId, items: [expect.objectContaining({ revision: 1, evidence: [expect.objectContaining({ reason: '医生评估需长期冠心病管理' })] })] })
  await w.runtime.close()
  runtimes.splice(runtimes.indexOf(w.runtime), 1)
  const restarted = await open(w.root)
  expect(await (await restarted.read(subject.patientId)).json()).toEqual(before)
}, 60_000)

it('CLI 按已读修订确认；同期望并发仅一方成功，条件改变及 Epoch 关闭后仍先恢复原回执', async () => {
  const w = await open()
  const subject = await startCase(w)
  const body = confirmation(subject.caseId)
  const key = 'enroll-cli-866'
  const dependencies = createRuntimeDependencies({ env: { CLINMESH_PROFILE: 'doctor' },
    fetch: async (input, init) => w.runtime.app.fetch(input instanceof Request && init === undefined ? input : new Request(input, init)),
    profiles: { load: async () => ({ cookie: w.doctor.cookie, serverUrl: 'http://localhost', practitionerRoleId: w.doctor.actor.practitionerRoleId }), save: async () => undefined, remove: async () => undefined },
  })
  let output = ''
  let error = ''
  const exit = await runCli(['doctor', 'patient', 'disease-pack-binding', 'confirm', '--input', '-', '--idempotency-key', key, '--yes'], { stdout: { write: text => { output += text } }, stderr: { write: text => { error += text } } }, { ...dependencies, readStdin: async () => JSON.stringify({ patientId: subject.patientId, ...body }) })
  expect(exit, error).toBe(0)
  const receipt = z.object({ data: confirmPatientPackBindingResponseSchema }).parse(JSON.parse(output)).data
  const raced = await Promise.all([w.confirm(subject.patientId, confirmation(subject.caseId, 1)), w.confirm(subject.patientId, confirmation(subject.caseId, 1))])
  expect(raced.map(response => response.status).sort()).toEqual([200, 409])
  expect(await raced.find(response => response.status === 409)!.json()).toMatchObject({ error: { code: 'PACK_BINDING_REV_CONFLICT' } })
  expect(confirmPatientPackBindingResponseSchema.parse(await raced.find(response => response.status === 200)!.json()).data.binding.revision).toBe(2)
  const admin = await w.login('admin@demo.clinmesh.local')
  const disabled = await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', {
    method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: JSON.stringify({ scope: { kind: 'hospital' }, expectedRevision: 1 }),
  })
  expect(disabled.status).toBe(200)
  expect(await (await w.confirm(subject.patientId, body, key)).json()).toEqual(receipt)
  const audits = new AuditQuery(w.runtime.database).list(w.doctor.actor).filter(event => event.operation === 'doctor.patient.disease-pack-binding.confirm' && event.outcome === 'success')
  expect(audits).toHaveLength(2)
  const reset = await w.runtime.app.request(`/api/sim/v1/scenario-runs/${admin.actor.scenarioRunId}/actions/reset`, {
    method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: '{}',
  })
  expect(reset.status, await reset.clone().text()).toBe(200)
  const lookup = await w.runtime.app.request(`/api/his/v1/command-receipts?operationId=doctor.patient.disease-pack-binding.confirm&idempotencyKey=${key}`, { headers: { cookie: w.doctor.cookie, 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! } })
  expect(lookup.status, await lookup.clone().text()).toBe(200)
  expect(commandReceiptLookupSchema.parse(await lookup.json()).response).toEqual(receipt)
  expect(await (await w.confirm(subject.patientId, body, key)).json()).toEqual(receipt)
  const current = (await w.runtime.identity.resolveSessionContext(new Headers({ cookie: w.doctor.cookie }))).actor
  expect(current.epoch).not.toBe(w.doctor.actor.epoch)
  expect((await w.confirm(subject.patientId, body)).status).not.toBe(200)
}, 60_000)

it('封闭输入拒绝自报状态、科室、信任、确诊及无依据；护士、管理员、不可信来源与跨患者主体被拒绝', async () => {
  const w = await open()
  const a = await startCase(w)
  const b = await startCase(w)
  const body = confirmation(a.caseId)
  for (const extra of [{ status: 'active' }, { departmentCode: 'cardiology' }, { trustLevel: 'builtin' }, { sourceKind: 'confirmed-diagnosis' }, { evidence: [] }, { evidence: [{ kind: 'model-diagnosis', diagnosis: '冠心病' }] }, { evidence: [{ kind: 'clinician-assessment', note: '已核验', confirmed: true }] }]) {
    expect((await w.confirm(a.patientId, { ...body, ...extra })).status).toBe(400)
  }
  for (const email of ['triage@demo.clinmesh.local', 'admin@demo.clinmesh.local']) {
    expect((await w.confirm(a.patientId, body, randomUUID(), await w.login(email))).status).toBe(403)
    expect((await w.read(a.patientId, await w.login(email))).status).toBe(403)
  }
  expect((await w.confirm(a.patientId, body, randomUUID(), w.doctor, 'https://untrusted.example')).status).toBe(403)
  const crossPatient = await w.confirm(b.patientId, body)
  expect(crossPatient.status).toBe(422)
  expect(await crossPatient.json()).toMatchObject({ error: { code: 'PACK_BINDING_SUBJECT_MISMATCH' } })
  expect((await w.confirm(a.patientId, { ...body, evidence: [{ kind: 'clinical-fact', factId: 'missing', sourceReference: 'Condition/missing', sourceVersion: '1' }] })).status).toBe(422)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(a.patientId)).json()).items).toEqual([])
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(b.patientId)).json()).items).toEqual([])
}, 60_000)

it('交班只读及已完成责任不能确认入组；另一当前主体写权也不能使旧责任恢复写入', async () => {
  const w = await open()
  const subject = await startCase(w)
  await startCase(w)
  const cookie = await selectAdditionalDoctorRole(w.runtime, 'Synthetic-Password-Aa1!')
  const other = { cookie, actor: (await w.runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor }
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId), randomUUID(), other)).status).toBe(403)
  const careTeam = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  const list = await w.runtime.app.request(`/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${subject.caseId}`, { headers: { cookie: w.doctor.cookie } })
  const assignments = z.object({ assignments: z.array(z.object({ assignmentId: z.string(), status: z.string(), practitionerRoleId: z.string().nullable() })) }).parse(await list.json()).assignments
  const active = assignments.find(row => row.status === 'active' && row.practitionerRoleId === w.doctor.actor.practitionerRoleId)!
  const transferred = await w.runtime.app.request('/api/his/v1/care-team/actions/transfer', {
    method: 'POST', headers: { cookie: w.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! }, body: JSON.stringify({ input: { subjectKind: 'outpatient', subjectId: subject.caseId, expectedAssignmentId: active.assignmentId, targetPractitionerRoleId: other.actor.practitionerRoleId!, reason: '合成交班' } }),
  })
  expect(transferred.status, await transferred.clone().text()).toBe(200)
  expect((await w.read(subject.patientId)).status).toBe(200)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId))).status).toBe(403)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId), randomUUID(), other)).status).toBe(200)
  w.runtime.commands.runInTransaction(() => careTeam.completeOutpatientAttending(other.actor, { caseId: subject.caseId, endedAt: '2026-12-11T00:00:00.000Z' }))
  expect((await w.read(subject.patientId, other)).status).toBe(200)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId, 1), randomUUID(), other)).status).toBe(403)
}, 60_000)

it('真实主体科室停用阻止新确认而保留入组；模型提案／未采信事实或过期版本不能充当依据', async () => {
  const w = await open()
  const subject = await startCase(w)
  const publisher = w.runtime.moduleHost.ports.resolve(CLINICAL_REPORTED_FACTS_PORT)
  const fact = w.runtime.commands.execute({ context: w.doctor.actor, operation: 'test.synthetic-fact', input: {}, idempotencyKey: randomUUID(), expectedVersions: {}, dataSchema: clinicalReportedFactSchema }, () => ({ effects: [], data: publisher.registerInCurrentTransaction(w.doctor.actor, {
    patientId: subject.patientId, subjectKind: 'outpatient', subjectId: subject.caseId, sourceSystemId: 'clinmesh-ambient-scribe',
    category: 'laboratory', itemCode: { code: '2160-0', system: 'http://loinc.org', display: '血清肌酐' }, presence: 'present',
    value: { rawText: '100 umol/L', normalizedValue: { value: 100, unit: 'umol/L' } }, institutionScope: 'local',
    sourceReference: 'SyntheticScribe/866', sourceVersion: '1', sourceItemKey: 'creatinine', effectiveAt: '2026-08-24T00:00:00.000Z',
  }) })).data
  const body = { ...confirmation(subject.caseId), evidence: [{ kind: 'clinical-fact', factId: fact.reportedFactId, sourceReference: `ClinicalReportedFact/${fact.sourceReference}`, sourceVersion: '1' }] }
  expect((await w.confirm(subject.patientId, body)).status).toBe(422)
  const verified = await w.runtime.app.request(`/api/his/v1/outpatient/cases/${subject.caseId}/clinical-fact-verifications`, {
    method: 'POST', headers: { cookie: w.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! }, body: JSON.stringify({ input: { factId: fact.reportedFactId, expectedSourceVersion: '1' } }),
  })
  expect(verified.status, await verified.clone().text()).toBe(200)
  clinicalFactVerificationResponseSchema.parse(await verified.json())
  expect((await w.confirm(subject.patientId, { ...body, evidence: [{ ...body.evidence[0], sourceVersion: '2' }] })).status).toBe(422)
  const accepted = await w.confirm(subject.patientId, body)
  expect(accepted.status, await accepted.clone().text()).toBe(200)
  const admin = await w.login('admin@demo.clinmesh.local')
  const catalog = w.runtime.moduleHost.ports.resolve(HOSPITAL_CATALOG_PORT)
  const departmentCode = catalog.getEpochBoundPack(admin.actor.workspaceId, admin.actor.epoch)!.organization.departments[0]!.code
  const response = await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', { method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: JSON.stringify({ scope: { kind: 'department', departmentCode }, expectedRevision: 0 }) })
  expect(response.status).toBe(200)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId, 1))).status).toBe(404)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items[0]?.revision).toBe(1)
}, 60_000)

it('获授权智能体可查询入组但不能确认，跨工作区患者输入不返回其他工作区状态', async () => {
  const w = await open()
  const subject = await startCase(w)
  expect((await w.confirm(subject.patientId, confirmation(subject.caseId))).status).toBe(200)
  const admin = await w.login('admin@demo.clinmesh.local')
  const headers = new Headers({ cookie: admin.cookie, origin: 'http://localhost', 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! })
  const client = await w.runtime.identity.createAgentClient(headers, { name: '合成入组只读代理' }, randomUUID())
  for (const purpose of ['assist', 'evaluation'] as const) {
    await expect(w.runtime.identity.createAgentGrant(headers, { agentClientId: client.agentClientId, operationIds: ['doctor.patient.disease-pack-binding.confirm'], practitionerRoleId: w.doctor.actor.practitionerRoleId!, purpose, ttlSeconds: 3600 }, randomUUID())).rejects.toMatchObject({ code: 'OPERATION_IDENTITY_NOT_ALLOWED' })
  }
  const grant = await w.runtime.identity.createAgentGrant(headers, { agentClientId: client.agentClientId, operationIds: ['doctor.patient.disease-pack-binding.read'], practitionerRoleId: w.doctor.actor.practitionerRoleId!, purpose: 'assist', ttlSeconds: 3600 }, randomUUID())
  const read = await w.runtime.app.request(`/api/his/v1/patients/${subject.patientId}/disease-pack-bindings`, { headers: { authorization: `Bearer ${grant.token}` } })
  expect(read.status, await read.clone().text()).toBe(200)
  expect(readPatientPackBindingsResponseSchema.parse(await read.json()).items).toHaveLength(1)
  const write = await w.runtime.app.request(`/api/his/v1/patients/${subject.patientId}/disease-pack-bindings/confirm`, { method: 'POST', headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ input: confirmation(subject.caseId, 1) }) })
  expect(write.status).toBe(403)
  const other = await open()
  expect((await other.read(subject.patientId)).status).not.toBe(200)
  expect((await other.confirm(subject.patientId, confirmation(subject.caseId))).status).toBe(422)
}, 60_000)

it('不同主体病例开关不覆盖入组；建议可确认，退出记录不能由本入口复活，非法持久 JSON 拒绝读取', async () => {
  const w = await open()
  const subject = await startCase(w)
  const confirmed = await w.confirm(subject.patientId, confirmation(subject.caseId))
  expect(confirmed.status).toBe(200)
  const original = readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json())
  const toggle = await w.runtime.app.request(`/api/his/v1/outpatient/cases/${subject.caseId}/disease-packs/coronary-cad/toggle`, {
    method: 'POST', headers: { cookie: w.doctor.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': w.doctor.actor.practitionerRoleId! }, body: JSON.stringify({ input: { overrideMode: 'disabled', note: '仅停用本次就诊' } }),
  })
  expect(toggle.status, await toggle.clone().text()).toBe(200)
  expect(await (await w.read(subject.patientId)).json()).toEqual(original)
  const candidate = w.runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).findTriggerCandidates({ context: w.doctor.actor, scope: { kind: 'hospital' }, chiefComplaintText: '胸痛' }).find(row => row.packId === 'coronary-cad')!
  expect(candidate).toBeDefined()
  const sourceEvidence = { kind: 'trigger-suggestion', candidate }
  w.runtime.database.driver.prepare("UPDATE patient_pack_binding SET status='suggested',source_kind='trigger-suggestion',evidence_json=?,activated_at=NULL,activated_by_actor_id=NULL,revision=revision+1 WHERE workspace_id=? AND epoch=? AND patient_id=?").run(JSON.stringify([sourceEvidence]), w.doctor.actor.workspaceId, w.doctor.actor.epoch, subject.patientId)
  const suggestion = readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items[0]!
  expect(suggestion).toMatchObject({ status: 'suggested', revision: 2 })
  const accepted = await w.confirm(subject.patientId, confirmation(subject.caseId, 2))
  expect(accepted.status).toBe(200)
  const active = confirmPatientPackBindingResponseSchema.parse(await accepted.json()).data.binding
  expect(active).toMatchObject({ bindingId: suggestion.bindingId, status: 'active', revision: 3 })
  expect(active.evidence).toContainEqual(sourceEvidence)
  w.runtime.database.driver.prepare("UPDATE patient_pack_binding SET status='exited',exited_at=?,exited_by_actor_id=?,exit_reason='合成已退出记录',affected_plans_json='[]',revision=revision+1 WHERE binding_id=?").run(active.updatedAt, w.doctor.actor.actorId, active.bindingId)
  const exited = await w.confirm(subject.patientId, confirmation(subject.caseId, 4))
  expect(exited.status).toBe(409)
  expect(await exited.json()).toMatchObject({ error: { code: 'PACK_BINDING_REENROLLMENT_NOT_ALLOWED' } })
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items[0]).toMatchObject({ status: 'exited', revision: 4 })
  w.runtime.database.driver.prepare("UPDATE patient_pack_binding SET evidence_json='[{\"kind\":\"model-diagnosis\",\"arbitrary\":true}]',revision=revision+1 WHERE binding_id=?").run(active.bindingId)
  expect((await w.read(subject.patientId)).status).toBe(400)
}, 60_000)

it('患者责任所属科室的明确停用不能被全院启用绕过，科室来自责任记录', async () => {
  const w = await open()
  const subject = await startCase(w)
  const department = w.runtime.moduleHost.ports.resolve(HOSPITAL_CATALOG_PORT).getEpochBoundPack(w.doctor.actor.workspaceId, w.doctor.actor.epoch)!.organization.departments[0]!
  const careTeam = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  w.runtime.commands.runInTransaction(() => careTeam.recordBackupDoctorTakeover(w.doctor.actor, { subjectKind: 'patient', subjectId: subject.patientId, patientId: subject.patientId, organizationId: department.id, practitionerRoleId: w.doctor.actor.practitionerRoleId! }))
  const admin = await w.login('admin@demo.clinmesh.local')
  const disabled = await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/disable', { method: 'POST', headers: { cookie: admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': admin.actor.practitionerRoleId! }, body: JSON.stringify({ scope: { kind: 'department', departmentCode: department.code }, expectedRevision: 0 }) })
  expect(disabled.status).toBe(200)
  expect((await w.confirm(subject.patientId, { ...confirmation(subject.caseId), responsibility: { kind: 'patient', id: subject.patientId } })).status).toBe(404)
  expect(readPatientPackBindingsResponseSchema.parse(await (await w.read(subject.patientId)).json()).items).toEqual([])
}, 60_000)

it('患者可读和其他就诊写权不能替代患者责任；既有患者接管责任可在无当前就诊时确认', async () => {
  const w = await open()
  const subject = await startCase(w)
  const body = { ...confirmation(subject.caseId), responsibility: { kind: 'patient', id: subject.patientId } }
  expect((await w.read(subject.patientId)).status).toBe(200)
  expect((await w.confirm(subject.patientId, body)).status).toBe(403)
  const careTeam = w.runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  w.runtime.commands.runInTransaction(() => careTeam.recordBackupDoctorTakeover(w.doctor.actor, {
    subjectKind: 'patient', subjectId: subject.patientId, patientId: subject.patientId,
    organizationId: w.doctor.actor.organizationId!, practitionerRoleId: w.doctor.actor.practitionerRoleId!, sourceReference: 'SyntheticEscalation/866',
  }))
  const response = await w.confirm(subject.patientId, body)
  expect(response.status, await response.clone().text()).toBe(200)
  expect(confirmPatientPackBindingResponseSchema.parse(await response.json()).data.binding.evidence.find(entry => entry.kind === 'clinician-confirm')?.responsibility).toEqual(body.responsibility)
}, 60_000)
