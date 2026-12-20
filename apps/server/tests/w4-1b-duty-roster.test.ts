import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import {
  dutyRosterCommandResponseSchema as responseSchema,
  listDutyRosterResponseSchema as listSchema,
} from '@clinmesh/contracts/duty-roster'
import {
  createStaffAccountResponseSchema, staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_WRITE_PORT, DUTY_ROSTER_PORT } from '../src/modules/identity/index.ts'
import { AuditQuery } from '../src/kernel/index.ts'
import { signIn } from './fixtures/consultation.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const origin = 'http://localhost'
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'cm-duty-http-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const password = 'Duty-Roster-Synthetic-Password-2026!'
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: origin, authSecret: 'duty-auth-secret-with-at-least-32-characters',
    cursorSecret: 'duty-cursor-secret-with-at-least-32-characters',
    databasePath: join(dir, 'hospital.sqlite'), demoPassword: password,
    dataGovernance: { catalogDatabasePath: join(dir, 'catalog.sqlite'), runtimeDataDir: dir, syncOnBoot: false },
    imagingAssetDirectory: join(dir, 'imaging-assets'), imagingCatalogDirectory: join(dir, 'imaging-catalog'),
    pathologyAssetDirectory: join(dir, 'pathology-assets'), pathologyCatalogDirectory: join(dir, 'pathology-catalog'),
    migrationMode: 'apply', skipStartupExamVerification: true, trustedOrigins: [origin],
  })
  cleanups.push(() => runtime.close())
  const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
  const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
  const doctor = (await runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor
  const admin = (await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))).actor
  runtime.fhir.create(admin, {
    resourceType: 'Organization', id: 'duty-department', active: true, name: '合成跨科值班科室',
    partOf: { reference: 'Organization/organization-clinmesh' },
  })
  const request = (method: string, path: string, input?: unknown, key = randomUUID(), cookie = adminCookie) =>
    runtime.app.request(`/api/his/v1/admin/duty-roster${path}`, {
      method, headers: { cookie, origin, 'content-type': 'application/json', 'idempotency-key': key },
      ...(input === undefined ? {} : { body: JSON.stringify({ input }) }),
    })
  return { runtime, admin, adminCookie, doctor, doctorCookie, request, password }
}

it('人类管理员经 HTTP 设置、分页查询、幂等重放与重复撤销排班，并留存同事务审计', async () => {
  const { runtime, admin, adminCookie, doctor, request } = await setup()
  const input = {
    practitionerRoleId: doctor.practitionerRoleId, organizationId: 'duty-department', dutyKind: 'on-duty',
    startsAt: '2026-08-24T00:00:00.000Z', endsAt: '2026-08-25T00:00:00.000Z', note: '跨科值班',
  }
  const key = randomUUID()
  const createdRes = await request('POST', '', input, key)
  expect(createdRes.status, await createdRes.clone().text()).toBe(200)
  const created = responseSchema.parse(await createdRes.json())
  expect(created.data.entry).toMatchObject({ ...input, status: 'active', revokedAt: null })
  expect(await (await request('POST', '', input, key)).json()).toEqual(created)
  const listed = await request('GET', '?organizationId=duty-department&dutyKind=on-duty&limit=1&offset=0')
  expect(listed.status).toBe(200)
  expect(listSchema.parse(await listed.json())).toMatchObject({ items: [created.data.entry], total: 1, limit: 1, offset: 0 })
  expect(listSchema.parse(await (await request('GET', '?organizationId=other-department')).json()).total).toBe(0)
  for (const [query, total] of [
    [`?practitionerRoleId=${doctor.practitionerRoleId}&from=2026-08-24T12%3A00%3A00.000Z&to=2026-08-25T12%3A00%3A00.000Z`, 1],
    ['?from=2026-08-25T00%3A00%3A00.000Z', 0],
    ['?to=2026-08-24T00%3A00%3A00.000Z', 0],
    ['?offset=1&limit=1', 1],
  ] as const) {
    const result = listSchema.parse(await (await request('GET', query)).json())
    expect(result.total).toBe(total)
    if (query.includes('offset=1')) expect(result.items).toEqual([])
  }
  const id = created.data.entry.rosterEntryId
  const revokedRes = await request('POST', `/${id}/actions/revoke`, { reason: '交班' })
  expect(revokedRes.status, await revokedRes.clone().text()).toBe(200)
  const revoked = responseSchema.parse(await revokedRes.json())
  expect(revoked.data.entry).toMatchObject({ status: 'revoked', revokeReason: '交班', revokedByActorId: admin.actorId })
  expect(responseSchema.parse(await (await request('POST', `/${id}/actions/revoke`, { reason: '重复交班' })).json()).data)
    .toEqual(revoked.data)
  expect(await (await request('POST', '', input, key)).json()).toEqual(created)
  const revokeKey = randomUUID()
  const repeat = await request('POST', `/${id}/actions/revoke`, { reason: '重复交班' }, revokeKey)
  const repeatBody: unknown = await repeat.json()
  await advance(runtime, adminCookie, '2026-08-26T00:00:00.000Z')
  expect(await (await request('POST', '', input, key)).json()).toEqual(created)
  expect(await (await request('POST', `/${id}/actions/revoke`, { reason: '重复交班' }, revokeKey)).json()).toEqual(repeatBody)
  const audit = new AuditQuery(runtime.database).list({ workspaceId: admin.workspaceId, epoch: admin.epoch })
    .filter(event => event.operation === 'admin.duty-roster.set')
  expect(audit).toHaveLength(1)
  expect(audit[0]).toMatchObject({ actorId: admin.actorId, outcome: 'success' })
  const badWindow = await request('POST', '', { ...input, endsAt: input.startsAt })
  expect(badWindow.status).toBe(422)
  expect(apiErrorSchema.parse(await badWindow.json()).error.code).toBe('DUTY_ROSTER_WINDOW_INVALID')
})

