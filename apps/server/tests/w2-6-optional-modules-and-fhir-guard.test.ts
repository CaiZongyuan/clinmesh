import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apiErrorSchema,
  commandResponseSchema,
  createPatientResponseSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { activeHisOperationsResponseSchema, getHisOperation } from '@clinmesh/contracts/his-operations'
import { inpatientCommandResponseSchema, inpatientListSchema } from '@clinmesh/contracts/inpatient'
import { inpatientMaterialReservationListSchema } from '@clinmesh/contracts/inpatient-drg-simulation'
import { inpatientSurgeryResponseSchema, inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { VOICE_RUNTIME_HEADERS } from '@clinmesh/contracts/voice'
import { afterEach, describe, expect, it } from 'vitest'
import {
  FhirRepository,
  FhirRepositoryError,
  applyMigrations,
  openClinMeshDatabase,
  WorkspaceRepository,
} from '../src/kernel/index.ts'
import type { ClinMeshSliceRuntime } from '../src/runtime.ts'
import { createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime } from './fixtures/request-role.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const TEST_AUTH_SECRET = 'w2-6-optional-modules-auth-secret-32-chars'
const TEST_CURSOR_SECRET = 'w2-6-optional-modules-cursor-secret-32-chars'
const TEST_PASSWORD = 'W2-6-Optional-Password-2026!'

const FULL_HOSPITAL_WITHOUT = (excluded: string) => ([
  'identity',
  'hospital-catalog',
  'data-governance',
  'clinical-evidence',
  'cds',
  'diagnostics',
  'pharmacy',
  'billing',
  'drg-cn',
  'outpatient',
  'inpatient',
  'case-simulation',
  'agent-runtime',
  'voice',
  'fhir-interop',
] as const).filter(moduleId => moduleId !== excluded)

async function signInSlice(
  runtime: Pick<ClinMeshSliceRuntime, 'app'>,
  email: string,
): Promise<string> {
  const response = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost',
    },
    body: JSON.stringify({ email, password: TEST_PASSWORD }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  return response.headers.get('set-cookie')!.split(';', 1)[0]!
}

function requestJson(
  runtime: Pick<ClinMeshSliceRuntime, 'app'>,
  cookie: string,
  path: string,
  input?: unknown,
  idempotencyKey = randomUUID(),
) {
  return runtime.app.request(path, {
    method: input === undefined ? 'GET' : 'POST',
    headers: {
      cookie,
      origin: 'http://localhost',
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    ...(input === undefined ? {} : { body: JSON.stringify({ input }) }),
  })
}

describe('W2-6: 关闭可选模块（drg-cn / fhir-interop / voice）、耗材预留迁回 billing 与 FHIR 跨模块写入守卫', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function makeTempDbPath(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
    return join(dir, 'slice.sqlite')
  }

  function baseSliceOptions(databasePath: string) {
    return {
      authBaseUrl: 'http://localhost',
      authSecret: TEST_AUTH_SECRET,
      cursorSecret: TEST_CURSOR_SECRET,
      databasePath,
      databaseSynchronous: 'OFF' as const,
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply' as const,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    }
  }

  it('关闭 drg-cn 时住院手术与耗材预留四条 billing 路由全流程正常，DRG 路由返回 503 MODULE_DISABLED', async () => {
    const dbPath = await makeTempDbPath('clinmesh-w2-6-no-drg-')
    const slice = await createClinMeshRuntime({
      businessNow: () => new Date('2026-08-24T01:00:00Z'),
      ...baseSliceOptions(dbPath),
      assembly: {
        capabilityScope: 'full-hospital',
        enabledModules: FULL_HOSPITAL_WITHOUT('drg-cn'),
      },
    })
    cleanups.push(() => slice.close())
    expect(slice.bootedModules).not.toContain('drg-cn')
    expect(slice.bootedModules).toContain('billing')

    const registrar = await signInSlice(slice, 'registrar@demo.clinmesh.local')
    const nurse = await signInSlice(slice, 'ward-nurse@demo.clinmesh.local')
    const doctor = await signInSlice(slice, 'inpatient-doctor@demo.clinmesh.local')

    // /api/auth/context 准确返回已启动模块列表（不含 drg-cn）
    const sessionRes = await slice.app.request('/api/auth/context', { headers: { cookie: doctor } })
    expect(sessionRes.status).toBe(200)
    const session = sessionContextSchema.parse(await sessionRes.json())
    expect(session.enabledModules).toBeDefined()
    expect(session.enabledModules).not.toContain('drg-cn')
    expect(session.enabledModules).toContain('billing')

    // 操作发现面保留四条 billing 耗材预留（新路径 /material-reservations），隐藏 drg-cn 操作
    const opsRes = await slice.app.request('/api/his/v1/operations', { headers: { cookie: doctor } })
    expect(opsRes.status).toBe(200)
    const activeOps = activeHisOperationsResponseSchema.parse(await opsRes.json()).operations
    expect(activeOps.some(op => op.id === 'inpatient.drg.simulate')).toBe(false)
    expect(activeOps.some(op => op.id === 'inpatient.drg.pregroup')).toBe(false)
    for (const [id, expectedPath] of [
      ['inpatient.drg.reservation.read', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations'],
      ['inpatient.drg.reservation.create', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations'],
      ['inpatient.drg.reservation.replace-batch', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations/replace-batch'],
      ['inpatient.drg.reservation.release', '/api/his/v1/inpatient/admissions/:admissionId/material-reservations/:reservationId/release'],
    ] as const) {
      const found = activeOps.find(op => op.id === id)
      expect(found, id).toBeDefined()
      expect(found?.ownerModule).toBe('billing')
      expect(getHisOperation(id)?.http.path).toBe(expectedPath)
    }

    // 建档 -> 住院登记 -> 入科 -> 申请手术 -> 四条 /material-reservations 路由全流程
    const patientRes = await slice.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        cookie: registrar,
        origin: 'http://localhost',
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: { name: '合成无DRG手术患者', gender: 'female', birthDate: '1965-05-12', identifier: `SYN-${randomUUID()}` },
      }),
    })
    expect(patientRes.status, await patientRes.clone().text()).toBe(200)
    const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient

    const regRes = await requestJson(slice, registrar, '/api/his/v1/inpatient/admissions', {
      expectedEpoch: 'epoch-1',
      patientId: patient.id,
      patientVersion: patient.versionId,
      admissionRoute: 'direct',
      wardId: 'ward-general',
      depositFen: 100_000,
    })
    expect(regRes.status, await regRes.clone().text()).toBe(200)
    const registration = inpatientCommandResponseSchema.parse(await regRes.json()).data.admission
    const admPath = `/api/his/v1/inpatient/admissions/${registration.id}`

    const recvRes = await requestJson(slice, nurse, `${admPath}/receive`, {
      encounterVersion: registration.versionId,
      bedId: 'bed-general-1',
    })
    expect(recvRes.status, await recvRes.clone().text()).toBe(200)

    const initialSurgery = inpatientSurgerySchema.parse(
      await (await requestJson(slice, doctor, `${admPath}/surgeries`)).json(),
    )
    const surgeryRes = await requestJson(slice, doctor, `${admPath}/surgeries/request`, {
      encounterVersion: initialSurgery.encounterVersion,
      procedureId: 'hospital-surgery-8',
      catalogVersion: 1,
      surgeryType: 'elective',
      locationId: 'location-catheterization-lab',
      surgeonPractitionerId: 'practitioner-inpatient-doctor',
      anesthesiaMethod: 'local-infiltration',
      preopOrderPolicy: 'continue-active',
      plannedFor: initialSurgery.virtualTime,
      reason: '无 DRG 切片下验证手术与耗材预留',
    })
    expect(surgeryRes.status, await surgeryRes.clone().text()).toBe(200)
    const surgery = inpatientSurgeryResponseSchema.parse(await surgeryRes.json()).data
    const requestId = surgery.requests[0]!.id

    // 1) GET /material-reservations
    const listRes = await requestJson(slice, doctor, `${admPath}/material-reservations`)
    expect(listRes.status).toBe(200)
    expect(inpatientMaterialReservationListSchema.parse(await listRes.json()).reservations).toEqual([])

    // 2) POST /material-reservations (create)
    const createRes = await requestJson(slice, doctor, `${admPath}/material-reservations`, {
      encounterVersion: surgery.encounterVersion,
      requestId,
      materialId: 'hospital-material-catheter',
      catalogVersion: 1,
      quantity: 2,
      reason: '无 DRG 切片单条预留',
    })
    expect(createRes.status, await createRes.clone().text()).toBe(200)
    const createdList = commandResponseSchema(inpatientMaterialReservationListSchema).parse(await createRes.json()).data
    expect(createdList.reservations).toHaveLength(1)
    expect(createdList.reservations[0]).toMatchObject({ materialId: 'hospital-material-catheter', quantity: 2, status: 'reserved' })

    // 3) POST /material-reservations/replace-batch
    const reservationSet = createdList.reservationSets.find(item => item.requestId === requestId)
    expect(reservationSet).toBeDefined()
    const batchRes = await requestJson(slice, doctor, `${admPath}/material-reservations/replace-batch`, {
      encounterVersion: createdList.encounterVersion,
      requestId,
      expectedRequestVersion: surgery.requests[0]!.version,
      expectedReservationFingerprint: reservationSet!.fingerprint,
      items: [
        { materialId: 'hospital-material-catheter', catalogVersion: 1, quantity: 1, reason: '批量预留导管' },
        { materialId: 'hospital-material-guidewire', catalogVersion: 1, quantity: 2, reason: '批量预留导丝' },
      ],
      reason: '调整计划用量',
    })
    expect(batchRes.status, await batchRes.clone().text()).toBe(200)
    const batchList = commandResponseSchema(inpatientMaterialReservationListSchema).parse(await batchRes.json()).data
    const activeAfterBatch = batchList.reservations.filter(item => item.status === 'reserved')
    expect(activeAfterBatch).toHaveLength(2)

    // 4) POST /material-reservations/:reservationId/release
    const targetRelease = activeAfterBatch[0]!
    const releaseRes = await requestJson(
      slice,
      doctor,
      `${admPath}/material-reservations/${targetRelease.id}/release`,
      {
        encounterVersion: batchList.encounterVersion,
        expectedReservationVersion: targetRelease.version,
        reason: '无 DRG 切片释放预留',
      },
    )
    expect(releaseRes.status, await releaseRes.clone().text()).toBe(200)
    const releasedList = commandResponseSchema(inpatientMaterialReservationListSchema).parse(await releaseRes.json()).data
    expect(releasedList.reservations.find(item => item.id === targetRelease.id)?.status).toBe('released')

    // 关闭 drg-cn 后 DRG 路由确定返回 503 MODULE_DISABLED
    for (const [method, path, body] of [
      ['POST', `${admPath}/drg/simulation`, { input: {} }],
      ['GET', `${admPath}/drg/pregroup`, undefined],
      ['GET', `${admPath}/drg/review`, undefined],
      ['GET', `${admPath}/drg/record-checks`, undefined],
      ['GET', `${admPath}/drg/reservations`, undefined],
    ] as const) {
      const drgRes = await slice.app.request(path, {
        method,
        headers: {
          cookie: doctor,
          origin: 'http://localhost',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      expect(drgRes.status, `${method} ${path}`).toBe(503)
      expect(apiErrorSchema.parse(await drgRes.json()).error.code).toBe('MODULE_DISABLED')
    }
  }, 45_000)

  it('开启 drg-cn 时也不再保留旧路径 /drg/reservations（返回 404），仅经新路径 /material-reservations 提供', async () => {
    const dbPath = await makeTempDbPath('clinmesh-w2-6-no-old-route-')
    const slice = await createClinMeshRuntime({
      ...baseSliceOptions(dbPath),
      assembly: {
        capabilityScope: 'full-hospital',
        enabledModules: FULL_HOSPITAL_WITHOUT('lakehouse'),
      },
    })
    cleanups.push(() => slice.close())
    expect(slice.bootedModules).toContain('drg-cn')

    const doctor = await signInSlice(slice, 'inpatient-doctor@demo.clinmesh.local')
    const oldGet = await slice.app.request('/api/his/v1/inpatient/admissions/adm-missing/drg/reservations', {
      headers: { cookie: doctor },
    })
    expect(oldGet.status).toBe(404)
    const oldPost = await slice.app.request('/api/his/v1/inpatient/admissions/adm-missing/drg/reservations', {
      method: 'POST',
      headers: { cookie: doctor, origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    })
    expect(oldPost.status).toBe(404)
  }, 30_000)

  it('关闭 fhir-interop 后 /fhir/R5/* 返回 503 MODULE_DISABLED，住院接口仍直接返回患者性别与出生日期', async () => {
    const dbPath = await makeTempDbPath('clinmesh-w2-6-no-fhir-')
    const slice = await createClinMeshRuntime({
      ...baseSliceOptions(dbPath),
      assembly: {
        capabilityScope: 'full-hospital',
        enabledModules: FULL_HOSPITAL_WITHOUT('fhir-interop'),
      },
    })
    cleanups.push(() => slice.close())
    expect(slice.bootedModules).not.toContain('fhir-interop')

    const registrar = await signInSlice(slice, 'registrar@demo.clinmesh.local')
    const doctor = await signInSlice(slice, 'inpatient-doctor@demo.clinmesh.local')

    const session = sessionContextSchema.parse(
      await (await slice.app.request('/api/auth/context', { headers: { cookie: doctor } })).json(),
    )
    expect(session.enabledModules).not.toContain('fhir-interop')

    const patientRes = await slice.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        cookie: registrar,
        origin: 'http://localhost',
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: { name: '合成无FHIR页头患者', gender: 'male', birthDate: '1972-09-18', identifier: `SYN-${randomUUID()}` },
      }),
    })
    expect(patientRes.status).toBe(200)
    const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient

    const regRes = await requestJson(slice, registrar, '/api/his/v1/inpatient/admissions', {
      expectedEpoch: 'epoch-1',
      patientId: patient.id,
      patientVersion: patient.versionId,
      admissionRoute: 'direct',
      wardId: 'ward-general',
      depositFen: 50_000,
    })
    expect(regRes.status).toBe(200)

    // /fhir/R5/* 均返回 503 MODULE_DISABLED
    const fhirPatientRes = await slice.app.request(`/fhir/R5/Patient/${patient.id}`, {
      headers: { cookie: doctor },
    })
    expect(fhirPatientRes.status).toBe(503)
    expect(apiErrorSchema.parse(await fhirPatientRes.json()).error.code).toBe('MODULE_DISABLED')

    const fhirMetadataRes = await slice.app.request('/fhir/R5/metadata', {
      headers: { cookie: doctor },
    })
    expect(fhirMetadataRes.status).toBe(503)
    expect(apiErrorSchema.parse(await fhirMetadataRes.json()).error.code).toBe('MODULE_DISABLED')

    // 住院接口直接返回患者基本信息（无需任何 /fhir/R5/* 请求）
    const listRes = await slice.app.request('/api/his/v1/inpatient/admissions', {
      headers: { cookie: doctor },
    })
    expect(listRes.status).toBe(200)
    const list = inpatientListSchema.parse(await listRes.json())
    const found = list.items.find(item => item.patientId === patient.id)
    expect(found).toMatchObject({
      patientId: patient.id,
      patientName: '合成无FHIR页头患者',
      patientGender: 'male',
      patientBirthDate: '1972-09-18',
    })
  }, 30_000)

  it('关闭 voice 后（含残留 BYOK 语音请求头）所有语音路由确定返回 503 MODULE_DISABLED', async () => {
    const dbPath = await makeTempDbPath('clinmesh-w2-6-no-voice-')
    const slice = await createClinMeshRuntime({
      ...baseSliceOptions(dbPath),
      assembly: {
        capabilityScope: 'full-hospital',
        enabledModules: FULL_HOSPITAL_WITHOUT('voice'),
      },
    })
    cleanups.push(() => slice.close())
    expect(slice.bootedModules).not.toContain('voice')

    const doctor = await signInSlice(slice, 'doctor@demo.clinmesh.local')
    const session = sessionContextSchema.parse(
      await (await slice.app.request('/api/auth/context', { headers: { cookie: doctor } })).json(),
    )
    expect(session.enabledModules).not.toContain('voice')

    const legacyVoiceHeaders = {
      cookie: doctor,
      origin: 'http://localhost',
      [VOICE_RUNTIME_HEADERS.apiKey]: 'sk-legacy-browser-voice-token',
      [VOICE_RUNTIME_HEADERS.workspace]: 'ws-legacy',
    }
    const configRes = await slice.app.request('/api/voice/config', { headers: legacyVoiceHeaders })
    expect(configRes.status).toBe(503)
    expect(apiErrorSchema.parse(await configRes.json()).error.code).toBe('MODULE_DISABLED')

    const synthRes = await slice.app.request('/api/voice/synthesize', {
      method: 'POST',
      headers: { ...legacyVoiceHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '测试朗读' }),
    })
    expect(synthRes.status).toBe(503)
    expect(apiErrorSchema.parse(await synthRes.json()).error.code).toBe('MODULE_DISABLED')
  }, 30_000)

  it('FhirRepository 在应用层拦截跨模块覆盖写入（无数据库触发器），并按归属规则安全接管或拒绝 legacy 存量行', async () => {
    const dbPath = await makeTempDbPath('clinmesh-w2-6-fhir-guard-')
    const database = openClinMeshDatabase({ databasePath: dbPath, busyTimeoutMs: 5_000 })
    cleanups.push(async () => {
      if (database.driver.open) database.close()
    })
    applyMigrations(database)

    // 1. 确认 fhir_resource 无任何数据库触发器
    const triggers = database.driver.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'fhir_resource'",
    ).all()
    expect(triggers).toEqual([])

    const context = { workspaceId: 'ws-guard', epoch: 'epoch-1' }
    database.driver.prepare(`
      INSERT INTO scenario_definition (scenario_id, version, kind, schema_version, clinical_review_json)
      VALUES ('guard-scenario', '1.0.0', 'candidate', '1', NULL)
    `).run()
    new WorkspaceRepository(database).install({
      ...context,
      scenarioId: 'guard-scenario',
      scenarioRunId: 'run-guard',
      workspaceName: 'FHIR 写入守卫验证',
    })

    const rootFhir = new FhirRepository(database, { now: () => new Date('2026-12-08T06:00:00.000Z') })
    const outpatientFhir = rootFhir.forModule('outpatient')
    const inpatientFhir = rootFhir.forModule('inpatient')
    const billingFhir = rootFhir.forModule('billing')
    const pharmacyFhir = rootFhir.forModule('pharmacy')
    const drgFhir = rootFhir.forModule('drg-cn')

    // 2. 创建资源自动记录 source_module，同模块更新放行，跨模块覆盖返回确定错误码 CROSS_MODULE_WRITE_FORBIDDEN
    const patient = outpatientFhir.create(context, {
      resourceType: 'Patient',
      id: 'pat-guard-1',
      name: [{ text: '守卫测试患者' }],
    })
    expect(rootFhir.readSourceModule(context, 'Patient', patient.id)).toBe('outpatient')

    const updatedSameModule = outpatientFhir.update(context, {
      ...patient,
      name: [{ text: '守卫测试患者（同模块更新）' }],
    }, '1')
    expect(updatedSameModule.meta?.versionId).toBe('2')

    let crossError: unknown
    try {
      billingFhir.update(context, { ...updatedSameModule, active: false }, '2')
    } catch (error) {
      crossError = error
    }
    expect(crossError).toBeInstanceOf(FhirRepositoryError)
    expect((crossError as FhirRepositoryError).code).toBe('CROSS_MODULE_WRITE_FORBIDDEN')
    expect((crossError as FhirRepositoryError).details).toEqual({
      existingSourceModule: 'outpatient',
      resourceId: 'pat-guard-1',
      resourceType: 'Patient',
      writerModule: 'billing',
    })
    // 被拒绝后原数据与版本完整保留
    expect(rootFhir.read(context, 'Patient', 'pat-guard-1').meta?.versionId).toBe('2')
    expect(rootFhir.readSourceModule(context, 'Patient', 'pat-guard-1')).toBe('outpatient')

    // 3. 禁止模块作用域视图通过 options.sourceModule 冒充他方模块
    let spoofError: unknown
    try {
      drgFhir.update(context, { ...updatedSameModule, active: false }, '2', { sourceModule: 'outpatient' })
    } catch (error) {
      spoofError = error
    }
    expect(spoofError).toBeInstanceOf(FhirRepositoryError)
    expect((spoofError as FhirRepositoryError).code).toBe('CROSS_MODULE_WRITE_FORBIDDEN')

    // 4. domain-projection 同样受跨模块覆盖守卫保护（pharmacy 拥有的 InventoryItem 不允许 inpatient 覆盖）
    const lot = pharmacyFhir.createProjection(context, {
      resourceType: 'InventoryItem',
      id: 'lot-med-guard-1',
      status: 'active',
      code: [{ text: '测试药品批号' }],
    })
    expect(rootFhir.readSourceModule(context, 'InventoryItem', lot.id)).toBe('pharmacy')
    expect(() => inpatientFhir.updateProjection(context, { ...lot, status: 'inactive' }, '1'))
      .toThrowError(FhirRepositoryError)
    try {
      inpatientFhir.updateProjection(context, { ...lot, status: 'inactive' }, '1')
    } catch (error) {
      expect((error as FhirRepositoryError).code).toBe('CROSS_MODULE_WRITE_FORBIDDEN')
    }
    expect(pharmacyFhir.updateProjection(context, { ...lot, status: 'inactive' }, '1').meta?.versionId).toBe('2')

    // 5. legacy 存量行：非归属模块拒绝，合法归属模块安全接管并落盘新 source_module
    const legacyCharge = rootFhir.create(context, {
      resourceType: 'ChargeItem',
      id: 'chg-legacy-1',
      status: 'billable',
      code: { text: '历史存量收费' },
      subject: { reference: 'Patient/pat-guard-1' },
    })
    expect(rootFhir.readSourceModule(context, 'ChargeItem', legacyCharge.id)).toBe('legacy')

    try {
      outpatientFhir.update(context, { ...legacyCharge, status: 'billed' }, '1')
      expect.unreachable('outpatient must not claim legacy ChargeItem')
    } catch (error) {
      expect(error).toBeInstanceOf(FhirRepositoryError)
      expect((error as FhirRepositoryError).code).toBe('CROSS_MODULE_WRITE_FORBIDDEN')
      expect((error as FhirRepositoryError).details).toEqual({
        existingSourceModule: 'legacy',
        resourceId: 'chg-legacy-1',
        resourceType: 'ChargeItem',
        writerModule: 'outpatient',
      })
    }
    expect(rootFhir.readSourceModule(context, 'ChargeItem', legacyCharge.id)).toBe('legacy')

    const claimed = billingFhir.update(context, { ...legacyCharge, status: 'billed' }, '1')
    expect(claimed.meta?.versionId).toBe('2')
    expect(rootFhir.readSourceModule(context, 'ChargeItem', legacyCharge.id)).toBe('billing')

    // 接管后再次尝试跨模块覆盖仍被拒绝
    expect(() => drgFhir.update(context, { ...claimed, status: 'aborted' }, '2')).toThrowError(FhirRepositoryError)

    // 6. 已绑定模块的 FhirRepository 禁止通过 .forModule() 重绑提权至他方模块（同模块幂等返回自身）
    expect(outpatientFhir.forModule('outpatient')).toBe(outpatientFhir)
    let rebindError: unknown
    try {
      outpatientFhir.forModule('billing')
    } catch (error) {
      rebindError = error
    }
    expect(rebindError).toBeInstanceOf(FhirRepositoryError)
    expect((rebindError as FhirRepositoryError).code).toBe('CROSS_MODULE_WRITE_FORBIDDEN')

    // 7. 软删除行复活时执行与 update 一致的防伪冒与跨模块写入校验
    database.driver.prepare(`
      UPDATE fhir_resource
      SET deleted = 1
      WHERE workspace_id = ? AND epoch = ? AND resource_type = 'Patient' AND resource_id = 'pat-guard-1'
    `).run(context.workspaceId, context.epoch)

    let reviveSpoofError: unknown
    try {
      drgFhir.create(context, {
        resourceType: 'Patient',
        id: 'pat-guard-1',
        name: [{ text: '伪冒复活患者' }],
      }, { sourceModule: 'outpatient' })
    } catch (error) {
      reviveSpoofError = error
    }
    expect(reviveSpoofError).toBeInstanceOf(FhirRepositoryError)
    expect((reviveSpoofError as FhirRepositoryError).code).toBe('CROSS_MODULE_WRITE_FORBIDDEN')

    let reviveCrossError: unknown
    try {
      billingFhir.create(context, {
        resourceType: 'Patient',
        id: 'pat-guard-1',
        name: [{ text: '跨模块复活患者' }],
      })
    } catch (error) {
      reviveCrossError = error
    }
    expect(reviveCrossError).toBeInstanceOf(FhirRepositoryError)
    expect((reviveCrossError as FhirRepositoryError).code).toBe('CROSS_MODULE_WRITE_FORBIDDEN')

    // 原属主模块复活软删除行放行（版本号递增，保留 fhir_history 完整历史）
    const revived = outpatientFhir.create(context, {
      resourceType: 'Patient',
      id: 'pat-guard-1',
      name: [{ text: '属主复活患者' }],
    })
    expect(revived.meta?.versionId).toBe('3')
    expect(rootFhir.readSourceModule(context, 'Patient', 'pat-guard-1')).toBe('outpatient')

    // 8. 新建资源通过 options.sourceModule 显式移交归属时，仅允许移交给该资源类型的合法属主模块
    let illegalHandoffError: unknown
    try {
      outpatientFhir.create(context, {
        resourceType: 'Patient',
        id: 'pat-illegal-handoff',
        name: [{ text: '非法移交属主患者' }],
      }, { sourceModule: 'drg-cn' })
    } catch (error) {
      illegalHandoffError = error
    }
    expect(illegalHandoffError).toBeInstanceOf(FhirRepositoryError)
    expect((illegalHandoffError as FhirRepositoryError).code).toBe('CROSS_MODULE_WRITE_FORBIDDEN')

    // 合法移交（如 outpatient 创建归属 billing 的 ChargeItem）放行并记录目标属主
    const handedOffCharge = outpatientFhir.create(context, {
      resourceType: 'ChargeItem',
      id: 'chg-handoff-1',
      status: 'billable',
      code: { text: '合法移交收费' },
      subject: { reference: 'Patient/pat-guard-1' },
    }, { sourceModule: 'billing' })
    expect(rootFhir.readSourceModule(context, 'ChargeItem', handedOffCharge.id)).toBe('billing')
  })
})
