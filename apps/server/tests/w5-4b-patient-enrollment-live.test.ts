import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createStaffAccountResponseSchema } from '@clinmesh/contracts/staff-accounts'
import { createPatientResponseSchema } from '@clinmesh/contracts/his'
import { adminDiseasePackVersionsResponseSchema } from '@clinmesh/contracts/disease-pack'
import { confirmPatientPackBindingResponseSchema, readPatientPackBindingsResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { CARE_TEAM_WRITE_PORT } from '../src/modules/identity/ports.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'
import { runCli } from '../../cli/src/cli.ts'
import { createRuntimeDependencies } from '../../cli/src/runtime.ts'

it('live 空库真实岗位激活后，医生经 HTTP／CLI 确认无就诊患者责任入组，管理员不能代签', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-866-live-'))
  const password = 'Synthetic-Password-Aa1!'
  const databasePath = join(root, 'main.sqlite')
  const initialized = await initializeLiveWorld({ databasePath, adminEmail: 'admin@synthetic.example', adminDisplayName: '合成管理员', adminPassword: password, passwordHasher: FAST_TEST_PASSWORD_HASHER })
  const runtime = await createClinMeshRuntime({
    databasePath, authBaseUrl: 'http://localhost', authSecret: 'synthetic-live-auth-secret-866-at-least-32', cursorSecret: 'synthetic-live-cursor-secret-866-at-least-32',
    migrationMode: 'apply', trustedOrigins: ['http://localhost'], passwordHasher: FAST_TEST_PASSWORD_HASHER, skipStartupExamVerification: true,
    assembly: { capabilityScope: 'specialist-lite', worldMode: 'live', enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'cds', 'outpatient'] },
    chatCompletionsProvider: { completeJson: async () => { throw new Error('禁止模型调用') } },
  })
  try {
    const login = async (email: string) => {
      const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ email, password }) })
      expect(response.status, await response.clone().text()).toBe(200)
      const cookie = response.headers.get('set-cookie')!.split(';')[0]!
      return { cookie, actor: (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor }
    }
    const admin = await login('admin@synthetic.example')
    const headers = (session: typeof admin) => ({ cookie: session.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! })
    const staff = async (roleCode: 'outpatient-doctor' | 'registrar') => {
      const email = `${roleCode}@synthetic.example`
      const created = await runtime.app.request('/api/his/v1/identity/staff-accounts', { method: 'POST', headers: headers(admin), body: JSON.stringify({ input: { displayName: `合成${roleCode}`, email, roleAssignments: [{ roleCode, departmentId: initialized.adminDepartmentId }] } }) })
      expect(created.status, await created.clone().text()).toBe(200)
      const activationCode = createStaffAccountResponseSchema.parse(await created.json()).data.activationCode!
      const activated = await runtime.app.request('/api/auth/staff-activation/complete', { method: 'POST', headers: { origin: 'http://localhost', 'content-type': 'application/json' }, body: JSON.stringify({ activationCode, password }) })
      expect(activated.status, await activated.clone().text()).toBe(200)
      return login(email)
    }
    const doctor = await staff('outpatient-doctor')
    const registrar = await staff('registrar')
    const created = await runtime.app.request('/api/his/v1/patients', { method: 'POST', headers: headers(registrar), body: JSON.stringify({ input: { name: '纯合成长期管理患者', birthDate: '1964-06-15', gender: 'male', identifier: 'SYN-866-LIVE' }, expectedVersions: {} }) })
    expect(created.status, await created.clone().text()).toBe(200)
    const patientId = createPatientResponseSchema.parse(await created.json()).data.patient.id
    const careTeam = runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
    runtime.commands.runInTransaction(() => careTeam.recordBackupDoctorTakeover(doctor.actor, { subjectKind: 'patient', subjectId: patientId, patientId, organizationId: doctor.actor.organizationId!, practitionerRoleId: doctor.actor.practitionerRoleId!, sourceReference: 'SyntheticEscalation/live-866' }))
    const versions = await runtime.app.request('/api/his/v1/admin/disease-packs/versions?packId=coronary-cad', { headers: headers(admin) })
    expect(versions.status).toBe(200)
    const version = adminDiseasePackVersionsResponseSchema.parse(await versions.json()).items[0]!
    const enabled = await runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/enable', { method: 'POST', headers: headers(admin), body: JSON.stringify({ scope: { kind: 'hospital' }, packVersion: version.packVersion, expectedRevision: version.enablements?.find(row => row.scope.kind === 'hospital')?.revision ?? 0 }) })
    expect(enabled.status, await enabled.clone().text()).toBe(200)
    const body = { packId: 'coronary-cad', responsibility: { kind: 'patient', id: patientId }, expectedRevision: 0, reason: '医生明确确认长期管理', evidence: [{ kind: 'clinician-assessment', note: '已核对合成就诊外资料' }] }
    const path = `/api/his/v1/patients/${patientId}/disease-pack-bindings/confirm`
    expect((await runtime.app.request(path, { method: 'POST', headers: headers(admin), body: JSON.stringify({ input: body }) })).status).toBe(403)
    const confirmed = await runtime.app.request(path, { method: 'POST', headers: headers(doctor), body: JSON.stringify({ input: body }) })
    expect(confirmed.status, await confirmed.clone().text()).toBe(200)
    expect(confirmPatientPackBindingResponseSchema.parse(await confirmed.json()).data.binding).toMatchObject({ status: 'active', revision: 1, patientId, packVersion: null })
    const dependencies = createRuntimeDependencies({ env: { CLINMESH_PROFILE: 'doctor' },
      fetch: async (input, init) => runtime.app.fetch(input instanceof Request && init === undefined ? input : new Request(input, init)),
      profiles: { load: async () => ({ cookie: doctor.cookie, serverUrl: 'http://localhost', practitionerRoleId: doctor.actor.practitionerRoleId }), save: async () => undefined, remove: async () => undefined },
    })
    let error = ''
    const exit = await runCli(['doctor', 'patient', 'disease-pack-binding', 'confirm', '--input', '-', '--idempotency-key', 'live-cli-866', '--yes'], { stdout: { write: () => undefined }, stderr: { write: text => { error += text } } }, { ...dependencies, readStdin: async () => JSON.stringify({ patientId, ...body, expectedRevision: 1 }) })
    expect(exit, error).toBe(0)
    const read = await runtime.app.request(`/api/his/v1/patients/${patientId}/disease-pack-bindings`, { headers: headers(doctor) })
    expect(read.status).toBe(200)
    expect(readPatientPackBindingsResponseSchema.parse(await read.json()).items).toMatchObject([{ revision: 2, updatedByActorId: doctor.actor.actorId, activatedByActorId: doctor.actor.actorId }])
    expect(runtime.database.driver.pragma('foreign_key_check')).toEqual([])
  } finally {
    await runtime.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)