async function advance(runtime: Awaited<ReturnType<typeof setup>>['runtime'], adminCookie: string, at: string) {
  const current = z.object({ scenarioRunId: z.string(), virtualTime: z.string() }).parse(
    await (await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: adminCookie } })).json(),
  )
  const res = await runtime.app.request(`/api/sim/v1/scenario-runs/${current.scenarioRunId}/actions/advance-time`, {
    method: 'POST', headers: { cookie: adminCookie, origin, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { expectedVirtualTime: current.virtualTime, targetVirtualTime: at } }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
}

it('跨科值班只在左闭右开窗口内放行纵向单元池；直接裁决、SQL 总数与患者查询一致，撤销立即失效', async () => {
  const { runtime, admin, adminCookie, password, request } = await setup()
  runtime.fhir.create(admin, {
    resourceType: 'Organization', id: 'doctor-department', active: true, name: '合成医生所属科室',
    partOf: { reference: 'Organization/organization-clinmesh' },
  })
  const createdStaffRes = await runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST', headers: { cookie: adminCookie, origin, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { email: 'duty-cross-department@example.test', displayName: '合成跨科医生',
      roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: 'doctor-department' }] } }),
  })
  expect(createdStaffRes.status, await createdStaffRes.clone().text()).toBe(200)
  const staff = createStaffAccountResponseSchema.parse(await createdStaffRes.json()).data
  const activated = await runtime.app.request('/api/auth/staff-activation/complete', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ activationCode: staff.activationCode, password }),
  })
  expect(activated.status).toBe(200)
  staffActivationCompleteResponseSchema.parse(await activated.json())
  const cookie = await signIn(runtime, 'duty-cross-department@example.test', password)
  const doctor = (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
  const write = runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
  const access = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)
  const subjects = [
    { subjectKind: 'diagnostic-closure', subjectId: 'closure-duty', patientId: 'pat-closure-duty', sourceKind: 'diagnostic-closure-open' },
    { subjectKind: 'care-plan', subjectId: 'plan-duty', patientId: 'pat-plan-duty', sourceKind: 'care-plan-activation' },
    { subjectKind: 'patient', subjectId: 'pat-patient-duty', patientId: 'pat-patient-duty', sourceKind: 'escalation-pool' },
  ] as const
  for (const subject of subjects) {
    runtime.fhir.create(admin, { resourceType: 'Patient', id: subject.patientId, name: [{ text: subject.patientId }] })
    write.recordLongitudinalUnitPool(admin, { ...subject, organizationId: 'duty-department' })
  }
  write.recordOutpatientUnitPool(admin, { caseId: 'case-duty', patientId: 'pat-op-duty', departmentId: 'duty-department',
    sourceKind: 'registration', sourceReference: 'Appointment/synthetic-duty', assignedAt: '2026-08-24T00:00:00.000Z' })
  write.recordInpatientAdmissionPool(admin, { admissionId: 'adm-duty', patientId: 'pat-ip-duty', organizationId: 'duty-department',
    wardId: 'ward-duty', sourceReference: 'Encounter/synthetic-duty', assignedAt: '2026-08-24T00:00:00.000Z' })
  const set = async (kind: 'on-duty' | 'backup') => {
    const res = await request('POST', '', { practitionerRoleId: doctor.practitionerRoleId,
      organizationId: 'duty-department', dutyKind: kind, startsAt: '2026-08-25T02:00:00.000Z', endsAt: '2026-08-25T03:00:00.000Z' })
    expect(res.status, await res.clone().text()).toBe(200)
    return responseSchema.parse(await res.json()).data.entry
  }
  const backup = await set('backup')
  const verify = async (allowed: boolean) => {
    for (const subject of subjects) {
      expect(access.evaluateSubjectAccess(doctor, subject)).toMatchObject({ canRead: allowed, canClaim: allowed, canWrite: false })
      expect(access.evaluatePatientAccess(doctor, subject.patientId)).toMatchObject({ canRead: allowed, canWrite: false })
    }
    for (const subject of [
      { subjectKind: 'outpatient', subjectId: 'case-duty' }, { subjectKind: 'inpatient', subjectId: 'adm-duty' },
    ] as const) expect(access.evaluateSubjectAccess(doctor, subject).canRead).toBe(false)
    const predicate = access.buildSubjectAccessPredicate(doctor, {
      workspaceIdExpr: 't.workspace_id', epochExpr: 't.epoch', patientIdExpr: 't.patient_id',
      subjectKindExpr: 't.subject_kind', subjectIdExpr: 't.subject_id',
    })
    const sql = `SELECT subject_id FROM care_team_assignment AS t WHERE t.workspace_id = ? AND t.epoch = ?
      AND t.team_role = 'unit-pool' AND (${predicate.sql}) ORDER BY subject_id`
    const rows = z.array(z.object({ subject_id: z.string() })).parse(runtime.database.driver.prepare(sql)
      .all(admin.workspaceId, admin.epoch, ...predicate.params))
    expect(rows.map(row => row.subject_id)).toEqual(allowed ? ['closure-duty', 'pat-patient-duty', 'plan-duty'] : [])
    const writePredicate = access.buildSubjectAccessPredicate(doctor, {
      workspaceIdExpr: 't.workspace_id', epochExpr: 't.epoch', subjectKindExpr: 't.subject_kind',
      subjectIdExpr: 't.subject_id', patientIdExpr: 't.patient_id',
    }, { mode: 'write' })
    expect(runtime.database.driver.prepare(`SELECT 1 FROM care_team_assignment AS t WHERE ${writePredicate.sql}`)
      .all(...writePredicate.params)).toEqual([])
    const patientPredicate = access.buildPatientAccessPredicate(doctor, {
      workspaceIdExpr: 'p.workspace_id', epochExpr: 'p.epoch', patientIdExpr: 'p.resource_id',
    })
    const patientSql = `SELECT count(*) AS total FROM fhir_resource AS p WHERE p.workspace_id = ? AND p.epoch = ?
      AND p.resource_type = 'Patient' AND (${patientPredicate.sql})`
    expect(z.object({ total: z.number() }).parse(runtime.database.driver.prepare(patientSql)
      .get(admin.workspaceId, admin.epoch, ...patientPredicate.params)).total).toBe(allowed ? 3 : 0)
    for (const [query, params] of [[sql, [admin.workspaceId, admin.epoch, ...predicate.params]],
      [patientSql, [admin.workspaceId, admin.epoch, ...patientPredicate.params]]] as const) {
      const plan = z.array(z.object({ detail: z.string() })).parse(runtime.database.driver.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params))
        .map(row => row.detail)
      expect(plan.some(line => /SCAN (?:cta|duty|duty_roster_entry)\b/i.test(line)), plan.join('\n')).toBe(false)
      expect(plan.some(line => line.includes('duty_roster_member_window_idx')), plan.join('\n')).toBe(true)
    }
    const search = await runtime.app.request('/api/his/v1/patients?_count=10', { headers: { cookie } })
    expect(search.status, await search.clone().text()).toBe(200)
    expect(z.object({ total: z.number() }).parse(await search.json()).total).toBe(allowed ? 3 : 0)
  }
  await advance(runtime, adminCookie, '2026-08-25T02:00:00.000Z')
  await verify(false)
  expect(runtime.moduleHost.ports.resolve(DUTY_ROSTER_PORT).findBackup({ ...admin, organizationId: 'duty-department', at: '2026-08-25T02:00:00.000Z' }))
    .toEqual(backup)
  const duty = await set('on-duty')
  await verify(true)
  await advance(runtime, adminCookie, '2026-08-25T03:00:00.000Z')
  await verify(false)
  const second = await request('POST', '', { practitionerRoleId: doctor.practitionerRoleId,
    organizationId: 'duty-department', dutyKind: 'on-duty', startsAt: '2026-08-25T04:00:00.000Z', endsAt: '2026-08-25T05:00:00.000Z' })
  const entry = responseSchema.parse(await second.json()).data.entry
  await verify(false)
  await advance(runtime, adminCookie, '2026-08-25T04:00:00.000Z')
  await verify(true)
  expect((await request('POST', `/${entry.rosterEntryId}/actions/revoke`, { reason: '提前交班' })).status).toBe(200)
  await verify(false)
  expect(duty.status).toBe('active')
})

