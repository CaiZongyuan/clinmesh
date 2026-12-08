import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { guidelineTopicBundleSchema } from '@clinmesh/contracts/guideline-topics'
import {
  apiErrorSchema,
  caseLaboratoryCatalogSearchSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  issuePrescriptionResponseSchema,
  prescriptionDraftResponseSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { inpatientListSchema } from '@clinmesh/contracts/inpatient'
import { inpatientAngiographyReportsSchema } from '@clinmesh/contracts/inpatient-angiography'
import { inpatientSurgeryCatalogSchema, inpatientSurgeryResponseSchema, inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import {
  previewDemoResetResponseSchema,
  previewDemoStatusResponseSchema,
} from '@clinmesh/contracts/scenario'
import { afterEach, describe, expect, it } from 'vitest'
import { previewChiefPhysicianAccount } from '../src/modules/identity/index.ts'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

describe('Slice 2 (#672): Preview 开箱即用 4 个专病演示剧本与一键重置', () => {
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

  const createRuntime = async (previewMode: boolean) => {
    const dir = await mkdtemp(join(tmpdir(), `clinmesh-preview-s2-${previewMode ? 'on' : 'off'}-`))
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

  const selectRole = async (
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    cookie: string,
    practitionerRoleId: string,
  ) => {
    const res = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost' },
      body: JSON.stringify({ practitionerRoleId }),
    })
    expect(res.status).toBe(200)
  }

  it('非 Preview 模式下 /api/sim/v1/preview/* 返回 403 且不自动灌入任何演示病例', async () => {
    const { password, runtime } = await createRuntime(false)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    const statusRes = await runtime.app.request('/api/sim/v1/preview/status', {
      headers: { cookie: adminCookie },
    })
    expect(statusRes.status).toBe(403)
    expect(apiErrorSchema.parse(await statusRes.json()).error.code).toBe('PREVIEW_MODE_DISABLED')

    const resetRes = await runtime.app.request('/api/sim/v1/preview/reset', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
    })
    expect(resetRes.status).toBe(403)
    expect(apiErrorSchema.parse(await resetRes.json()).error.code).toBe('PREVIEW_MODE_DISABLED')

    const queue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: doctorCookie } })).json(),
    )
    expect(queue.total).toBe(0)
  })

  it('Preview 启动即就绪 4 个专病演示剧本，核心临床红线/警示/早筛闭环真实生效，且支持顶栏一键重置', async () => {
    const { password, runtime } = await createRuntime(true)
    const linhaiCookie = await signIn(runtime, previewChiefPhysicianAccount.email, password)

    const status = previewDemoStatusResponseSchema.parse(
      await (await runtime.app.request('/api/sim/v1/preview/status', { headers: { cookie: linhaiCookie } })).json(),
    )
    expect(status.bootstrapped).toBe(true)
    expect(status.cases).toHaveLength(4)

    // 1. 心血管内科门诊：见陈志远（含预置问诊）与周明远（含 FH 早筛与多年度外院血脂），不见内分泌科王淑芬
    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-cardio-opd')
    const cardioQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: linhaiCookie } })).json(),
    )
    expect(cardioQueue.items.map(item => item.patient.name)).toEqual(expect.arrayContaining(['陈志远', '周明远']))
    expect(cardioQueue.items.map(item => item.patient.name)).not.toContain('王淑芬')

    const chenItem = cardioQueue.items.find(item => item.patient.name === '陈志远')!
    const chenDetail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${chenItem.caseId}`, { headers: { cookie: linhaiCookie } })).json(),
    )
    expect(chenDetail.consultation?.turns.length).toBeGreaterThanOrEqual(4)
    const chenTopics = guidelineTopicBundleSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${chenItem.caseId}/guideline-topics`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    expect(chenTopics.items.length).toBeGreaterThan(0)

    const zhouMingyuanItem = cardioQueue.items.find(item => item.patient.name === '周明远')!
    const zhouPacks = diseasePackRuntimeBundleSchema.parse(
      await (await runtime.app.request(`/api/his/v1/outpatient/cases/${zhouMingyuanItem.caseId}/disease-packs`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    expect(zhouPacks.packs.some(pack => pack.activationStatus === 'active' && pack.packType === 'recognition')).toBe(true)

    // 2. 内分泌科门诊：见王淑芬（已签 12 字段病历、已确诊且已签收肌酐检验 eGFR < 30），开二甲双胍命中 L1 硬红线 409，改开甘精胰岛素通过
    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-endo-opd')
    const endoQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: linhaiCookie } })).json(),
    )
    expect(endoQueue.items.map(item => item.patient.name)).toEqual(['王淑芬'])

    const wangItem = endoQueue.items[0]!
    const wangDetail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${wangItem.caseId}`, { headers: { cookie: linhaiCookie } })).json(),
    )
    expect(wangDetail.clinicalDocument?.signed).not.toBeNull()
    expect(wangDetail.diagnosis?.confirmation).toBeDefined()
    expect(wangDetail.laboratoryRequests?.requests.some(req => req.report?.acknowledgement !== undefined)).toBe(true)

    // 尝试保存二甲双胍草稿并签发 -> 触发 Layer-1 肾功能硬红线拦截（409 CLINICAL_QUALITY_RED_LINE）
    const metforminDraftRes = await runtime.app.request(
      `/api/his/v1/encounters/${wangDetail.encounter.id}/prescription/draft`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: linhaiCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${wangDetail.encounter.id}`]: wangDetail.encounter.versionId },
          input: {
            expectedDraftVersion: wangDetail.medicationConclusion?.draftVersion ?? 0,
            items: [{
              catalogItemId: 'medication-metformin',
              courseDays: 14,
              doseText: '0.5 g',
              frequencyCode: 'BID',
              quantity: 1,
              routeCode: 'PO',
            }],
          },
        }),
      },
    )
    expect(metforminDraftRes.status).toBe(200)
    const metforminDraft = prescriptionDraftResponseSchema.parse(await metforminDraftRes.json()).data

    const afterMetforminDraft = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${wangItem.caseId}`, { headers: { cookie: linhaiCookie } })).json(),
    )
    const redLineRes = await runtime.app.request(
      `/api/his/v1/encounters/${wangDetail.encounter.id}/prescription/actions/issue`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: linhaiCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${wangDetail.encounter.id}`]: afterMetforminDraft.encounter.versionId },
          input: { expectedDraftVersion: metforminDraft.draftVersion },
        }),
      },
    )
    expect(redLineRes.status).toBe(409)
    expect(apiErrorSchema.parse(await redLineRes.json()).error.code).toBe('CLINICAL_QUALITY_RED_LINE')

    // 改开甘精胰岛素（cn-renhe-preview 医院包安全替代药）-> 签发成功
    const insulinDraftRes = await runtime.app.request(
      `/api/his/v1/encounters/${wangDetail.encounter.id}/prescription/draft`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: linhaiCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${wangDetail.encounter.id}`]: afterMetforminDraft.encounter.versionId },
          input: {
            expectedDraftVersion: metforminDraft.draftVersion,
            items: [{
              catalogItemId: 'medication-insulin-glargine',
              courseDays: 30,
              doseText: '10 IU',
              frequencyCode: 'QD',
              quantity: 1,
              routeCode: 'IH',
            }],
          },
        }),
      },
    )
    expect(insulinDraftRes.status).toBe(200)
    const insulinDraft = prescriptionDraftResponseSchema.parse(await insulinDraftRes.json()).data
    const afterInsulinDraft = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${wangItem.caseId}`, { headers: { cookie: linhaiCookie } })).json(),
    )
    const insulinIssueRes = await runtime.app.request(
      `/api/his/v1/encounters/${wangDetail.encounter.id}/prescription/actions/issue`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: linhaiCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${wangDetail.encounter.id}`]: afterInsulinDraft.encounter.versionId },
          input: { expectedDraftVersion: insulinDraft.draftVersion },
        }),
      },
    )
    expect(insulinIssueRes.status).toBe(200)
    issuePrescriptionResponseSchema.parse(await insulinIssueRes.json())

    // 3. 心内一病区：见周秀兰已处于 standby-pci 且 FFR = 0.86 已回报；直接转 PCI 触发 L2 非缺血警示 409，带审计覆盖后通过
    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-cardio-ward')
    const admissions = inpatientListSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/admissions', { headers: { cookie: linhaiCookie } })).json(),
    )
    const zhouAdmission = admissions.items.find(item => item.patientName === '周秀兰')!
    expect(zhouAdmission).toBeTruthy()

    const surgeries = inpatientSurgerySchema.parse(
      await (await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhouAdmission.id}/surgeries`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    const standbyReq = surgeries.requests.find(item => item.status === 'standby-pci')!
    expect(standbyReq).toBeTruthy()

    const angioReports = inpatientAngiographyReportsSchema.parse(
      await (await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhouAdmission.id}/angiography-reports`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    expect(angioReports.reports.some(report => (
      report.status === 'final' && report.vessels.some(v => v.ffr !== undefined && v.ffr !== null && v.ffr > 0.8)
    ))).toBe(true)

    const surgeryCatalog = inpatientSurgeryCatalogSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/surgery-catalog', { headers: { cookie: linhaiCookie } })).json(),
    )
    const pciProc = surgeryCatalog.procedures.find(item => item.coding.code === '36.0700')!
    const convertBlockedRes = await runtime.app.request(
      `/api/his/v1/inpatient/admissions/${zhouAdmission.id}/surgeries/convert-to-pci`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: linhaiCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          input: {
            catalogVersion: pciProc.version,
            expectedRequestVersion: standbyReq.version,
            note: '演示临界病变尝试直接转 PCI',
            procedureId: pciProc.id,
            requestId: standbyReq.id,
          },
        }),
      },
    )
    expect(convertBlockedRes.status).toBe(409)
    const blockedBody = apiErrorSchema.parse(await convertBlockedRes.json())
    expect(blockedBody.error.code).toBe('CLINICAL_QUALITY_ALERT')
    const alertCodes = (blockedBody.error.clinicalQuality?.alerts ?? []).map(a => a.code)
    expect(alertCodes.length).toBeGreaterThan(0)

    const convertOverrideRes = await runtime.app.request(
      `/api/his/v1/inpatient/admissions/${zhouAdmission.id}/surgeries/convert-to-pci`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: linhaiCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          input: {
            catalogVersion: pciProc.version,
            clinicalOverride: {
              acknowledgedAlerts: alertCodes,
              note: '结合反复心绞痛症状及腔内影像特征经心内团队讨论后决定行 PCI。',
              reasonCode: 'clinical-judgement',
            },
            expectedRequestVersion: standbyReq.version,
            note: '带审计覆盖说明同台转 PCI',
            procedureId: pciProc.id,
            requestId: standbyReq.id,
          },
        }),
      },
    )
    expect(convertOverrideRes.status).toBe(200)
    inpatientSurgeryResponseSchema.parse(await convertOverrideRes.json())

    // 4. 非授权角色禁止重置演示；林海一键重置演示进入新世代并完整恢复 4 个剧本
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const forbiddenReset = await runtime.app.request('/api/sim/v1/preview/reset', {
      method: 'POST',
      headers: {
        cookie: cashierCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
    })
    expect(forbiddenReset.status).toBe(403)
    expect(apiErrorSchema.parse(await forbiddenReset.json()).error.code).toBe('PREVIEW_RESET_FORBIDDEN')

    const resetKey = randomUUID()
    const resetRes = await runtime.app.request('/api/sim/v1/preview/reset', {
      method: 'POST',
      headers: {
        cookie: linhaiCookie,
        'idempotency-key': resetKey,
        origin: 'http://localhost',
      },
    })
    expect(resetRes.status).toBe(200)
    const resetBody = previewDemoResetResponseSchema.parse(await resetRes.json())
    expect(resetBody.epoch).not.toBe(status.epoch)
    expect(resetBody.cases).toHaveLength(4)

    // 重置后原周秀兰恢复为干净的 standby-pci 初始状态
    const admissionsAfterReset = inpatientListSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/admissions', { headers: { cookie: linhaiCookie } })).json(),
    )
    const zhouAfterReset = admissionsAfterReset.items.find(item => item.patientName === '周秀兰')!
    const surgeriesAfterReset = inpatientSurgerySchema.parse(
      await (await runtime.app.request(`/api/his/v1/inpatient/admissions/${zhouAfterReset.id}/surgeries`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    expect(surgeriesAfterReset.requests.some(item => item.status === 'standby-pci')).toBe(true)
  }, 45_000)

  it('已有非 Preview 本地库（已推进至 epoch-2）开启 Preview 重启时自动切换至新 Preview 世代并保留二次重启幂等性', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-preview-existing-db-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'clinmesh.sqlite')
    const password = `Test-${randomUUID()}-Aa1!`

    // 1. 先以默认非 Preview 模式建库并推进至 epoch-2（模拟本机已使用过的 .data/clinmesh.sqlite）
    const nonPreviewRuntime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: dbPath,
      demoPassword: password,
      migrationMode: 'apply',
      previewMode: false,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(nonPreviewRuntime)
    const adminCookie = await signIn(nonPreviewRuntime, 'admin@demo.clinmesh.local', password)
    const adminCtx = sessionContextSchema.parse(
      await (await nonPreviewRuntime.app.request('/api/auth/context', { headers: { cookie: adminCookie } })).json(),
    )
    const advanceRes = await nonPreviewRuntime.app.request(
      `/api/sim/v1/scenario-runs/${adminCtx.actor.scenarioRunId}/actions/reset`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify({ clearPatientLibrary: false }),
      },
    )
    expect(advanceRes.status).toBe(200)
    await nonPreviewRuntime.close()
    runtimes.pop()

    // 2. 在同一本地库上以 previewMode: true + migrationMode: 'verify' 启动（复现 pnpm dev:server:fast）
    const previewRuntime1 = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: dbPath,
      demoPassword: password,
      migrationMode: 'verify',
      previewMode: true,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(previewRuntime1)

    const linhaiCookie1 = await signIn(previewRuntime1, previewChiefPhysicianAccount.email, password)
    const ctx1 = sessionContextSchema.parse(
      await (await previewRuntime1.app.request('/api/auth/context', { headers: { cookie: linhaiCookie1 } })).json(),
    )
    expect(ctx1.previewMode).toBe(true)
    expect(ctx1.availableRoles.some(r => r.id === 'practitioner-role-preview-cardio-opd')).toBe(true)
    expect(ctx1.availableRoles.some(r => r.id === 'practitioner-role-preview-endo-opd')).toBe(true)
    expect(ctx1.availableRoles.some(r => r.id === 'practitioner-role-preview-cardio-ward')).toBe(true)
    const upgradedEpoch = ctx1.actor.epoch
    expect(upgradedEpoch).not.toBe('epoch-1')

    const status1 = previewDemoStatusResponseSchema.parse(
      await (await previewRuntime1.app.request('/api/sim/v1/preview/status', { headers: { cookie: linhaiCookie1 } })).json(),
    )
    expect(status1.bootstrapped).toBe(true)
    expect(status1.cases).toHaveLength(4)

    await previewRuntime1.close()
    runtimes.pop()

    // 3. 再次以 previewMode: true 重启同一本地库：保留已灌入的 Preview 世代，不重复推进新世代
    const previewRuntime2 = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: dbPath,
      demoPassword: password,
      migrationMode: 'verify',
      previewMode: true,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(previewRuntime2)

    const linhaiCookie2 = await signIn(previewRuntime2, previewChiefPhysicianAccount.email, password)
    const ctx2 = sessionContextSchema.parse(
      await (await previewRuntime2.app.request('/api/auth/context', { headers: { cookie: linhaiCookie2 } })).json(),
    )
    expect(ctx2.actor.epoch).toBe(upgradedEpoch)
    const status2 = previewDemoStatusResponseSchema.parse(
      await (await previewRuntime2.app.request('/api/sim/v1/preview/status', { headers: { cookie: linhaiCookie2 } })).json(),
    )
    expect(status2.bootstrapped).toBe(true)
  }, 60_000)

  it('管理员重置 Preview 演示时，老库存在同 pack.version 旧 source_hash 归档档案也不触发唯一约束 500 且能完整恢复 4 个剧本', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-preview-legacy-pack-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      previewMode: true,
      skipPreviewDemoBootstrap: true,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    // 模拟跨 #680 升级前的历史归档档案：旧版 batch_id 不带内容哈希、旧 profile_id/source_hash，但 source_patient_id 相同
    runtime.database.driver.prepare(`
      INSERT INTO synthetic_patient_profile (
        workspace_id, profile_id, batch_id, batch_name, source_patient_id,
        revision, display_name, mrn, identity_json, demographics_json,
        source_hash, raw_source_json, generation_json, provider_id, authoring_json,
        created_by_actor_id, created_at, updated_at, archived_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'workspace-demo',
      'synthetic-patient-profile-legacy-pre-680-hash0001',
      'clinmesh-cardiorenal-authored-case-pack:2026-11-19.r1',
      '心血管与肾脏专病合成病例包',
      'authored-cardio-nstemi-01',
      1,
      '陈志远',
      'CMSYNLEGACY001',
      JSON.stringify({
        address: '虚构测试地址 00000001 号',
        displayName: '陈志远',
        email: 'cmsynlegacy001@example.test',
        insuranceDisplay: '合成医疗保障',
        mrn: 'CMSYNLEGACY001',
        nationalId: '99000019680512001X',
        phone: '10000000001',
      }),
      JSON.stringify({ birthDate: '1968-05-12', gender: 'male' }),
      'a'.repeat(64),
      JSON.stringify({ entry: [], resourceType: 'Bundle', type: 'collection' }),
      'null',
      'clinmesh-authored',
      JSON.stringify({
        draftId: 'cardio-nstemi-chest-pain-v1',
        packageId: 'clinmesh-cardiorenal-authored-case-pack',
        packageVersion: '2026-11-19.r1',
      }),
      'actor-administrator',
      '2026-12-04T05:37:36.000Z',
      '2026-12-07T02:19:05.137Z',
      '2026-12-07T02:19:05.137Z',
    )

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    await selectRole(runtime, adminCookie, 'practitioner-role-administrator')
    const resetRes = await runtime.app.request('/api/sim/v1/preview/reset', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
    })
    expect(resetRes.status, await resetRes.clone().text()).toBe(200)
    const resetBody = previewDemoResetResponseSchema.parse(await resetRes.json())
    expect(resetBody.cases).toHaveLength(4)
  }, 60_000)

  it('无外部参考库时 Preview 自动发布胸痛/血脂/糖化核心检验目录，支持中文短词与 LOINC/WST 编码检索且重置后保留', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-preview-lab-baseline-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      previewMode: true,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    const linhaiCookie = await signIn(runtime, previewChiefPhysicianAccount.email, password)
    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-cardio-opd')

    const queue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: linhaiCookie } })).json(),
    )
    const chen = queue.items.find(item => item.patient.name === '陈志远')!
    expect(chen).toBeTruthy()

    const searchLab = async (query?: string) => {
      const qs = query ? `&query=${encodeURIComponent(query)}` : ''
      const res = await runtime.app.request(
        `/api/his/v1/doctor/cases/${chen.caseId}/reference-catalogs/laboratory?page=1&pageSize=50${qs}`,
        { headers: { cookie: linhaiCookie } },
      )
      expect(res.status).toBe(200)
      return caseLaboratoryCatalogSearchSchema.parse(await res.json())
    }

    // 空查询覆盖胸痛/冠心病/FH/糖尿病核心可开立检验
    const full = await searchLab()
    const codes = new Set(full.items.map(item => item.referenceConcept.code))
    expect(codes.has('2100404B')).toBe(true) // 高敏心肌肌钙蛋白I
    expect(codes.has('0501703A')).toBe(true) // D-二聚体
    expect(codes.has('2000404A')).toBe(true) // 低密度脂蛋白胆固醇 (LDL-C)
    expect(codes.has('2000104A')).toBe(true) // 总胆固醇
    expect(codes.has('1100301A')).toBe(true) // 糖化血红蛋白
    expect(codes.has('1700404A')).toBe(true) // 血清肌酐

    // 支持短词、WS/T 886 编码、LOINC 替代编码检索
    expect((await searchLab('肌钙蛋白')).items.some(i => i.referenceConcept.code === '2100404B')).toBe(true)
    expect((await searchLab('89579-7')).items.some(i => i.referenceConcept.code === '2100404B')).toBe(true)
    expect((await searchLab('13457-7')).items.some(i => i.referenceConcept.code === '2000404A')).toBe(true)
    expect((await searchLab('D-二聚体')).items.some(i => i.referenceConcept.code === '0501703A')).toBe(true)
    expect((await searchLab('肌酐')).items.length).toBeGreaterThan(0)

    // 重置演示后核心检验目录完整保留到新世代
    const resetRes = await runtime.app.request('/api/sim/v1/preview/reset', {
      method: 'POST',
      headers: {
        cookie: linhaiCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
    })
    expect(resetRes.status).toBe(200)
    const afterQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: linhaiCookie } })).json(),
    )
    const chenAfter = afterQueue.items.find(item => item.patient.name === '陈志远')!
    const afterRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${chenAfter.caseId}/reference-catalogs/laboratory?page=1&pageSize=50`,
      { headers: { cookie: linhaiCookie } },
    )
    const afterFull = caseLaboratoryCatalogSearchSchema.parse(await afterRes.json())
    const afterCodes = new Set(afterFull.items.map(item => item.referenceConcept.code))
    expect(afterCodes.has('2100404B')).toBe(true)
    expect(afterCodes.has('2000404A')).toBe(true)
    expect(afterCodes.has('0501703A')).toBe(true)
  }, 60_000)
})
