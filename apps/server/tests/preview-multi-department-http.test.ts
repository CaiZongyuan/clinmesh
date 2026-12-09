import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apiErrorSchema,
  createPatientResponseSchema,
  doctorQueueSchema,
  registrationResponseSchema,
  sessionContextSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { afterEach, describe, expect, it } from 'vitest'
import {
  loadHospitalPackFromDir,
  resolveHospitalPackDir,
} from '../src/modules/hospital-catalog/index.ts'
import { previewChiefPhysicianAccount } from '../src/modules/identity/index.ts'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

describe('Slice 1 (#671): Preview 多科室配置包、登录后选科与门诊科室队列隔离', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const tempDirs: string[] = []

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close()
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  const createTestRuntime = async (previewMode: boolean) => {
    const dir = await mkdtemp(join(tmpdir(), `clinmesh-preview-s1-${previewMode ? 'on' : 'off'}-`))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      previewMode,
      skipPreviewDemoBootstrap: true,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    return { password, runtime }
  }

  const signIn = async (
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    email: string,
    password: string,
  ): Promise<string> => {
    const res = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ email, password }),
    })
    expect(res.status).toBe(200)
    return res.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  }

  it('校验 cn-renhe-preview 医院配置包结构并确认非 Preview 默认基线零变更', async () => {
    const compiled = loadHospitalPackFromDir(resolveHospitalPackDir('cn-renhe-preview'))
    expect(compiled.packId).toBe('cn-renhe-preview')
    expect(compiled.raw.hospital.name).toBe('安康市中心医院')
    expect(compiled.organization.departments.map(d => d.id)).toEqual([
      'department-cardiology',
      'department-endocrinology',
      'department-general-medicine',
      'department-laboratory',
    ])
    expect(compiled.organization.wards[0]).toMatchObject({
      id: 'ward-general',
      name: '心内一病区',
      organizationName: '心血管内科',
    })
    for (const packName of ['cn-renhe-general', 'cn-renhe-preview'] as const) {
      const pack = loadHospitalPackFromDir(resolveHospitalPackDir(packName))
      const aspirin = pack.catalog.standardMedications.definitions.find(def => def.suffix === 'aspirin')
      expect(aspirin?.indicationPrefixes).toContain('I24')
    }

    // 非 Preview 默认模式保持既有基线不变
    const { password, runtime } = await createTestRuntime(false)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const ctx = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: doctorCookie } })).json(),
    )
    expect(ctx.previewMode).toBeUndefined()
    expect(ctx.roleSelectedExplicitly).toBeUndefined()
    expect(ctx.availableRoles).toHaveLength(1)
    expect(ctx.availableRoles[0]?.organizationName).toBeUndefined()

    const previewLogin = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ email: previewChiefPhysicianAccount.email, password }),
    })
    expect(previewLogin.status).toBe(401)
  })

  it('Preview 模式提供多执业科室账号、显式选科持久化、门诊科室队列隔离与跨科拒绝', async () => {
    const { password, runtime } = await createTestRuntime(true)

    // 1. 演示主任医师账号登录：未选科前 roleSelectedExplicitly=false 且返回 4 个执业身份（含科室中文名）
    const linhaiCookie = await signIn(runtime, previewChiefPhysicianAccount.email, password)
    const initialCtx = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: linhaiCookie } })).json(),
    )
    expect(initialCtx.previewMode).toBe(true)
    expect(initialCtx.hospitalName).toBe('安康市中心医院')
    expect(initialCtx.roleSelectedExplicitly).toBe(false)
    expect(initialCtx.actor.roleCode).not.toBe('administrator')
    expect(initialCtx.availableRoles.map(r => r.id)).toEqual([
      'practitioner-role-preview-admin',
      'practitioner-role-preview-cardio-opd',
      'practitioner-role-preview-cardio-ward',
      'practitioner-role-preview-endo-opd',
    ])
    const cardioOpd = initialCtx.availableRoles.find(r => r.id === 'practitioner-role-preview-cardio-opd')
    const endoOpd = initialCtx.availableRoles.find(r => r.id === 'practitioner-role-preview-endo-opd')
    const cardioWard = initialCtx.availableRoles.find(r => r.id === 'practitioner-role-preview-cardio-ward')
    expect(cardioOpd).toMatchObject({ organizationName: '心血管内科', locationName: '门诊 3 诊室' })
    expect(endoOpd).toMatchObject({ organizationName: '内分泌科', locationName: '门诊 2 诊室' })
    expect(cardioWard).toMatchObject({ organizationName: '心血管内科', locationName: '心内一病区' })

    // 2. 分别向心血管内科与内分泌科挂号并分诊 1 名患者
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)

    const createAndTriage = async (name: string, departmentId: string, chiefComplaint: string) => {
      const patientRes = await runtime.app.request('/api/his/v1/patients', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: regCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: {},
          input: {
            birthDate: '1965-04-12',
            gender: 'male',
            identifier: `CM-PREVIEW-${randomUUID()}`,
            name,
          },
        }),
      })
      expect(patientRes.status).toBe(200)
      const created = createPatientResponseSchema.parse(await patientRes.json()).data

      const regRes = await runtime.app.request('/api/his/v1/registrations/actions/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: regCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Patient/${created.patient.id}`]: created.patient.versionId,
          },
          input: {
            departmentId,
            locationId: 'location-outpatient',
            patientId: created.patient.id,
            visitDate: '2026-08-24',
            visitTypeId: 'visit-general',
          },
        }),
      })
      expect(regRes.status).toBe(200)
      const regBody = registrationResponseSchema.parse(await regRes.json()).data

      const triageRes = await runtime.app.request(`/api/his/v1/encounters/${regBody.encounterId}/actions/record-triage`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: triageCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${regBody.encounterId}`]: '1',
            [`Task/${regBody.queueTaskId}`]: '1',
          },
          input: {
            acuityCode: 'level-2',
            bloodPressure: { diastolicMmHg: 86, systolicMmHg: 140 },
            chiefComplaint,
            oxygenSaturationPct: 97,
            pulseBpm: 88,
            respirationBpm: 19,
            temperatureC: 36.7,
          },
        }),
      })
      expect(triageRes.status).toBe(200)
      return triageResponseSchema.parse(await triageRes.json()).data.encounterId
    }

    const cardioEncounterId = await createAndTriage('陈志远', 'department-cardiology', '阵发性胸骨后压榨样疼痛')
    const endoEncounterId = await createAndTriage('王淑芬', 'department-endocrinology', '2型糖尿病复诊调药')

    // 先通过院级默认医生查出两个病例的 caseId（同时验证默认院级门诊账号仍能查看全院候诊）
    const legacyDoctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const legacyQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: legacyDoctorCookie } })).json(),
    )
    const cardioCaseId = legacyQueue.items.find(item => item.encounterId === cardioEncounterId)?.caseId
    const endoCaseId = legacyQueue.items.find(item => item.encounterId === endoEncounterId)?.caseId
    expect(cardioCaseId).toBeTruthy()
    expect(endoCaseId).toBeTruthy()

    // 3. 切换至心血管内科门诊 → 仅见心血管内科患者，跨科读内分泌病例返回 403 ROLE_NOT_ALLOWED
    const selectCardioRes = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: linhaiCookie, origin: 'http://localhost' },
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-preview-cardio-opd' }),
    })
    expect(selectCardioRes.status).toBe(200)
    const cardioCtx = sessionContextSchema.parse(await selectCardioRes.json())
    expect(cardioCtx.roleSelectedExplicitly).toBe(true)
    expect(cardioCtx.actor.practitionerRoleId).toBe('practitioner-role-preview-cardio-opd')

    const cardioQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: linhaiCookie } })).json(),
    )
    expect(cardioQueue.items.map(item => item.caseId)).toEqual([cardioCaseId])
    expect(cardioCtx.availableRoles.find(r => r.id === 'practitioner-role-preview-cardio-opd')?.activeCaseCount).toBe(1)
    expect(cardioCtx.availableRoles.find(r => r.id === 'practitioner-role-preview-endo-opd')?.activeCaseCount).toBe(1)

    const crossDeptRead = await runtime.app.request(`/api/his/v1/doctor/cases/${endoCaseId}`, {
      headers: { cookie: linhaiCookie },
    })
    expect(crossDeptRead.status).toBe(403)
    expect(apiErrorSchema.parse(await crossDeptRead.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 跨科写操作（如心内医生试图接诊内分泌科待诊患者）也必须返回 403 ROLE_NOT_ALLOWED
    const crossDeptStartVisit = await runtime.app.request(
      `/api/his/v1/encounters/${endoEncounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: linhaiCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${endoEncounterId}`]: '2' },
          input: {},
        }),
      },
    )
    expect(crossDeptStartVisit.status).toBe(403)
    expect(apiErrorSchema.parse(await crossDeptStartVisit.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 4. 切换至内分泌科门诊 → 仅见内分泌科患者，跨科读心内病例返回 403
    const selectEndoRes = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: linhaiCookie, origin: 'http://localhost' },
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-preview-endo-opd' }),
    })
    expect(selectEndoRes.status).toBe(200)

    const endoQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: linhaiCookie } })).json(),
    )
    expect(endoQueue.items.map(item => item.caseId)).toEqual([endoCaseId])

    const crossCardioRead = await runtime.app.request(`/api/his/v1/doctor/cases/${cardioCaseId}`, {
      headers: { cookie: linhaiCookie },
    })
    expect(crossCardioRead.status).toBe(403)
  })
})