it('拒绝非管理员、全部 Agent 授权和不可信来源，校验时间、岗位、科室与幂等冲突', async () => {
  const { runtime, admin, adminCookie, doctor, doctorCookie, request } = await setup()
  const input = { practitionerRoleId: doctor.practitionerRoleId, organizationId: 'duty-department', dutyKind: 'backup',
    startsAt: '2026-08-25T00:00:00.000Z', endsAt: '2026-08-26T00:00:00.000Z' }
  for (const [method, path, body] of [['GET', '', undefined], ['POST', '', input],
    ['POST', '/missing/actions/revoke', { reason: '交班' }]] as const) {
    expect((await request(method, path, body, randomUUID(), '')).status).toBe(401)
    const denied = await request(method, path, body, randomUUID(), doctorCookie)
    expect(denied.status).toBe(403)
    expect(apiErrorSchema.parse(await denied.json()).error.code).toBe('ROLE_NOT_ALLOWED')
  }
  const untrusted = await runtime.app.request('/api/his/v1/admin/duty-roster', {
    method: 'POST', headers: { cookie: adminCookie, origin: 'https://untrusted.example', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input }),
  })
  expect(untrusted.status).toBe(403)
  expect(apiErrorSchema.parse(await untrusted.json()).error.code).toBe('CSRF_REJECTED')
  for (const change of [
    { endsAt: input.startsAt }, { endsAt: '2026-08-24T23:59:59.999Z' },
    { endsAt: '2026-09-02T00:00:00.001Z' },
    { startsAt: '2026-08-25T00:00:00Z' }, { endsAt: '2026-08-26T08:00:00.000+08:00' },
    { startsAt: '2026-02-30T00:00:00.000Z' },
    { startsAt: '2026-08-20T00:00:00.000Z', endsAt: '2026-08-21T00:00:00.000Z' },
  ]) {
    const res = await request('POST', '', { ...input, ...change })
    expect(res.status, JSON.stringify(change)).toBe(422)
    expect(apiErrorSchema.parse(await res.json()).error.code).toBe('DUTY_ROSTER_WINDOW_INVALID')
  }
  for (const practitionerRoleId of ['missing-role', admin.practitionerRoleId]) {
    const res = await request('POST', '', { ...input, practitionerRoleId })
    expect(res.status).toBe(422)
    expect(apiErrorSchema.parse(await res.json()).error.code).toBe('DUTY_ROSTER_TARGET_INVALID')
  }
  runtime.database.driver.prepare('UPDATE practitioner_role_binding SET active = 0 WHERE practitioner_role_id = ?').run(doctor.practitionerRoleId)
  expect((await request('POST', '', input)).status).toBe(422)
  runtime.database.driver.prepare('UPDATE practitioner_role_binding SET active = 1 WHERE practitioner_role_id = ?').run(doctor.practitionerRoleId)
  for (const organizationId of ['missing-department', 'organization-clinmesh']) {
    const res = await request('POST', '', { ...input, organizationId })
    expect(res.status).toBe(404)
    expect(apiErrorSchema.parse(await res.json()).error.code).toBe('STAFF_DEPARTMENT_NOT_FOUND')
  }
  const key = randomUUID()
  expect((await request('POST', '', input, key)).status).toBe(200)
  expect((await request('POST', '', { ...input, dutyKind: 'on-duty' }, key)).status).toBe(409)
  expect((await request('POST', '/missing/actions/revoke', { reason: '交班' })).status).toBe(404)
  const client = z.object({ agentClientId: z.string() }).parse(await (await runtime.app.request('/api/agent/v1/clients', {
    method: 'POST', headers: { cookie: adminCookie, origin, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ name: '合成排班越权验证' }),
  })).json())
  for (const operation of ['admin.duty-roster.list', 'admin.duty-roster.set', 'admin.duty-roster.revoke']) {
    for (const purpose of ['assist', 'evaluation']) {
      const res = await runtime.app.request('/api/agent/v1/grants', {
        method: 'POST', headers: { cookie: adminCookie, origin, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: JSON.stringify({ ...client, practitionerRoleId: admin.practitionerRoleId, purpose, operationIds: [operation], ttlSeconds: 3600 }),
      })
      expect(res.status, `${operation} ${purpose}`).toBe(403)
      expect(apiErrorSchema.parse(await res.json()).error.code).toBe('OPERATION_IDENTITY_NOT_ALLOWED')
    }
  }
  const validGrant = z.object({ token: z.string() }).parse(await (await runtime.app.request('/api/agent/v1/grants', {
    method: 'POST', headers: { cookie: adminCookie, origin, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ ...client, practitionerRoleId: admin.practitionerRoleId, purpose: 'assist', operationIds: ['workspace.clock.read'], ttlSeconds: 3600 }),
  })).json())
  for (const [method, path, body] of [['GET', '', undefined], ['POST', '', input],
    ['POST', '/missing/actions/revoke', { reason: '交班' }]] as const) {
    const res = await runtime.app.request(`/api/his/v1/admin/duty-roster${path}`, {
      method, headers: { authorization: `Bearer ${validGrant.token}`, origin, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      ...(body === undefined ? {} : { body: JSON.stringify({ input: body }) }),
    })
    expect(res.status).toBe(403)
  }
})

