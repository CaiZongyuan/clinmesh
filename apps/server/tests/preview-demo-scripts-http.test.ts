import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  triageQueueSchema,
} from '@clinmesh/contracts/his'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { inpatientListSchema, inpatientReferralResponseSchema } from '@clinmesh/contracts/inpatient'
import { inpatientAngiographyReportsSchema } from '@clinmesh/contracts/inpatient-angiography'
import { inpatientSurgeryCatalogSchema, inpatientSurgeryResponseSchema, inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import {
  previewDemoResetResponseSchema,
  previewDemoStatusResponseSchema,
} from '@clinmesh/contracts/scenario'
import { afterEach, describe, expect, it } from 'vitest'
import { previewChiefPhysicianAccount } from '../src/modules/identity/index.ts'
import { runReferenceDatabaseCli } from '../src/reference-database-cli.ts'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import { commandHeaders } from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

describe('Slice 2 (#672): Preview 开箱即用 5 个演示剧本与一键重置', () => {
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

  it('Preview 启动即就绪 5 个演示剧本，核心临床红线/警示/早筛闭环真实生效，且支持顶栏一键重置', async () => {
    const { password, runtime } = await createRuntime(true)
    const linhaiCookie = await signIn(runtime, previewChiefPhysicianAccount.email, password)

    const status = previewDemoStatusResponseSchema.parse(
      await (await runtime.app.request('/api/sim/v1/preview/status', { headers: { cookie: linhaiCookie } })).json(),
    )
    expect(status.bootstrapped).toBe(true)
    expect(status.cases).toHaveLength(5)

    // 1. 心血管内科门诊：见陈志远（干净问诊起步，仅首条患者开场白、空白病历）与周明远（含 FH 早筛与多年度外院血脂），不见内分泌科王淑芬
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
    expect(chenDetail.consultation?.turns).toHaveLength(1)
    expect(chenDetail.consultation?.turns[0]?.speaker).toBe('patient')
    expect(chenDetail.clinicalDocument?.draft).toBeUndefined()
    expect(chenDetail.clinicalDocument?.signed ?? []).toHaveLength(0)
    const chenTopics = guidelineTopicBundleSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${chenItem.caseId}/guideline-topics`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    expect(chenTopics.items.length).toBeGreaterThan(0)

    const zhouMingyuanItem = cardioQueue.items.find(item => item.patient.name === '周明远')!
    expect(zhouMingyuanItem.status).toBe('awaiting-doctor')
    expect(zhouMingyuanItem.registrationId).toBeTruthy()
    const zhouStartRes = await runtime.app.request(`/api/his/v1/encounters/${zhouMingyuanItem.encounterId}/actions/start-first-visit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: linhaiCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${zhouMingyuanItem.encounterId}`]: zhouMingyuanItem.encounterVersion,
          [`Task/${zhouMingyuanItem.taskId}`]: zhouMingyuanItem.taskVersion,
        },
        input: {},
      }),
    })
    expect(zhouStartRes.status).toBe(200)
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

    // 4. 非授权角色禁止重置演示；林海一键重置演示进入新世代并完整恢复 5 个剧本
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
    expect(resetBody.cases).toHaveLength(5)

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

  it('Preview 预置全科耳聋耳鸣现场建档病人：停在待分诊，且可直接签发预问诊码', async () => {
    const { password, runtime } = await createRuntime(true)
    const linhaiCookie = await signIn(runtime, previewChiefPhysicianAccount.email, password)
    const status = previewDemoStatusResponseSchema.parse(
      await (await runtime.app.request('/api/sim/v1/preview/status', { headers: { cookie: linhaiCookie } })).json(),
    )
    const earCase = status.cases.find(entry => entry.departmentId === 'department-general-medicine')
    expect(earCase).toMatchObject({
      kind: 'outpatient',
      roleId: 'practitioner-role-outpatient-doctor',
      scenarioLabelZh: '全科医学科 · 耳聋耳鸣二维码预问诊',
    })

    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
    const triageQueue = triageQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/triage/queue', { headers: { cookie: triageCookie } })).json(),
    )
    const waiting = triageQueue.items.find(item => item.caseId === earCase!.caseId)
    expect(waiting).toMatchObject({
      department: { id: 'department-general-medicine' },
      location: { id: 'location-outpatient' },
      patient: { name: '孙建华' },
      status: 'awaiting-triage',
    })

    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const issued = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: waiting!.registrationId } }),
    })
    expect(issued.status).toBe(200)
    expect(issueEntryResponseSchema.parse(await issued.json()).entryPath).toMatch(/^\/p\/previsit#/)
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
    expect(status1.cases).toHaveLength(5)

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

  it('管理员重置 Preview 演示时，老库存在同 pack.version 旧 source_hash 归档档案也不触发唯一约束 500 且能完整恢复 5 个剧本', async () => {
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
    expect(resetBody.cases).toHaveLength(5)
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
    expect(codes.has('1200604A')).toBe(true) // 促甲状腺激素 (TSH)

    // 支持短词、WS/T 886 编码、LOINC 替代编码检索
    expect((await searchLab('肌钙蛋白')).items.some(i => i.referenceConcept.code === '2100404B')).toBe(true)
    expect((await searchLab('89579-7')).items.some(i => i.referenceConcept.code === '2100404B')).toBe(true)
    expect((await searchLab('13457-7')).items.some(i => i.referenceConcept.code === '2000404A')).toBe(true)
    expect((await searchLab('3016-3')).items.some(i => i.referenceConcept.code === '1200604A')).toBe(true)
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
    expect(afterCodes.has('1200604A')).toBe(true)
  }, 60_000)

  it('Preview 模式跳过门诊检查/检验预收费，医生开立周明远 TSH/LDL-C 与陈志远心电图/hs-cTnI 后无需收费即直接收到确定性报告', async () => {
    const { password, runtime } = await createRuntime(true)
    const linhaiCookie = await signIn(runtime, previewChiefPhysicianAccount.email, password)
    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-cardio-opd')

    const queue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: linhaiCookie } })).json(),
    )
    const chen = queue.items.find(item => item.patient.name === '陈志远')!
    const zhou = queue.items.find(item => item.patient.name === '周明远')!
    expect(chen).toBeTruthy()
    expect(zhou).toBeTruthy()

    const fetchDetail = async (caseId: string) => doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie: linhaiCookie } })).json(),
    )
    const postJson = async (url: string, body: unknown, method: 'POST' | 'PUT' = 'POST') => {
      const res = await runtime.app.request(url, {
        method,
        headers: {
          'content-type': 'application/json',
          cookie: linhaiCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        body: JSON.stringify(body),
      })
      expect(res.status, `${method} ${url}: ${await res.clone().text()}`).toBe(200)
      return await res.json() as { data: Record<string, unknown> }
    }

    const catalogRes = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: linhaiCookie },
    })
    expect(catalogRes.status).toBe(200)
    const catalog = await catalogRes.json() as { diagnoses: Array<{ id: string; code: string }> }
    const cadDiag = catalog.diagnoses.find(d => d.code.startsWith('I25')) ?? catalog.diagnoses[0]!

    const signAndConfirm = async (caseId: string, chiefComplaint: string) => {
      const d0 = await fetchDetail(caseId)
      const draft = await postJson(`/api/his/v1/encounters/${d0.encounter.id}/clinical-document/draft`, {
        expectedVersions: { [`Encounter/${d0.encounter.id}`]: d0.encounter.versionId },
        input: {
          document: {
            allergyHistory: '否认药物过敏史。',
            assessment: '拟诊冠心病待排查。',
            auxiliaryExamination: '拟行相关检验与功能检查。',
            chiefComplaint,
            disposition: '完善门诊检验与功能检查后复核方案。',
            familyHistory: '详见既往与家族史记录。',
            followUp: '报告回报后复诊评估。',
            historyOfPresentIllness: chiefComplaint,
            menstrualHistory: '',
            obstetricHistory: '',
            physicalExamination: '生命体征详见分诊记录。',
            priorMedicalHistory: '详见病史记录。',
          },
          expectedDraftVersion: d0.clinicalDocument?.draft?.version ?? 0,
        },
      }, 'PUT')
      const d1 = await fetchDetail(caseId)
      const preview = await postJson(`/api/his/v1/encounters/${d1.encounter.id}/clinical-document/actions/preview-sign`, {
        expectedVersions: { [`Encounter/${d1.encounter.id}`]: d1.encounter.versionId },
        input: { expectedDraftVersion: draft.data.draftVersion },
      })
      await postJson(`/api/his/v1/encounters/${d1.encounter.id}/clinical-document/actions/sign`, {
        expectedVersions: { [`Encounter/${d1.encounter.id}`]: d1.encounter.versionId },
        input: { commitToken: preview.data.commitToken, previewId: preview.data.previewId },
      })
      const d2 = await fetchDetail(caseId)
      const diagDraft = await postJson(`/api/his/v1/encounters/${d2.encounter.id}/diagnosis/draft`, {
        expectedVersions: { [`Encounter/${d2.encounter.id}`]: d2.encounter.versionId },
        input: {
          entries: [{ catalogItemId: cadDiag.id, role: 'primary', verificationStatus: 'confirmed' }],
          expectedDraftVersion: d2.diagnosis?.draftVersion ?? 0,
        },
      }, 'PUT')
      await postJson(`/api/his/v1/encounters/${d2.encounter.id}/diagnosis/actions/confirm`, {
        expectedVersions: { [`Encounter/${d2.encounter.id}`]: d2.encounter.versionId },
        input: { expectedDraftVersion: diagDraft.data.draftVersion },
      })
    }

    const issueLabDirect = async (caseId: string, query: string, expectedCode: string) => {
      const searchRes = await runtime.app.request(
        `/api/his/v1/doctor/cases/${caseId}/reference-catalogs/laboratory?page=1&pageSize=20&query=${encodeURIComponent(query)}`,
        { headers: { cookie: linhaiCookie } },
      )
      const search = caseLaboratoryCatalogSearchSchema.parse(await searchRes.json())
      const item = search.items.find(i => i.referenceConcept.code === expectedCode)!
      expect(item).toBeDefined()
      const before = await fetchDetail(caseId)
      const draft = await postJson(`/api/his/v1/encounters/${before.encounter.id}/laboratory-request/draft`, {
        expectedVersions: { [`Encounter/${before.encounter.id}`]: before.encounter.versionId },
        input: {
          catalogItemId: item.id,
          expectedDraftVersion: before.laboratoryRequests?.draftVersion ?? 0,
          indicationCode: item.allowedIndicationCodes[0] ?? 'clinical-evaluation',
        },
      }, 'PUT')
      const afterDraft = await fetchDetail(caseId)
      const issued = await postJson(`/api/his/v1/encounters/${afterDraft.encounter.id}/laboratory-request/actions/issue`, {
        expectedVersions: { [`Encounter/${afterDraft.encounter.id}`]: afterDraft.encounter.versionId },
        input: { expectedDraftVersion: draft.data.draftVersion },
      })
      const issuedReq = issued.data.request as { id: string; billing?: unknown }
      expect(issuedReq.billing).toBeUndefined()
      return issuedReq.id
    }

    // 周明远：默认停在待首诊以支持诊前预问诊演示，接诊后直接开 TSH (1200604A) 与 LDL-C (2000404A)，跳过收费直接收到确定性报告
    expect(zhou.status).toBe('awaiting-doctor')
    await postJson(`/api/his/v1/encounters/${zhou.encounterId}/actions/start-first-visit`, {
      expectedVersions: {
        [`Encounter/${zhou.encounterId}`]: zhou.encounterVersion,
        [`Task/${zhou.taskId}`]: zhou.taskVersion,
      },
      input: {},
    })
    await signAndConfirm(zhou.caseId, '快走胸骨后紧缩感 3 周，多年外院血脂升高。')
    const zhouTshId = await issueLabDirect(zhou.caseId, '3016-3', '1200604A')
    const zhouLdlId = await issueLabDirect(zhou.caseId, '13457-7', '2000404A')

    // 陈志远：直接开 12 导联心电图与 hs-cTnI (2100404B)，跳过收费直接收到确定性报告
    await signAndConfirm(chen.caseId, '间断胸骨后闷痛 6 小时，伴出汗气促。')
    const chenCtniId = await issueLabDirect(chen.caseId, '89579-7', '2100404B')
    const chenBeforeExam = await fetchDetail(chen.caseId)
    const ecgDraft = await postJson(`/api/his/v1/encounters/${chenBeforeExam.encounter.id}/examination-request/draft`, {
      expectedVersions: { [`Encounter/${chenBeforeExam.encounter.id}`]: chenBeforeExam.encounter.versionId },
      input: {
        expectedDraftVersion: chenBeforeExam.examinationRequests?.draftVersion ?? 0,
        indication: '急性胸痛 10 分钟内常规 12 导联心电图',
        serviceId: 'examination-ecg-12-lead',
      },
    }, 'PUT')
    const chenAfterExamDraft = await fetchDetail(chen.caseId)
    const ecgIssued = await postJson(`/api/his/v1/encounters/${chenAfterExamDraft.encounter.id}/examination-request/actions/issue`, {
      expectedVersions: { [`Encounter/${chenAfterExamDraft.encounter.id}`]: chenAfterExamDraft.encounter.versionId },
      input: { expectedDraftVersion: ecgDraft.data.draftVersion },
    })
    const ecgReqId = (ecgIssued.data.request as { id: string; billing?: unknown }).id
    expect((ecgIssued.data.request as { billing?: unknown }).billing).toBeUndefined()

    // 无需任何收费员操作，直接派发 Outbox 即可全部回报
    await runtime.dispatchPending()

    const zhouAfter = await fetchDetail(zhou.caseId)
    const zhouTsh = zhouAfter.laboratoryRequests?.requests.find(r => r.id === zhouTshId)
    const zhouLdl = zhouAfter.laboratoryRequests?.requests.find(r => r.id === zhouLdlId)
    expect(zhouTsh?.status).toBe('reported')
    expect(zhouTsh?.report?.results.some(r => r.code === '1200604A' && r.value === 2.15 && r.interpretation === 'normal')).toBe(true)
    expect(zhouLdl?.status).toBe('reported')
    expect(zhouLdl?.report?.results.some(r => r.code === '2000404A' && r.value === 6.1 && r.interpretation === 'high')).toBe(true)

    const chenAfter = await fetchDetail(chen.caseId)
    const chenCtni = chenAfter.laboratoryRequests?.requests.find(r => r.id === chenCtniId)
    const chenEcg = chenAfter.examinationRequests?.requests.find(r => r.id === ecgReqId)
    expect(chenCtni?.status).toBe('reported')
    expect(chenCtni?.report?.results.some(r => r.code === '2100404B' && r.interpretation === 'high')).toBe(true)
    expect(chenEcg?.status).toBe('reported')
    expect(chenEcg?.report?.impression).toContain('ST')
  }, 60_000)

  it('Preview 模式下真实参考目录规格的 CK-MB（ng/mL）、凝血五项与肝肾功能均可直接正常回报，不报本病例未预置该检查', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-preview-lab-baseline-'))
    tempDirs.push(dir)
    const refDbPath = join(dir, 'preview-lab-ref.sqlite')
    const wstSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026'
    const panelSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/laboratory-panel-cn'
    const datasetReleaseId = 'laboratory-cn@2026-09-01.r1'
    const rangeRule = (low: number, high: number) => ({
      high, low, notes: '合成成人参考区间', referenceKind: 'range' as const, sex: 'all' as const,
      simulationHigh: high, simulationLow: low, sourceLocation: '表 1',
      sourceStandard: 'WS/T 886-2026', sourceType: 'national-standard' as const, sourceVersion: '2026',
    })
    const upperRule = (high: number, simulationLow: number) => ({
      high, notes: '合成成人参考上限', referenceKind: 'upper-bound' as const, sex: 'all' as const,
      simulationHigh: high * 0.9, simulationLow, sourceLocation: '表 1',
      sourceStandard: 'WS/T 886-2026', sourceType: 'project-curated' as const, sourceVersion: '2026-09-01',
    })
    const testItem = (
      code: string,
      display: string,
      specimen: string,
      unitCode: string,
      precision: number,
      rules: Array<ReturnType<typeof rangeRule> | ReturnType<typeof upperRule>>,
    ) => ({
      concept: {
        code, display, domain: 'laboratory' as const, id: `wst-886:2026:${code}`,
        sourceLocator: `synthetic:laboratory-cn:test:${code}`, status: 'active' as const,
        system: wstSystem, version: '2026',
      },
      definition: {
        adultReferenceRules: rules, alternateCodings: [], analyte: display, category: '临床检验',
        conceptId: `wst-886:2026:${code}`, datasetReleaseId, healthyStrategy: 'uniform' as const,
        kind: 'laboratory-cn-test' as const, precision, resultKind: 'quantity' as const, scale: '定量',
        sourceLocator: `synthetic:laboratory-cn:test:${code}`, sourceVersion: '2026', specimen,
        unit: { code: unitCode, display: unitCode, system: 'http://unitsofmeasure.org' as const },
      },
    })
    const panelItem = (code: string, display: string, specimen: string, members: string[]) => ({
      concept: {
        code, display, domain: 'laboratory' as const, id: `laboratory-panel-cn:2026-09-01:${code}`,
        sourceLocator: `synthetic:laboratory-cn:panel:${code}`, status: 'active' as const,
        system: panelSystem, version: '2026-09-01',
      },
      definition: {
        conceptId: `laboratory-panel-cn:2026-09-01:${code}`, datasetReleaseId,
        kind: 'laboratory-cn-panel' as const, notes: display, sourceLocation: '检验组合',
        sourceLocator: `synthetic:laboratory-cn:panel:${code}`, sourceType: 'project-authored' as const,
        sourceVersion: '2026-09-01', specimen,
      },
      members: members.map((memberCode, index) => ({
        memberConceptId: `wst-886:2026:${memberCode}`, memberOrder: index + 1,
        panelConceptId: `laboratory-panel-cn:2026-09-01:${code}`, relationship: 'contains' as const,
        sourceLocator: `synthetic:laboratory-cn:panel:${code}:${index + 1}`,
      })),
    })

    const tests = [
      testItem('2100104A', '肌酸激酶-MB 质量测定', '血清、血浆', 'ng/mL', 1, [upperRule(5, 0.5)]),
      testItem('0500103A', '凝血酶原时间检测', '血浆', 's', 1, [rangeRule(11, 14)]),
      testItem('0500203A', '活化部分凝血活酶时间检测', '血浆', 's', 1, [rangeRule(25, 35)]),
      testItem('0500303A', '凝血酶时间检测', '血浆', 's', 1, [rangeRule(14, 21)]),
      testItem('0500403A', '纤维蛋白原检测', '血浆', 'g/L', 1, [rangeRule(2, 4)]),
      testItem('0501703A', 'D-二聚体检测', '血浆', 'mg/L', 2, [upperRule(0.5, 0.05)]),
      testItem('1100104A', '白蛋白测定', '血清、血浆', 'g/L', 0, [rangeRule(40, 55)]),
      testItem('1500104A', '丙氨酸氨基转移酶测定', '血清、血浆', 'U/L', 0, [rangeRule(9, 50)]),
      testItem('1500204A', '天门冬氨酸氨基转移酶测定', '血清、血浆', 'U/L', 0, [rangeRule(15, 40)]),
      testItem('1700504A', '总胆红素测定', '血清、血浆', 'umol/L', 1, [rangeRule(5, 21)]),
      testItem('1700404A', '肌酐测定', '血清、血浆', 'umol/L', 0, [rangeRule(57, 97)]),
    ]
    const panels = [
      panelItem('CN-LAB-COAGULATION', '凝血功能', '血浆', ['0500103A', '0500203A', '0500303A', '0500403A', '0501703A']),
      panelItem('CN-LAB-LIVER-RENAL', '肝肾功能', '血清、血浆', ['1100104A', '1500104A', '1500204A', '1700504A', '1700404A']),
    ]
    const artifactJson = `${JSON.stringify({
      concepts: [...tests.map(t => t.concept), ...panels.map(p => p.concept)],
      laboratoryDefinitions: [...tests.map(t => t.definition), ...panels.map(p => p.definition)],
      laboratoryPanelMembers: panels.flatMap(p => p.members),
      laboratorySpecimens: [],
      laboratoryUnits: [],
      schemaVersion: '1',
    })}\n`
    const manifestPath = join(dir, 'preview-lab-ref-release.json')
    await writeFile(join(dir, 'preview-lab-ref.json'), artifactJson)
    await writeFile(manifestPath, `${JSON.stringify({
      createdAt: '2026-09-02T00:00:00.000Z',
      releaseId: 'preview-lab-ref-v1',
      schemaVersion: '1',
      sources: [{
        acquisitionMethod: 'generated',
        artifactPath: 'preview-lab-ref.json',
        checksum: createHash('sha256').update(artifactJson).digest('hex'),
        licenseId: 'LicenseRef-Synthetic-Test',
        retrievedAt: '2026-09-02T00:00:00.000Z',
        sourceId: 'cn-health-laboratory-cn',
        sourceUrl: 'https://example.test/laboratory-cn',
        upstreamVersion: '2026-09-01',
      }],
    })}\n`)
    await runReferenceDatabaseCli(['migrate', '--database', refDbPath])
    await runReferenceDatabaseCli(['import', '--database', refDbPath, '--manifest', manifestPath])

    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      activeReferenceReleaseId: 'preview-lab-ref-v1',
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      previewMode: true,
      referenceDatabasePath: refDbPath,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    const linhaiCookie = await signIn(runtime, previewChiefPhysicianAccount.email, password)
    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-cardio-opd')
    const queue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: linhaiCookie } })).json(),
    )
    const chen = queue.items.find(i => i.patient.name === '陈志远')!

    const fetchDetail = async (caseId: string) => doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie: linhaiCookie } })).json(),
    )
    const postJson = async (url: string, body: unknown, method: 'POST' | 'PUT' = 'POST') => {
      const res = await runtime.app.request(url, {
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          cookie: linhaiCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        method,
      })
      expect(res.status, `${method} ${url}: ${await res.clone().text()}`).toBe(200)
      return await res.json() as { data: Record<string, unknown> }
    }

    const catalogRes = await runtime.app.request('/api/his/v1/catalogs/clinical', { headers: { cookie: linhaiCookie } })
    expect(catalogRes.status).toBe(200)
    const catalog = await catalogRes.json() as { diagnoses: Array<{ id: string; code: string }> }
    const diag = catalog.diagnoses.find(d => d.code.startsWith('I21')) ?? catalog.diagnoses[0]!

    const d0 = await fetchDetail(chen.caseId)
    const docDraft = await postJson(`/api/his/v1/encounters/${d0.encounter.id}/clinical-document/draft`, {
      expectedVersions: { [`Encounter/${d0.encounter.id}`]: d0.encounter.versionId },
      input: {
        document: {
          allergyHistory: '否认药物过敏史。',
          assessment: '急性冠脉综合征待排查。',
          auxiliaryExamination: '拟急查心肌标志物、凝血与肝肾功能。',
          chiefComplaint: '间断胸骨后闷痛 6 小时。',
          disposition: '完善急查检验。',
          familyHistory: '无特殊。',
          followUp: '回报后复核。',
          historyOfPresentIllness: '间断胸骨后闷痛 6 小时，伴出汗。',
          menstrualHistory: '',
          obstetricHistory: '',
          physicalExamination: '生命体征详见分诊记录。',
          priorMedicalHistory: '高血压病史。',
        },
        expectedDraftVersion: d0.clinicalDocument?.draft?.version ?? 0,
      },
    }, 'PUT')
    const d1 = await fetchDetail(chen.caseId)
    const preview = await postJson(`/api/his/v1/encounters/${d1.encounter.id}/clinical-document/actions/preview-sign`, {
      expectedVersions: { [`Encounter/${d1.encounter.id}`]: d1.encounter.versionId },
      input: { expectedDraftVersion: docDraft.data.draftVersion },
    })
    await postJson(`/api/his/v1/encounters/${d1.encounter.id}/clinical-document/actions/sign`, {
      expectedVersions: { [`Encounter/${d1.encounter.id}`]: d1.encounter.versionId },
      input: { commitToken: preview.data.commitToken, previewId: preview.data.previewId },
    })
    const d2 = await fetchDetail(chen.caseId)
    const diagDraft = await postJson(`/api/his/v1/encounters/${d2.encounter.id}/diagnosis/draft`, {
      expectedVersions: { [`Encounter/${d2.encounter.id}`]: d2.encounter.versionId },
      input: { entries: [{ catalogItemId: diag.id, role: 'primary', verificationStatus: 'confirmed' }], expectedDraftVersion: d2.diagnosis?.draftVersion ?? 0 },
    }, 'PUT')
    await postJson(`/api/his/v1/encounters/${d2.encounter.id}/diagnosis/actions/confirm`, {
      expectedVersions: { [`Encounter/${d2.encounter.id}`]: d2.encounter.versionId },
      input: { expectedDraftVersion: diagDraft.data.draftVersion },
    })

    const issueByCode = async (query: string, expectedCode: string) => {
      const searchRes = await runtime.app.request(
        `/api/his/v1/doctor/cases/${chen.caseId}/reference-catalogs/laboratory?page=1&pageSize=20&query=${encodeURIComponent(query)}`,
        { headers: { cookie: linhaiCookie } },
      )
      const search = caseLaboratoryCatalogSearchSchema.parse(await searchRes.json())
      const item = search.items.find(i => i.referenceConcept.code === expectedCode)!
      expect(item).toBeDefined()
      const before = await fetchDetail(chen.caseId)
      const draft = await postJson(`/api/his/v1/encounters/${before.encounter.id}/laboratory-request/draft`, {
        expectedVersions: { [`Encounter/${before.encounter.id}`]: before.encounter.versionId },
        input: {
          catalogItemId: item.id,
          expectedDraftVersion: before.laboratoryRequests?.draftVersion ?? 0,
          indicationCode: item.allowedIndicationCodes[0] ?? 'clinical-evaluation',
        },
      }, 'PUT')
      const afterDraft = await fetchDetail(chen.caseId)
      const issued = await postJson(`/api/his/v1/encounters/${afterDraft.encounter.id}/laboratory-request/actions/issue`, {
        expectedVersions: { [`Encounter/${afterDraft.encounter.id}`]: afterDraft.encounter.versionId },
        input: { expectedDraftVersion: draft.data.draftVersion },
      })
      return (issued.data.request as { id: string }).id
    }

    const ckmbId = await issueByCode('2100104A', '2100104A')
    const coagId = await issueByCode('CN-LAB-COAGULATION', 'CN-LAB-COAGULATION')
    const liverRenalId = await issueByCode('CN-LAB-LIVER-RENAL', 'CN-LAB-LIVER-RENAL')

    await runtime.dispatchPending()

    const after = await fetchDetail(chen.caseId)
    const ckmbReq = after.laboratoryRequests?.requests.find(r => r.id === ckmbId)
    expect(ckmbReq?.status).toBe('reported')
    expect(ckmbReq?.report?.results).toEqual([
      expect.objectContaining({
        code: '2100104A',
        interpretation: 'high',
        unit: expect.objectContaining({ code: 'ng/mL' }),
        value: 7.9,
      }),
    ])

    const coagReq = after.laboratoryRequests?.requests.find(r => r.id === coagId)
    expect(coagReq?.status).toBe('reported')
    expect(coagReq?.report?.results).toHaveLength(5)
    expect(coagReq?.report?.results.find(r => r.code === '0501703A')?.value).toBe(0.32)
    expect(coagReq?.report?.results.find(r => r.code === '0500103A')?.interpretation).toBe('normal')

    const liverRenalReq = after.laboratoryRequests?.requests.find(r => r.id === liverRenalId)
    expect(liverRenalReq?.status).toBe('reported')
    expect(liverRenalReq?.report?.results).toHaveLength(5)
    expect(liverRenalReq?.report?.results.find(r => r.code === '1500104A')?.value).toBe(28)
    expect(liverRenalReq?.report?.results.find(r => r.code === '1500204A')?.value).toBe(46)
    expect(liverRenalReq?.report?.results.find(r => r.code === '1700404A')?.value).toBe(118)
    expect(liverRenalReq?.report?.results.find(r => r.code === '1100104A')?.interpretation).toBe('normal')
  }, 60_000)

  it('Preview 模式下门诊开具住院证经绿色通道自动登记入科分床，切至心内一病区立即可见且幂等不重复建院', async () => {
    const { password, runtime } = await createRuntime(true)
    const linhaiCookie = await signIn(runtime, previewChiefPhysicianAccount.email, password)
    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-cardio-opd')

    const cardioQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?page=1&pageSize=20&bucket=active', {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    const chen = cardioQueue.items.find(item => item.patient.name === '陈志远')!
    expect(chen).toBeTruthy()
    const chenDetail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${chen.caseId}`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )

    const issueKey = randomUUID()
    const referralBody = JSON.stringify({
      input: {
        encounterId: chenDetail.encounter.id,
        encounterVersion: chenDetail.encounter.versionId,
        reason: '急性非ST段抬高型心肌梗死高危胸痛，收入心内一病区监护评估冠脉造影',
        wardId: 'ward-general',
      },
    })
    const issueRes = await runtime.app.request('/api/his/v1/inpatient/referrals', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: linhaiCookie,
        'idempotency-key': issueKey,
        origin: 'http://localhost',
      },
      body: referralBody,
    })
    expect(issueRes.status).toBe(200)
    const issued = inpatientReferralResponseSchema.parse(await issueRes.json())
    expect(issued.data.referral.status).toBe('received')
    expect(issued.data.referral.wardId).toBe('ward-general')

    // 幂等重试同一 idempotency-key：保持 received 且不重复登记住院
    const replayRes = await runtime.app.request('/api/his/v1/inpatient/referrals', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: linhaiCookie,
        'idempotency-key': issueKey,
        origin: 'http://localhost',
      },
      body: referralBody,
    })
    expect(replayRes.status).toBe(200)
    const replayed = inpatientReferralResponseSchema.parse(await replayRes.json())
    expect(replayed.data.referral.id).toBe(issued.data.referral.id)
    expect(replayed.data.referral.status).toBe('received')

    // 顶栏选科上下文立即反映心内一病区在院人数升至 2 床（周秀兰 + 陈志远）
    const sessionCtx = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: linhaiCookie } })).json(),
    )
    const wardRole = sessionCtx.availableRoles.find(role => role.id === 'practitioner-role-preview-cardio-ward')
    expect(wardRole?.activeCaseCount).toBe(2)

    // 切至心内一病区立即可见陈志远已分床在院，并自动保留合成病例来源
    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-cardio-ward')
    const admissions = inpatientListSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/admissions', {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    const chenAdmissions = admissions.items.filter(item => item.patientName === '陈志远')
    expect(chenAdmissions).toHaveLength(1)
    expect(chenAdmissions[0]).toMatchObject({
      admissionRoute: 'outpatient',
      bedId: 'bed-general-2',
      referralId: issued.data.referral.id,
      referralReason: '急性非ST段抬高型心肌梗死高危胸痛，收入心内一病区监护评估冠脉造影',
      status: 'admitted',
      wardId: 'ward-general',
    })
    const sourceCaseId = runtime.inpatient.unit.admissionRepo.findAdmissionSourceCaseId(
      { workspaceId: sessionCtx.actor.workspaceId, epoch: sessionCtx.actor.epoch },
      chenAdmissions[0]!.id,
    )
    expect(sourceCaseId).toBeTruthy()
    expect(admissions.items.some(item => item.patientName === '周秀兰' && item.bedId === 'bed-general-1')).toBe(true)

    // 已在院患者再次开具住院证时，不会触发重复入院占床
    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-cardio-opd')
    const chenAfter = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${chen.caseId}`, {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    const secondRes = await runtime.app.request('/api/his/v1/inpatient/referrals', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: linhaiCookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        input: {
          encounterId: chenAfter.encounter.id,
          encounterVersion: chenAfter.encounter.versionId,
          reason: '重复开具校验不产生第二条在院记录',
          wardId: 'ward-general',
        },
      }),
    })
    expect(secondRes.status).toBe(200)
    const secondIssued = inpatientReferralResponseSchema.parse(await secondRes.json())
    expect(secondIssued.data.referral.status).toBe('issued')

    await selectRole(runtime, linhaiCookie, 'practitioner-role-preview-cardio-ward')
    const admissionsAfterSecond = inpatientListSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/admissions', {
        headers: { cookie: linhaiCookie },
      })).json(),
    )
    expect(admissionsAfterSecond.items.filter(item => item.patientName === '陈志远')).toHaveLength(1)
  }, 60_000)
})
