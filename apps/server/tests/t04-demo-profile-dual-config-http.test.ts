import {
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { structuredClinicalDocument } from './fixtures/outpatient-workflow-http-helpers.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import {
  apiErrorSchema,
  createPatientResponseSchema,
  doctorQueueSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  sessionContextSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { DEMO_PROFILE_ERROR_CODE, type DemoProfileCapabilityKey, type DemoProfileId } from '@clinmesh/contracts/runtime-assembly'
import * as diseasePack from '@clinmesh/core/disease-pack'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const DEMO_PASSWORD = 'ClinMesh-T04-Demo-Profile-Aa1!'
const INPATIENT_ROLE_CODES = ['inpatient-doctor', 'ward-nurse', 'medical-records', 'medical-insurance'] as const

type TestRuntime = Awaited<ReturnType<typeof createTestClinMeshRuntime>>

interface Harness {
  readonly directory: string
  readonly runtime: TestRuntime
}

describe('T04 首期演示配置双配置 HTTP 边界回归（m1-outpatient vs full-hospital）', () => {
  const harnesses: Harness[] = []

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) {
      await harness.runtime.close()
      await rm(harness.directory, { force: true, recursive: true })
    }
  })

  async function createHarness(demoProfile: DemoProfileId, existingDirectory?: string): Promise<Harness> {
    const directory = existingDirectory ?? await mkdtemp(join(tmpdir(), `clinmesh-t04-${demoProfile}-`))
    const patientRoot = join(directory, 'patient-h5')
    await mkdir(patientRoot, { recursive: true })
    await writeFile(join(patientRoot, 'index.html'), '<!doctype html><html><body>patient-h5</body></html>')
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 't04-demo-profile-auth-secret-32-chars-minimum',
      cursorSecret: 't04-demo-profile-cursor-secret-32-chars-min',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: DEMO_PASSWORD,
      demoProfile,
      migrationMode: 'apply',
      patientRoot,
      trustedOrigins: [ORIGIN],
    })
    const harness = { directory, runtime }
    harnesses.push(harness)
    return harness
  }

  async function signIn(runtime: TestRuntime, email: string): Promise<string> {
    const response = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
      },
      body: JSON.stringify({ email, password: DEMO_PASSWORD }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    const setCookie = response.headers.get('set-cookie')
    expect(setCookie).toBeTruthy()
    return setCookie!.split(';', 1)[0]!
  }

  async function readSession(runtime: TestRuntime, cookie: string) {
    const response = await runtime.app.request('/api/auth/context', {
      headers: { cookie },
    })
    expect(response.status, await response.clone().text()).toBe(200)
    return sessionContextSchema.parse(await response.json())
  }

  function findPractitionerRoleId(runtime: TestRuntime, roleCode: string): string {
    const row = runtime.database.driver.prepare(
      'SELECT practitioner_role_id FROM practitioner_role_binding WHERE role_code = ? ORDER BY practitioner_role_id LIMIT 1',
    ).get(roleCode) as { practitioner_role_id?: string } | undefined
    expect(row?.practitioner_role_id).toBeTruthy()
    return row!.practitioner_role_id!
  }

  async function postJson(
    runtime: TestRuntime,
    cookie: string,
    path: string,
    body: unknown,
    method: 'POST' | 'PUT' | 'DELETE' = 'POST',
  ) {
    return runtime.app.request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        cookie,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify(body),
    })
  }

  async function expectDemoProfileBlocked(
    response: Response,
    expectedCapability: DemoProfileCapabilityKey,
  ) {
    expect(response.status, await response.clone().text()).toBe(403)
    const parsed = apiErrorSchema.parse(await response.json())
    expect(parsed.error.code).toBe(DEMO_PROFILE_ERROR_CODE)
    expect(parsed.error.details).toMatchObject({
      demoProfile: 'm1-outpatient',
      capability: expectedCapability,
    })
  }

  async function openOutpatientVisit(runtime: TestRuntime) {
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

    const patientRes = await postJson(runtime, registrarCookie, '/api/his/v1/patients', {
      expectedVersions: {},
      input: {
        birthDate: '1965-05-10',
        gender: 'male',
        identifier: `SYN-T04-${randomUUID()}`,
        name: '合成演示配置患者',
      },
    })
    expect(patientRes.status, await patientRes.clone().text()).toBe(200)
    const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient

    const catalogRes = await runtime.app.request('/api/his/v1/catalogs/registration', {
      headers: { cookie: registrarCookie },
    })
    expect(catalogRes.status).toBe(200)
    const catalog = registrationCatalogSchema.parse(await catalogRes.json())
    const department = catalog.departments.find(item => item.id === 'department-general-medicine')
    const location = catalog.locations.find(item => item.id === 'location-outpatient')
    const visitType = catalog.visitTypes.find(item => item.id.includes('general')) ?? catalog.visitTypes.find(item => item.nameZh.includes('普通'))
    expect(department).toBeDefined()
    expect(location).toBeDefined()
    expect(visitType).toBeDefined()

    const regRes = await postJson(runtime, registrarCookie, '/api/his/v1/registrations/actions/register', {
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
      input: {
        departmentId: department!.id,
        locationId: location!.id,
        patientId: patient.id,
        visitDate: catalog.virtualDate,
        visitTypeId: visitType!.id,
      },
    })
    expect(regRes.status, await regRes.clone().text()).toBe(200)
    const registered = registrationResponseSchema.parse(await regRes.json()).data

    // 挂号后立即签发诊前预问诊一次性入口，验证在两种配置下均可用
    const previsitIssue = await postJson(runtime, registrarCookie, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'previsit', scopeId: registered.registrationId },
    })
    expect(previsitIssue.status, await previsitIssue.clone().text()).toBe(200)

    const triageRes = await postJson(
      runtime,
      triageCookie,
      `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`,
      {
        expectedVersions: {
          [`Encounter/${registered.encounterId}`]: '1',
          [`Task/${registered.queueTaskId}`]: '1',
        },
        input: {
          acuityCode: 'level-2',
          bloodPressure: { diastolicMmHg: 82, systolicMmHg: 134 },
          chiefComplaint: '活动后胸闷三周',
          heightCm: 170,
          oxygenSaturationPct: 98,
          pulseBpm: 76,
          respirationBpm: 18,
          temperatureC: 36.6,
          weightKg: 72,
        },
      },
    )
    expect(triageRes.status, await triageRes.clone().text()).toBe(200)
    const triaged = triageResponseSchema.parse(await triageRes.json()).data

    const startRes = await postJson(
      runtime,
      doctorCookie,
      `/api/his/v1/encounters/${registered.encounterId}/actions/start-first-visit`,
      {
        expectedVersions: {
          [`Encounter/${registered.encounterId}`]: triaged.encounterVersion,
          [`Task/${triaged.doctorTaskId}`]: '1',
        },
        input: {},
      },
    )
    expect(startRes.status, await startRes.clone().text()).toBe(200)
    startVisitResponseSchema.parse(await startRes.json())

    const queueRes = await runtime.app.request('/api/his/v1/doctor/queue', {
      headers: { cookie: doctorCookie },
    })
    expect(queueRes.status).toBe(200)
    const queue = doctorQueueSchema.parse(await queueRes.json())
    const item = queue.items.find(row => row.encounterId === registered.encounterId)
    expect(item).toBeDefined()

    return {
      caseId: item!.caseId,
      doctorCookie,
      encounterId: registered.encounterId,
      patientId: patient.id,
      registrarCookie,
      registrationId: registered.registrationId,
    }
  }

  it('同库切换首期配置后拒绝旧病理组预签、签署与恢复，仍可签署同批病历', async () => {
    const full = await createHarness('full-hospital')
    const visit = await openOutpatientVisit(full.runtime)
    const subject = { subjectKind: 'outpatient', subjectId: visit.caseId }
    const base = '/api/his/v1/clinical-changesets/actions/'
    const fields = {
      chiefComplaint: structuredClinicalDocument.chiefComplaint,
      presentIllness: structuredClinicalDocument.historyOfPresentIllness,
      pastHistory: '既往体健。', allergyHistory: '否认药物过敏史。', familyHistory: '否认家族遗传病史。',
      physicalExamination: structuredClinicalDocument.physicalExamination,
      assessment: structuredClinicalDocument.assessment,
      disposition: structuredClinicalDocument.disposition,
      followUp: structuredClinicalDocument.followUp,
    }
    const edited = await postJson(full.runtime, visit.doctorCookie, base + 'edit', { input: {
      ...subject, expectedRev: 0, edits: [
        { groupKind: 'clinical-note', action: 'patch', operations: Object.entries(fields).map(([key, value]) =>
          ({ kind: 'set', fieldPath: `clinicalNote.${key}`, value })) },
        { groupKind: 'investigation-batch', investigationKind: 'pathology', action: 'patch', operations: [{
          kind: 'upsert-row', fieldPath: 'investigation.items', rowId: 'path-1',
          value: { serviceId: 'pathology-breast-slide-consultation', purpose: '切片会诊复核', sourceProcedureReference: 'urn:uuid:procedure-0' },
        }] },
      ],
    } })
    expect(edited.status, await edited.clone().text()).toBe(200)
    const { groups, rev } = editClinicalChangesetResponseSchema.parse(await edited.json()).data.changeset
    const pathology = groups.find(g => g.investigationKind === 'pathology')!
    const note = groups.find(g => g.groupKind === 'clinical-note')!
    await full.runtime.close()
    harnesses.pop()
    const { runtime } = await createHarness('m1-outpatient', full.directory)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const action = (name: string, input: unknown) => postJson(runtime, doctor, base + name, { input })
    const selection = { ...subject, expectedRev: rev, selectedGroupIds: [pathology.groupId] }
    await expectDemoProfileBlocked(await action('preview-sign', selection), 'pathology-consultation')
    await expectDemoProfileBlocked(await action('sign', { ...selection, previewDigest: 'a'.repeat(64) }), 'pathology-consultation')
    await expectDemoProfileBlocked(await action('recover', {
      ...subject, groupId: pathology.groupId, expectedGroupStatus: pathology.status, action: 'retry-original-key',
    }), 'pathology-consultation')
    const allowed = { ...selection, selectedGroupIds: [note.groupId] }
    const preview = previewClinicalChangesetSignResponseSchema.parse(await (await action('preview-sign', allowed)).json())
    expect(preview.canSign, JSON.stringify(preview)).toBe(true)
    const signed = await action('sign', { ...allowed, previewDigest: preview.payloadDigest })
    expect(signed.status, await signed.clone().text()).toBe(200)
    const result = signClinicalChangesetResponseSchema.parse(await signed.json()).data
    expect(result.outcome).toBe('committed')
    expect(result.changeset.groups.find(g => g.groupId === pathology.groupId)).toEqual(pathology)
    expect(runtime.database.driver.prepare('SELECT * FROM pathology_request_state').all()).toEqual([])
    expect(runtime.database.driver.prepare('SELECT * FROM pathology_request_detail').all()).toEqual([])
  })

  it('m1-outpatient 统一关闭 7 项非首期能力并返回明确领域错误，同时保留门诊主链路、预问诊、单包与检查闭环核心', async () => {
    const { runtime } = await createHarness('m1-outpatient')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const adminSession = await readSession(runtime, adminCookie)

    // 1. 会话透出 demoProfile 并隐藏随访护士与全部 4 个住院岗位
    expect(adminSession.demoProfile).toBe('m1-outpatient')
    const availableRoleCodes = adminSession.availableRoles.map(role => role.code)
    expect(availableRoleCodes).not.toContain('followup-nurse')
    for (const inpatientRole of INPATIENT_ROLE_CODES) {
      expect(availableRoleCodes).not.toContain(inpatientRole)
    }
    expect(availableRoleCodes).toContain('outpatient-doctor')

    // 切岗到被关闭岗位返回 403 DEMO_PROFILE_CAPABILITY_DISABLED
    const followupRoleId = findPractitionerRoleId(runtime, 'followup-nurse')
    const inpatientDoctorRoleId = findPractitionerRoleId(runtime, 'inpatient-doctor')
    await expectDemoProfileBlocked(
      await postJson(runtime, adminCookie, '/api/auth/role', { practitionerRoleId: followupRoleId }),
      'followup-nurse',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, adminCookie, '/api/auth/role', { practitionerRoleId: inpatientDoctorRoleId }),
      'inpatient',
    )

    // 2. 门诊主链路照常可用（建档 -> 挂号 -> 分诊 -> 接诊）
    const visit = await openOutpatientVisit(runtime)

    // 3. 照护计划写入口（clinical-changesets subjectKind: 'care-plan'）被明确拒绝
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/clinical-changesets/actions/edit', {
        input: {
          subjectKind: 'care-plan',
          subjectId: 'plan-demo-1',
          expectedRev: 0,
          edits: [{
            groupKind: 'longitudinal-action',
            action: 'discard-group',
          }],
        },
      }),
      'care-plan',
    )

    // 4. 随访工作项写入口（claim / record-contact / escalate / resolve）被明确拒绝
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/longitudinal/work-items/wi-1/claim', { input: {} }),
      'followup-work-items',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/longitudinal/work-items/wi-1/record-contact', { input: {} }),
      'followup-work-items',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/longitudinal/work-items/wi-1/escalate', { input: {} }),
      'followup-work-items',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/longitudinal/work-items/wi-1/resolve', { input: {} }),
      'followup-work-items',
    )

    // 5. 患者随访与结果页：入口签发、API、静态页均关闭；但预问诊入口与 /p/previsit 保留可用
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/identity/patient-channel/entries', {
        input: { scopeKind: 'followup', scopeId: 'wi-1' },
      }),
      'patient-followup-and-results',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/identity/patient-channel/entries', {
        input: { scopeKind: 'result', scopeId: 'closure-1' },
      }),
      'patient-followup-and-results',
    )
    await expectDemoProfileBlocked(
      await runtime.app.request('/api/patient-channel/followup'),
      'patient-followup-and-results',
    )
    await expectDemoProfileBlocked(
      await runtime.app.request('/api/patient-channel/results'),
      'patient-followup-and-results',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/patient-channel/consent/opt-out', {}),
      'patient-followup-and-results',
    )
    expect((await runtime.app.request('/p/followup')).status).toBe(404)
    expect((await runtime.app.request('/p/results')).status).toBe(404)
    expect((await runtime.app.request('/p/previsit')).status).toBe(200)

    // 6. 长期入组与多包操作：绑定写入口拒绝；单包启用可用，同时启用第二个包被拒绝
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, `/api/his/v1/patients/${visit.patientId}/disease-pack-bindings/confirm`, { input: {} }),
      'longitudinal-enrollment-and-multi-pack',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, `/api/his/v1/patients/${visit.patientId}/disease-pack-bindings/exit`, { input: {} }),
      'longitudinal-enrollment-and-multi-pack',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, `/api/his/v1/patients/${visit.patientId}/disease-pack-bindings/adopt`, { input: {} }),
      'longitudinal-enrollment-and-multi-pack',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, `/api/his/v1/patients/${visit.patientId}/disease-pack-bindings/disable`, { input: {} }),
      'longitudinal-enrollment-and-multi-pack',
    )

    const packsRes = await runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs`, {
      headers: { cookie: visit.doctorCookie },
    })
    expect(packsRes.status, await packsRes.clone().text()).toBe(200)
    const packsBundle = diseasePackRuntimeBundleSchema.parse(await packsRes.json())
    const activeEntries = packsBundle.packs.filter(pack => pack.status === 'active')
    const fullEntries = activeEntries.filter(pack => pack.packType === 'full')
    const firstPack = fullEntries.find(pack => pack.activationStatus !== 'active') ?? fullEntries[0]
    expect(firstPack).toBeDefined()

    // 普通号仅有其他包命中规则，未建立采用绑定。
    expect(packsBundle.packs.some(pack => pack.bindingStatus === 'adopted')).toBe(false)
    const other = fullEntries.find(pack => pack.packId !== firstPack!.packId)!
    expect(other).toBeDefined()
    const evaluate = diseasePack.evaluatePackActivation
    const rule = vi.spyOn(diseasePack, 'evaluatePackActivation').mockImplementation((pack, ledger, options) => {
      const result = evaluate(pack, ledger, options)
      return pack.pack.manifest.id !== other.packId ? result : {
        ...result, active: true, activationStatus: 'active', activationReason: 'trigger-matched',
      }
    })
    try {
      const response = await runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs`, {
        headers: { cookie: visit.doctorCookie },
      })
      const matched = diseasePackRuntimeBundleSchema.parse(await response.json()).packs.find(pack => pack.packId === other.packId)
      expect(matched).toMatchObject({ activationStatus: 'active', activationReason: 'trigger-matched',
        outpatientSelection: { state: 'candidate', actions: ['enable', 'ignore'], forAdvice: false } })
      expect(matched?.bindingStatus).toBeUndefined()
      const enableFirst = await postJson(
        runtime,
        visit.doctorCookie,
        `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/${firstPack!.packId}/toggle`,
        { expectedVersion: firstPack!.manualOverrideVersion, overrideMode: 'enabled' },
      )
      expect(enableFirst.status, await enableFirst.clone().text()).toBe(200)
    } finally {
      rule.mockRestore()
    }
    const afterFirstRes = await runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs`, {
      headers: { cookie: visit.doctorCookie },
    })
    const afterFirst = diseasePackRuntimeBundleSchema.parse(await afterFirstRes.json())
    const activePack = afterFirst.packs.find(pack => pack.bindingStatus === 'adopted' && pack.activationStatus === 'active' && pack.packType === 'full')
    const secondPack = afterFirst.packs.find(pack => pack.status === 'active' && pack.packType === 'full' && pack.packId !== activePack?.packId)
    const recognitionPack = afterFirst.packs.find(pack => pack.status === 'active' && pack.packType === 'recognition')
    expect(activePack).toBeDefined()
    expect(secondPack).toBeDefined()
    expect(recognitionPack).toBeDefined()

    // 在已有激活完整管理包时尝试同时启用第二个完整管理包被拒
    await expectDemoProfileBlocked(
      await postJson(
        runtime,
        visit.doctorCookie,
        `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/${secondPack!.packId}/toggle`,
        { expectedVersion: secondPack!.manualOverrideVersion, overrideMode: 'enabled' },
      ),
      'longitudinal-enrollment-and-multi-pack',
    )

    const toggle = (packId: string, input: object) => postJson(runtime, visit.doctorCookie,
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/${packId}/toggle`, input)
    const readPacks = async () => diseasePackRuntimeBundleSchema.parse(await (await runtime.app.request(
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs`, { headers: { cookie: visit.doctorCookie } },
    )).json()).packs
    expect(activePack!.outpatientSelection).toMatchObject({ state: 'adopted', actions: ['disable'], forAdvice: true })
    expect(secondPack!.outpatientSelection?.actions).toContain('replace')
    expect(recognitionPack!.outpatientSelection?.actions).not.toContain('replace')

    // 识别型专病包（packType: recognition）不受单管理包名额拦截：停用 -> 恢复自动立即回到 active，且可与主包共存采用且不抢占 forAdvice
    const recRule = vi.spyOn(diseasePack, 'evaluatePackActivation').mockImplementation((pack, ledger, options) => {
      const result = evaluate(pack, ledger, options)
      if (pack.pack.manifest.id !== recognitionPack!.packId || options?.manualOverride === 'disabled') return result
      return { ...result, active: true, activationStatus: 'active', activationReason: 'trigger-matched' }
    })
    try {
      const recDisabled = await toggle(recognitionPack!.packId, { expectedVersion: recognitionPack!.manualOverrideVersion, overrideMode: 'disabled' })
      expect(recDisabled.status, await recDisabled.clone().text()).toBe(200)
      expect((await recDisabled.json()).data).toMatchObject({ activationStatus: 'inactive', bindingStatus: 'disabled', manualOverrideVersion: 1 })

      const recRestored = await toggle(recognitionPack!.packId, { expectedVersion: 1, overrideMode: 'auto' })
      expect(recRestored.status, await recRestored.clone().text()).toBe(200)
      expect((await recRestored.json()).data).toMatchObject({ activationStatus: 'active', bindingStatus: 'suggested', manualOverrideVersion: 2 })

      const recAdopted = await toggle(recognitionPack!.packId, { expectedVersion: 2, overrideMode: 'enabled' })
      expect(recAdopted.status, await recAdopted.clone().text()).toBe(200)
      expect((await recAdopted.json()).data).toMatchObject({ activationStatus: 'active', bindingStatus: 'adopted', manualOverrideVersion: 3 })

      const alongside = await readPacks()
      expect(alongside.find(row => row.packId === activePack!.packId)?.outpatientSelection).toMatchObject({ state: 'adopted', forAdvice: true })
      expect(alongside.find(row => row.packId === recognitionPack!.packId)?.outpatientSelection).toMatchObject({ state: 'adopted', forAdvice: false })

      // 恢复识别包为停用，继续验证两个完整管理包之间的原子更换
      const recCleaned = await toggle(recognitionPack!.packId, { expectedVersion: 3, overrideMode: 'disabled' })
      expect(recCleaned.status, await recCleaned.clone().text()).toBe(200)
    } finally {
      recRule.mockRestore()
    }
    const repeat = await toggle(activePack!.packId, { expectedVersion: 0, overrideMode: 'enabled' })
    expect(repeat.status).toBe(200)
    expect(await repeat.json()).toMatchObject({ effects: [], data: { manualOverrideVersion: activePack!.manualOverrideVersion } })
    const replace = { packId: activePack!.packId, expectedVersion: activePack!.manualOverrideVersion }
    const change = { expectedVersion: secondPack!.manualOverrideVersion, overrideMode: 'enabled', replace }
    expect((await toggle(secondPack!.packId, { ...change, expectedVersion: change.expectedVersion + 1 })).status).toBe(409)
    expect((await readPacks()).filter(row => row.bindingStatus === 'adopted')).toEqual([activePack])
    const swapped = await toggle(secondPack!.packId, change)
    expect(swapped.status, await swapped.clone().text()).toBe(200)
    expect((await readPacks()).filter(row => row.bindingStatus === 'adopted').map(row => row.packId)).toEqual([secondPack!.packId])
    expect((await toggle(secondPack!.packId, { expectedVersion: change.expectedVersion + 1, overrideMode: 'disabled' })).status).toBe(200)
    expect((await toggle(secondPack!.packId, { expectedVersion: change.expectedVersion + 2, overrideMode: 'enabled' })).status).toBe(200)

    // 7. 病理会诊写入口（直连与 changeset）被明确拒绝
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, `/api/his/v1/encounters/${visit.encounterId}/pathology-request/draft`, { input: {} }, 'PUT'),
      'pathology-consultation',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, `/api/his/v1/encounters/${visit.encounterId}/pathology-request/actions/issue`, { input: {} }),
      'pathology-consultation',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/clinical-changesets/actions/edit', {
        input: {
          subjectKind: 'outpatient',
          subjectId: visit.caseId,
          expectedRev: 0,
          edits: [{
            groupKind: 'investigation-batch',
            investigationKind: 'pathology',
            action: 'discard-group',
          }],
        },
      }),
      'pathology-consultation',
    )

    // 8. 住院写入口（转介、启动住院就诊、监护三写路由、inpatient changeset）被明确拒绝；读路由受岗位拦截不越权暴露
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/inpatient/referrals', { input: {} }),
      'inpatient',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/inpatient/admissions/admission-1/monitoring/fluid-io', { input: {} }),
      'inpatient',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/inpatient/admissions/admission-1/monitoring/glucose', { input: {} }),
      'inpatient',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/inpatient/admissions/admission-1/monitoring/daily-care', { input: {} }),
      'inpatient',
    )
    expect((await runtime.app.request('/api/his/v1/inpatient/ward-monitoring', {
      headers: { cookie: visit.doctorCookie },
    })).status).toBe(403)
    expect((await runtime.app.request('/api/his/v1/inpatient/admissions/admission-1/monitoring', {
      headers: { cookie: visit.doctorCookie },
    })).status).toBe(403)
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.registrarCookie, '/api/his/v1/synthetic-cases/case-1/actions/start-inpatient-visit', { input: {} }),
      'inpatient',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, adminCookie, '/api/sim/v1/synthetic-cases/inpatient-monitoring-demo/prepare', {
        input: { expectedEpoch: 'epoch-1' },
      }),
      'inpatient',
    )
    await expectDemoProfileBlocked(
      await postJson(runtime, visit.doctorCookie, '/api/his/v1/clinical-changesets/actions/edit', {
        input: {
          subjectKind: 'inpatient',
          subjectId: 'admission-1',
          expectedRev: 0,
          edits: [{
            groupKind: 'inpatient-order',
            action: 'discard-group',
          }],
        },
      }),
      'inpatient',
    )

    // 9. 保留能力验证：检查闭环核心读取、业务时钟读取照常工作
    const closuresRes = await runtime.app.request('/api/his/v1/longitudinal/closures', {
      headers: { cookie: visit.doctorCookie },
    })
    expect(closuresRes.status, await closuresRes.clone().text()).toBe(200)

    const clockRes = await runtime.app.request('/api/his/v1/workspace/clock', {
      headers: { cookie: adminCookie },
    })
    expect(clockRes.status, await clockRes.clone().text()).toBe(200)
  })

  it('full-hospital 完整医院配置保留全部 7 项能力：岗位、患者端页面与写入口均不被演示配置拦截', async () => {
    const { runtime } = await createHarness('full-hospital')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const adminSession = await readSession(runtime, adminCookie)

    expect(adminSession.demoProfile).toBe('full-hospital')
    const availableRoleCodes = adminSession.availableRoles.map(role => role.code)
    expect(availableRoleCodes).toContain('followup-nurse')
    for (const inpatientRole of INPATIENT_ROLE_CODES) {
      expect(availableRoleCodes).toContain(inpatientRole)
    }

    // 切岗到随访护士与住院医生均成功
    const followupRole = adminSession.availableRoles.find(role => role.code === 'followup-nurse')!
    const inpatientDoctorRole = adminSession.availableRoles.find(role => role.code === 'inpatient-doctor')!
    const switchFollowup = await postJson(runtime, adminCookie, '/api/auth/role', { practitionerRoleId: followupRole.id })
    expect(switchFollowup.status, await switchFollowup.clone().text()).toBe(200)
    const switchInpatient = await postJson(runtime, adminCookie, '/api/auth/role', { practitionerRoleId: inpatientDoctorRole.id })
    expect(switchInpatient.status, await switchInpatient.clone().text()).toBe(200)

    // 患者端 /p/previsit、/p/followup、/p/results 全部可达
    expect((await runtime.app.request('/p/previsit')).status).toBe(200)
    expect((await runtime.app.request('/p/followup')).status).toBe(200)
    expect((await runtime.app.request('/p/results')).status).toBe(200)

    // 门诊就诊下多包同时启用不被演示配置拦截
    const visit = await openOutpatientVisit(runtime)
    const packsRes = await runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs`, {
      headers: { cookie: visit.doctorCookie },
    })
    expect(packsRes.status).toBe(200)
    const packsBundle = diseasePackRuntimeBundleSchema.parse(await packsRes.json())
    const activeCandidates = packsBundle.packs.filter(pack => pack.status === 'active')
    expect(activeCandidates.length).toBeGreaterThanOrEqual(2)
    for (const candidate of activeCandidates.slice(0, 2)) {
      if (candidate.activationStatus === 'active') continue
      const toggleRes = await postJson(
        runtime,
        visit.doctorCookie,
        `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/${candidate.packId}/toggle`,
        { expectedVersion: candidate.manualOverrideVersion, overrideMode: 'enabled' },
      )
      expect(toggleRes.status, await toggleRes.clone().text()).toBe(200)
    }

    // 病理会诊、住院、随访工作项入口不会返回 DEMO_PROFILE_CAPABILITY_DISABLED（按正常校验/业务规则响应）
    const pathologyRes = await postJson(
      runtime,
      visit.doctorCookie,
      `/api/his/v1/encounters/${visit.encounterId}/pathology-request/draft`,
      { input: {} },
      'PUT',
    )
    expect(pathologyRes.status).not.toBe(403)

    const inpatientRes = await postJson(runtime, visit.doctorCookie, '/api/his/v1/inpatient/referrals', { input: {} })
    expect(inpatientRes.status).not.toBe(403)

    const wardMonRes = await runtime.app.request('/api/his/v1/inpatient/ward-monitoring', {
      headers: { cookie: adminCookie },
    })
    expect(wardMonRes.status, await wardMonRes.clone().text()).toBe(200)
  })
})