it('审计写入失败时排班和回执一并回滚，修复存储后同一意图可恢复', async () => {
  const { runtime, doctor, request } = await setup()
  const input = { practitionerRoleId: doctor.practitionerRoleId, organizationId: 'duty-department', dutyKind: 'backup',
    startsAt: '2026-08-25T00:00:00.000Z', endsAt: '2026-08-26T00:00:00.000Z' }
  const key = randomUUID()
  runtime.database.driver.exec(`CREATE TRIGGER fail_duty_audit BEFORE INSERT ON audit_log
    WHEN NEW.operation = 'admin.duty-roster.set' BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END`)
  expect((await request('POST', '', input, key)).status).toBe(500)
  expect(listSchema.parse(await (await request('GET', '')).json()).total).toBe(0)
  runtime.database.driver.exec('DROP TRIGGER fail_duty_audit')
  expect((await request('POST', '', input, key)).status).toBe(200)
  expect(listSchema.parse(await (await request('GET', '')).json()).total).toBe(1)
})

it('生效值班读取按科室与业务时间返回跨科岗位的全部记录，过滤备班和撤销并稳定排序、命中实际查询索引', async () => {
  const { runtime, admin, adminCookie, doctor, password, request } = await setup()
  runtime.fhir.create(admin, {
    resourceType: 'Organization', id: 'duty-other-department', active: true, name: '合成其他排班科室',
    partOf: { reference: 'Organization/organization-clinmesh' },
  })
  const staffRes = await runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST', headers: { cookie: adminCookie, origin, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { email: 'duty-reader@example.test', displayName: '合成值班读取医生',
      roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: 'duty-department' }] } }),
  })
  expect(staffRes.status, await staffRes.clone().text()).toBe(200)
  const staff = createStaffAccountResponseSchema.parse(await staffRes.json()).data
  const activated = await runtime.app.request('/api/auth/staff-activation/complete', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ activationCode: staff.activationCode, password }),
  })
  expect(activated.status).toBe(200)
  staffActivationCompleteResponseSchema.parse(await activated.json())
  const cookie = await signIn(runtime, 'duty-reader@example.test', password)
  const secondDoctor = (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
  const doctorRole = z.object({ organization: z.object({ reference: z.string() }) }).parse(
    runtime.fhir.read(admin, 'PractitionerRole', z.string().parse(doctor.practitionerRoleId)),
  )
  expect(doctorRole.organization.reference).not.toBe('Organization/duty-department')
  const set = async (startsAt: string, endsAt = '2026-08-25T06:00:00.000Z',
    practitionerRoleId = doctor.practitionerRoleId, dutyKind: 'on-duty' | 'backup' = 'on-duty', organizationId = 'duty-department') => {
    const res = await request('POST', '', { practitionerRoleId, organizationId, dutyKind, startsAt, endsAt })
    expect(res.status, await res.clone().text()).toBe(200)
    return responseSchema.parse(await res.json()).data.entry
  }
  const laterStart = await set('2026-08-25T03:00:00.000Z')
  const tieA = await set('2026-08-25T02:00:00.000Z')
  const tieB = await set('2026-08-25T02:00:00.000Z', '2026-08-25T05:00:00.000Z', secondDoctor.practitionerRoleId)
  await advance(runtime, adminCookie, '2026-08-24T01:00:00.000Z')
  const laterSet = await set('2026-08-25T02:00:00.000Z', '2026-08-25T04:00:00.000Z')
  const earlierStart = await set('2026-08-25T01:00:00.000Z')
  const revoked = await set('2026-08-25T01:00:00.000Z')
  expect((await request('POST', `/${revoked.rosterEntryId}/actions/revoke`, { reason: '取消值班' })).status).toBe(200)
  const backup = await set('2026-08-25T00:00:00.000Z', undefined, undefined, 'backup')
  const otherDepartment = await set('2026-08-25T00:00:00.000Z', undefined, undefined, 'on-duty', 'duty-other-department')
  const port = runtime.moduleHost.ports.resolve(DUTY_ROSTER_PORT)
  const scope = { workspaceId: admin.workspaceId, epoch: admin.epoch, organizationId: 'duty-department', at: '2026-08-25T03:00:00.000Z' }
  const prepare = vi.spyOn(runtime.database.driver, 'prepare')
  let query: string
  try {
    expect(port.listOnDuty(scope)).toEqual([
      earlierStart, ...[tieA, tieB].sort((a, b) => a.rosterEntryId.localeCompare(b.rosterEntryId)), laterSet, laterStart,
    ])
    const queries = prepare.mock.calls.map(([sql]) => sql).filter(sql => /SELECT .* FROM duty_roster_entry/s.test(sql))
    expect(queries).toHaveLength(1)
    query = queries[0]!
  } finally {
    prepare.mockRestore()
  }
  expect(port.listOnDuty({ ...scope, at: '2026-08-25T00:59:59.999Z' })).toEqual([])
  expect(port.listOnDuty({ ...scope, at: earlierStart.startsAt })).toEqual([earlierStart])
  expect(port.listOnDuty({ ...scope, at: laterSet.endsAt })).toEqual([
    earlierStart, ...[tieA, tieB].sort((a, b) => a.rosterEntryId.localeCompare(b.rosterEntryId)), laterStart,
  ])
  expect(port.listOnDuty({ ...scope, at: earlierStart.endsAt })).toEqual([])
  expect(port.listOnDuty({ ...scope, workspaceId: 'other' })).toEqual([])
  expect(port.listOnDuty({ ...scope, epoch: 'other' })).toEqual([])
  expect(port.listOnDuty({ ...scope, organizationId: 'other' })).toEqual([])
  expect(port.listOnDuty({ ...scope, organizationId: 'duty-other-department' })).toEqual([otherDepartment])
  expect(port.findBackup(scope)).toEqual(backup)
  expect(() => port.listOnDuty({ ...scope, at: '2026-08-25T03:00:00Z' })).toThrow()
  const plan = z.array(z.object({ detail: z.string() })).parse(runtime.database.driver.prepare(`EXPLAIN QUERY PLAN ${query}`)
    .all(scope.workspaceId, scope.epoch, scope.organizationId, scope.at, scope.at))
  expect(plan.some(row => row.detail.includes('duty_roster_department_window_idx')), JSON.stringify(plan)).toBe(true)
  expect(plan.some(row => /SCAN duty_roster_entry/i.test(row.detail)), JSON.stringify(plan)).toBe(false)
})

it('升级端口按开始、设置时间和编号选取备班，隔离工作区、Epoch、科室并命中科室时间窗索引', async () => {
  const { runtime, admin, doctor, request } = await setup()
  const insert = runtime.database.driver.prepare(`INSERT INTO duty_roster_entry (
    workspace_id, epoch, roster_entry_id, practitioner_role_id, organization_id, duty_kind, starts_at, ends_at,
    status, set_by_actor_id, set_at
  ) VALUES (?, ?, ?, ?, 'duty-department', ?, ?, '2026-08-26T00:00:00.000Z', 'active', ?, ?)`)
  for (const [id, startsAt, setAt, kind] of [
    ['d-later-start', '2026-08-25T02:00:00.000Z', '2026-08-24T00:00:00.000Z', 'backup'],
    ['c-later-set', '2026-08-25T01:00:00.000Z', '2026-08-24T01:00:00.000Z', 'backup'],
    ['b-same-set', '2026-08-25T01:00:00.000Z', '2026-08-24T00:00:00.000Z', 'backup'],
    ['a-first', '2026-08-25T01:00:00.000Z', '2026-08-24T00:00:00.000Z', 'backup'],
    ['0-on-duty', '2026-08-25T00:00:00.000Z', '2026-08-24T00:00:00.000Z', 'on-duty'],
  ]) insert.run(admin.workspaceId, admin.epoch, id, doctor.practitionerRoleId, kind, startsAt, admin.actorId, setAt)
  const port = runtime.moduleHost.ports.resolve(DUTY_ROSTER_PORT)
  const at = '2026-08-25T02:00:00.000Z'
  const scope = { workspaceId: admin.workspaceId, epoch: admin.epoch, organizationId: 'duty-department', at }
  expect(port.findBackup({ ...scope, at: '2026-08-25T00:59:59.999Z' })).toBeUndefined()
  expect(port.findBackup({ ...scope, at: '2026-08-25T01:00:00.000Z' })?.rosterEntryId).toBe('a-first')
  expect(port.findBackup({ ...scope, workspaceId: 'other' })).toBeUndefined()
  expect(port.findBackup({ ...scope, epoch: 'other' })).toBeUndefined()
  expect(port.findBackup({ ...scope, organizationId: 'other' })).toBeUndefined()
  expect(port.findBackup({ ...scope, at: '2026-08-26T00:00:00.000Z' })).toBeUndefined()
  for (const id of ['a-first', 'b-same-set', 'c-later-set', 'd-later-start']) {
    expect(port.findBackup(scope)?.rosterEntryId).toBe(id)
    expect((await request('POST', `/${id}/actions/revoke`, { reason: '轮换备班' })).status).toBe(200)
  }
  expect(port.findBackup(scope)).toBeUndefined()
  expect(port.findBackup({ ...scope, at: '2026-08-26T00:00:00.000Z' })).toBeUndefined()
  const plan = z.array(z.object({ detail: z.string() })).parse(runtime.database.driver.prepare(`EXPLAIN QUERY PLAN
    SELECT * FROM duty_roster_entry WHERE workspace_id = ? AND epoch = ? AND organization_id = ?
      AND duty_kind = 'backup' AND status = 'active' AND starts_at <= ? AND ends_at > ?
    ORDER BY starts_at, set_at, roster_entry_id LIMIT 1`).all(admin.workspaceId, admin.epoch, scope.organizationId, at, at))
  expect(plan.some(row => row.detail.includes('duty_roster_department_window_idx'))).toBe(true)
  expect(plan.some(row => /SCAN duty_roster_entry/i.test(row.detail))).toBe(false)
})
