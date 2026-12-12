import { randomUUID } from 'node:crypto'
import {
  PRACTITIONER_ROLE_HEADER,
  createPatientResponseSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  sessionContextSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import type { Page } from '@playwright/test'
import { z } from 'zod'
import { PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX } from '../src/shell/page-practitioner-role.ts'
import { expect, test } from './fixtures.ts'

const ROLE_HEADER_LOWER = PRACTITIONER_ROLE_HEADER.toLowerCase()

const auditRoleRowSchema = z.object({
  practitioner_role_id: z.string().nullable(),
  role_code: z.string(),
})

interface RecordedApiCall {
  readonly method: string
  readonly pathname: string
  readonly roleHeader: string | undefined
}

function attachApiRecorder(page: Page): {
  readonly calls: RecordedApiCall[]
  readonly clear: () => void
} {
  const calls: RecordedApiCall[] = []
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname
    if (!pathname.startsWith('/api/')) return
    calls.push({
      method: request.method(),
      pathname,
      roleHeader: request.headers()[ROLE_HEADER_LOWER],
    })
  })
  return {
    calls,
    clear: () => {
      calls.length = 0
    },
  }
}

async function signInAsAdmin(page: Page, origin: string, password: string): Promise<void> {
  await page.goto(`${origin}/scenario-data`)
  await expect(page.getByRole('heading', { name: '登录科灵脉智' })).toBeVisible()
  await page.getByLabel('账户邮箱').fill('admin@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('heading', { name: '模拟数据', exact: true })).toBeVisible()
}

async function switchRoleViaUserMenu(page: Page, roleLabel: string): Promise<void> {
  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitemradio', { name: roleLabel, exact: true }).click()
}

async function expectCheckedRoleInUserMenu(page: Page, roleLabel: string): Promise<void> {
  await page.getByRole('button', { name: '用户菜单' }).click()
  await expect(page.getByRole('menuitemradio', { name: roleLabel, exact: true })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
}

async function seedTriagedOutpatientCase(input: {
  readonly origin: string
  readonly page: Page
  readonly patientName: string
  readonly registrarRoleId: string
  readonly triageNurseRoleId: string
}): Promise<{ readonly encounterId: string }> {
  const { origin, page, patientName, registrarRoleId, triageNurseRoleId } = input
  const createRes = await page.request.post(`${origin}/api/his/v1/patients`, {
    data: {
      expectedVersions: {},
      input: {
        birthDate: '1988-04-12',
        gender: 'male',
        identifier: `SYN-W34A-${randomUUID().slice(0, 8)}`,
        name: patientName,
      },
    },
    headers: {
      'idempotency-key': randomUUID(),
      origin,
      [PRACTITIONER_ROLE_HEADER]: registrarRoleId,
    },
  })
  expect(createRes.status()).toBe(200)
  const patient = createPatientResponseSchema.parse(await createRes.json()).data.patient

  const catalogRes = await page.request.get(`${origin}/api/his/v1/catalogs/registration`, {
    headers: { [PRACTITIONER_ROLE_HEADER]: registrarRoleId },
  })
  expect(catalogRes.status()).toBe(200)
  const catalog = registrationCatalogSchema.parse(await catalogRes.json())

  const registerRes = await page.request.post(`${origin}/api/his/v1/registrations/actions/register`, {
    data: {
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
      input: {
        departmentId: catalog.departments[0]!.id,
        locationId: catalog.locations[0]!.id,
        patientId: patient.id,
        visitDate: catalog.virtualDate,
        visitTypeId: catalog.visitTypes[0]!.id,
      },
    },
    headers: {
      'idempotency-key': randomUUID(),
      origin,
      [PRACTITIONER_ROLE_HEADER]: registrarRoleId,
    },
  })
  expect(registerRes.status()).toBe(200)
  const registered = registrationResponseSchema.parse(await registerRes.json()).data

  const triageRes = await page.request.post(
    `${origin}/api/his/v1/encounters/${encodeURIComponent(registered.encounterId)}/actions/record-triage`,
    {
      data: {
        expectedVersions: {
          [`Encounter/${registered.encounterId}`]: '1',
          [`Task/${registered.queueTaskId}`]: '1',
        },
        input: {
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 80, systolicMmHg: 122 },
          chiefComplaint: '双标签岗位隔离验证分诊主诉',
          oxygenSaturationPct: 98,
          pulseBpm: 76,
          respirationBpm: 18,
          temperatureC: 36.8,
        },
      },
      headers: {
        'idempotency-key': randomUUID(),
        origin,
        [PRACTITIONER_ROLE_HEADER]: triageNurseRoleId,
      },
    },
  )
  expect(triageRes.status()).toBe(200)
  triageResponseSchema.parse(await triageRes.json())

  return { encounterId: registered.encounterId }
}

test('同一会话下双标签页独立持有不同执业岗位，零 POST /api/auth/role 且刷新与并发读写互不干扰', async ({
  browserApp,
  context,
  page: pageA,
}) => {
  const { origin, password } = browserApp
  const pageErrors: string[] = []
  const legacyRoleSwitchCalls: string[] = []

  pageA.on('pageerror', error => pageErrors.push(`pageA: ${error.message}`))
  context.on('request', request => {
    const pathname = new URL(request.url()).pathname
    if (pathname === '/api/auth/role') {
      legacyRoleSwitchCalls.push(`${request.method()} ${pathname}`)
    }
  })

  await signInAsAdmin(pageA, origin, password)

  const initialSessionRes = await pageA.request.get(`${origin}/api/auth/context`)
  expect(initialSessionRes.status()).toBe(200)
  const initialSession = sessionContextSchema.parse(await initialSessionRes.json())
  const adminRole = initialSession.availableRoles.find(role => role.code === 'administrator')
  const registrarRole = initialSession.availableRoles.find(role => role.code === 'registrar')
  const triageNurseRole = initialSession.availableRoles.find(role => role.code === 'triage-nurse')
  const outpatientDoctorRole = initialSession.availableRoles.find(role => role.code === 'outpatient-doctor')

  expect(adminRole).toBeDefined()
  expect(registrarRole).toBeDefined()
  expect(triageNurseRole).toBeDefined()
  expect(outpatientDoctorRole).toBeDefined()
  expect(initialSession.actor.practitionerRoleId).toBe(adminRole!.id)

  const doctorPatientName = `双标签待诊患者${randomUUID().slice(0, 6)}`
  const seededCase = await seedTriagedOutpatientCase({
    origin,
    page: pageA,
    patientName: doctorPatientName,
    registrarRoleId: registrarRole!.id,
    triageNurseRoleId: triageNurseRole!.id,
  })

  // 标签页 A 切换至挂号员：仅更新本页状态，不调用 POST /api/auth/role，也不改动共享会话默认岗位
  const pageARegistrationsReady = pageA.waitForResponse(
    response => new URL(response.url()).pathname === '/api/his/v1/registrations' && response.status() === 200,
  )
  await switchRoleViaUserMenu(pageA, '挂号员')
  await expect(pageA).toHaveURL(`${origin}/registration`)
  await expect(pageA.getByRole('heading', { name: '门诊挂号', exact: true })).toBeVisible()
  expect((await pageARegistrationsReady).request().headers()[ROLE_HEADER_LOWER]).toBe(registrarRole!.id)
  expect(legacyRoleSwitchCalls).toEqual([])
  expect(await pageA.evaluate(() => window.name)).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}${registrarRole!.id}`)

  // 验证共享 Cookie 会话默认岗位仍为管理员，未被标签页 A 切换污染
  const sessionAfterPageASwitch = sessionContextSchema.parse(
    await (await pageA.request.get(`${origin}/api/auth/context`)).json(),
  )
  expect(sessionAfterPageASwitch.actor.practitionerRoleId).toBe(adminRole!.id)

  // 同一个 BrowserContext（共享 Cookie）打开标签页 B，默认沿用会话默认管理员岗位，再在 UI 切换为门诊医生
  const pageB = await context.newPage()
  pageB.on('pageerror', error => pageErrors.push(`pageB: ${error.message}`))
  await pageB.goto(`${origin}/scenario-data`)
  await expect(pageB.getByRole('heading', { name: '模拟数据', exact: true })).toBeVisible()
  expect(await pageB.evaluate(() => window.name)).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}${adminRole!.id}`)

  const pageBQueueReady = pageB.waitForResponse(
    response => new URL(response.url()).pathname === '/api/his/v1/doctor/queue' && response.status() === 200,
  )
  await switchRoleViaUserMenu(pageB, '门诊医生')
  await expect(pageB).toHaveURL(`${origin}/consultation`)
  await expect(pageB.getByRole('heading', { name: '门诊诊疗', exact: true })).toBeVisible()
  expect((await pageBQueueReady).request().headers()[ROLE_HEADER_LOWER]).toBe(outpatientDoctorRole!.id)
  expect(legacyRoleSwitchCalls).toEqual([])
  expect(await pageB.evaluate(() => window.name)).toBe(
    `${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}${outpatientDoctorRole!.id}`,
  )
  expect(await pageA.evaluate(() => window.name)).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}${registrarRole!.id}`)

  // 双页稳态后挂载请求录制，执行交错真实业务写操作并核对请求头与服务端审计记录
  const recorderA = attachApiRecorder(pageA)
  const recorderB = attachApiRecorder(pageB)

  const registrarPatientName = `双标签挂号患者${randomUUID().slice(0, 6)}`
  const registrarQueue = pageA.getByRole('region', { name: '患者选择', exact: true })
  await registrarQueue.getByRole('tab', { name: '建档', exact: true }).click()
  await registrarQueue.getByLabel('姓名', { exact: true }).fill(registrarPatientName)
  await registrarQueue.getByLabel('临时患者标识', { exact: true }).fill(`SYN-REG-${randomUUID().slice(0, 8)}`)
  await registrarQueue.getByLabel('出生年份', { exact: true }).fill('1992')
  await registrarQueue.getByLabel('出生月份', { exact: true }).fill('05')
  await registrarQueue.getByLabel('出生日', { exact: true }).fill('06')
  await registrarQueue.getByRole('group', { name: '性别', exact: true }).getByRole('button', { name: '女', exact: true }).click()

  const createPatientResponsePromise = pageA.waitForResponse(
    response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/his/v1/patients',
  )
  await pageA.getByRole('region', { name: '当前操作', exact: true }).getByRole('button', { name: '创建临时患者', exact: true }).click()
  const createPatientResponse = await createPatientResponsePromise
  expect(createPatientResponse.status()).toBe(200)
  expect(createPatientResponse.request().headers()[ROLE_HEADER_LOWER]).toBe(registrarRole!.id)
  const createdPatientAuditId = createPatientResponseSchema.parse(await createPatientResponse.json()).auditId
  await expect(pageA.getByRole('region', { name: '当前患者', exact: true })).toContainText(registrarPatientName)

  const registerResponsePromise = pageA.waitForResponse(
    response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/his/v1/registrations/actions/register',
  )
  await pageA.getByRole('region', { name: '当前操作', exact: true }).getByRole('button', { name: '确认挂号', exact: true }).click()
  const registerResponse = await registerResponsePromise
  expect(registerResponse.status()).toBe(200)
  expect(registerResponse.request().headers()[ROLE_HEADER_LOWER]).toBe(registrarRole!.id)
  await expect(pageA.getByText('已交给分诊护士接诊', { exact: true })).toBeVisible()

  // 标签页 B 紧接着以门诊医生岗位接诊并开始首诊
  await pageB.getByRole('tab', { name: '待诊', exact: true }).click()
  await pageB.getByRole('button', { name: `选择病例 ${doctorPatientName}`, exact: true }).click()
  const startVisitResponsePromise = pageB.waitForResponse(
    response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === `/api/his/v1/encounters/${seededCase.encounterId}/actions/start-first-visit`,
  )
  await pageB.getByRole('button', { name: '开始首诊', exact: true }).click()
  const startVisitResponse = await startVisitResponsePromise
  expect(startVisitResponse.status()).toBe(200)
  expect(startVisitResponse.request().headers()[ROLE_HEADER_LOWER]).toBe(outpatientDoctorRole!.id)
  const startedVisitAuditId = startVisitResponseSchema.parse(await startVisitResponse.json()).auditId
  await expect(pageB.getByRole('tab', { name: '在诊', exact: true })).toHaveAttribute('aria-selected', 'true')

  // 服务端审计日志按请求头记录各自标签页的执业岗位
  const registrarAudit = auditRoleRowSchema.parse(
    browserApp.runtime.database.driver.prepare(`
      SELECT practitioner_role_id, role_code
      FROM audit_log
      WHERE workspace_id = 'workspace-demo' AND audit_id = ?
    `).get(createdPatientAuditId),
  )
  expect(registrarAudit).toEqual({
    practitioner_role_id: registrarRole!.id,
    role_code: 'registrar',
  })

  const doctorAudit = auditRoleRowSchema.parse(
    browserApp.runtime.database.driver.prepare(`
      SELECT practitioner_role_id, role_code
      FROM audit_log
      WHERE workspace_id = 'workspace-demo' AND audit_id = ?
    `).get(startedVisitAuditId),
  )
  expect(doctorAudit).toEqual({
    practitioner_role_id: outpatientDoctorRole!.id,
    role_code: 'outpatient-doctor',
  })

  expect(recorderA.calls.length).toBeGreaterThan(0)
  expect(recorderB.calls.length).toBeGreaterThan(0)
  for (const call of recorderA.calls) {
    expect(call.roleHeader, `pageA ${call.method} ${call.pathname}`).toBe(registrarRole!.id)
  }
  for (const call of recorderB.calls) {
    expect(call.roleHeader, `pageB ${call.method} ${call.pathname}`).toBe(outpatientDoctorRole!.id)
  }

  // 并发刷新双标签页：通过 window.name 各自独立恢复岗位，且所有重拉请求只携带本页岗位头
  recorderA.clear()
  recorderB.clear()

  const reloadAContext = pageA.waitForResponse(
    response => new URL(response.url()).pathname === '/api/auth/context' && response.status() === 200,
  )
  const reloadARegistrations = pageA.waitForResponse(
    response => new URL(response.url()).pathname === '/api/his/v1/registrations' && response.status() === 200,
  )
  const reloadBContext = pageB.waitForResponse(
    response => new URL(response.url()).pathname === '/api/auth/context' && response.status() === 200,
  )
  const reloadBQueue = pageB.waitForResponse(
    response => new URL(response.url()).pathname === '/api/his/v1/doctor/queue' && response.status() === 200,
  )

  await Promise.all([pageA.reload(), pageB.reload()])
  const [resACtx, resAReg, resBCtx, resBQueue] = await Promise.all([
    reloadAContext,
    reloadARegistrations,
    reloadBContext,
    reloadBQueue,
  ])

  expect(resACtx.request().headers()[ROLE_HEADER_LOWER]).toBe(registrarRole!.id)
  expect(resAReg.request().headers()[ROLE_HEADER_LOWER]).toBe(registrarRole!.id)
  expect(resBCtx.request().headers()[ROLE_HEADER_LOWER]).toBe(outpatientDoctorRole!.id)
  expect(resBQueue.request().headers()[ROLE_HEADER_LOWER]).toBe(outpatientDoctorRole!.id)

  await expect(pageA).toHaveURL(`${origin}/registration`)
  await expect(pageA.getByRole('heading', { name: '门诊挂号', exact: true })).toBeVisible()
  await expect(pageA.getByRole('region', { name: '挂号记录', exact: true })).toContainText(registrarPatientName)

  await expect(pageB).toHaveURL(`${origin}/consultation`)
  await expect(pageB.getByRole('heading', { name: '门诊诊疗', exact: true })).toBeVisible()
  await expect(pageB.getByRole('button', { name: `选择病例 ${doctorPatientName}`, exact: true })).toBeVisible()

  expect(await pageA.evaluate(() => window.name)).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}${registrarRole!.id}`)
  expect(await pageB.evaluate(() => window.name)).toBe(
    `${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}${outpatientDoctorRole!.id}`,
  )

  for (const call of recorderA.calls) {
    expect(call.roleHeader, `pageA reload ${call.method} ${call.pathname}`).toBe(registrarRole!.id)
  }
  for (const call of recorderB.calls) {
    expect(call.roleHeader, `pageB reload ${call.method} ${call.pathname}`).toBe(outpatientDoctorRole!.id)
  }

  await expectCheckedRoleInUserMenu(pageA, '挂号员')
  await expectCheckedRoleInUserMenu(pageB, '门诊医生')
  const disconnected = pageB.waitForEvent('requestfailed', request => request.url().endsWith('/api/his/v1/workspace/events'))
  await switchRoleViaUserMenu(pageB, '挂号员')
  expect((await disconnected).headers()[ROLE_HEADER_LOWER]).toBe(outpatientDoctorRole!.id)
  await expectCheckedRoleInUserMenu(pageB, '挂号员')
  expect(legacyRoleSwitchCalls).toEqual([])
  expect(pageErrors).toEqual([])
})

test('拉起落地页消费 URL practitionerRoleId、立即剥离并保留其余查询与哈希，且不干扰已打开标签页岗位', async ({
  browserApp,
  context,
  page: pageA,
}) => {
  const { origin, password } = browserApp
  const pageErrors: string[] = []
  const legacyRoleSwitchCalls: string[] = []

  pageA.on('pageerror', error => pageErrors.push(`pageA: ${error.message}`))
  context.on('request', request => {
    const pathname = new URL(request.url()).pathname
    if (pathname === '/api/auth/role') {
      legacyRoleSwitchCalls.push(`${request.method()} ${pathname}`)
    }
  })

  await signInAsAdmin(pageA, origin, password)

  const initialSession = sessionContextSchema.parse(
    await (await pageA.request.get(`${origin}/api/auth/context`)).json(),
  )
  const registrarRole = initialSession.availableRoles.find(role => role.code === 'registrar')
  const outpatientDoctorRole = initialSession.availableRoles.find(role => role.code === 'outpatient-doctor')
  expect(registrarRole).toBeDefined()
  expect(outpatientDoctorRole).toBeDefined()

  // 已打开的标签页 A 保持挂号员岗位
  const pageARegistrationsReady = pageA.waitForResponse(
    response => new URL(response.url()).pathname === '/api/his/v1/registrations' && response.status() === 200,
  )
  await switchRoleViaUserMenu(pageA, '挂号员')
  await expect(pageA).toHaveURL(`${origin}/registration`)
  await expect(pageA.getByRole('heading', { name: '门诊挂号', exact: true })).toBeVisible()
  await pageARegistrationsReady
  expect(await pageA.evaluate(() => window.name)).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}${registrarRole!.id}`)

  // 在同一登录上下文中打开拉起落地页 pageC，携带 practitionerRoleId + 其他业务查询参数与 hash
  const pageC = await context.newPage()
  pageC.on('pageerror', error => pageErrors.push(`pageC: ${error.message}`))
  const recorderC = attachApiRecorder(pageC)

  const launchContextPromise = pageC.waitForResponse(
    response => new URL(response.url()).pathname === '/api/auth/context' && response.status() === 200,
  )
  const launchQueuePromise = pageC.waitForResponse(
    response => new URL(response.url()).pathname === '/api/his/v1/doctor/queue' && response.status() === 200,
  )
  const launchCaseProbePromise = pageC.waitForRequest(
    request => new URL(request.url()).pathname === '/api/his/v1/doctor/cases/probe-keep',
  )

  const landingPath = `/consultation?practitionerRoleId=${encodeURIComponent(outpatientDoctorRole!.id)}&caseId=probe-keep&encounterId=enc-keep#anchor-keep`
  await pageC.goto(`${origin}${landingPath}`)
  await expect(pageC.getByRole('heading', { name: '门诊诊疗', exact: true })).toBeVisible()

  const [launchContextRes, launchQueueRes, launchCaseProbeReq] = await Promise.all([
    launchContextPromise,
    launchQueuePromise,
    launchCaseProbePromise,
  ])

  // 落地页立即剥离 practitionerRoleId，完整保留其余 query 参数与 hash
  const landedUrl = new URL(pageC.url())
  expect(landedUrl.pathname).toBe('/consultation')
  expect(landedUrl.searchParams.has('practitionerRoleId')).toBe(false)
  expect(landedUrl.searchParams.get('caseId')).toBe('probe-keep')
  expect(landedUrl.searchParams.get('encounterId')).toBe('enc-keep')
  expect(landedUrl.hash).toBe('#anchor-keep')

  // 落地页首包即初始化为目标岗位，并持久化到本页 window.name
  expect(await pageC.evaluate(() => window.name)).toBe(
    `${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}${outpatientDoctorRole!.id}`,
  )
  expect(launchContextRes.request().headers()[ROLE_HEADER_LOWER]).toBe(outpatientDoctorRole!.id)
  expect(launchQueueRes.request().headers()[ROLE_HEADER_LOWER]).toBe(outpatientDoctorRole!.id)
  expect(launchCaseProbeReq.headers()[ROLE_HEADER_LOWER]).toBe(outpatientDoctorRole!.id)
  expect(recorderC.calls.length).toBeGreaterThan(0)
  for (const call of recorderC.calls) {
    expect(call.roleHeader, `pageC launch ${call.method} ${call.pathname}`).toBe(outpatientDoctorRole!.id)
  }
  await expectCheckedRoleInUserMenu(pageC, '门诊医生')

  // 刷新落地页后（URL 已不含 practitionerRoleId）仍保持该岗位与保留的查询参数/hash
  recorderC.clear()
  const pageCReloadContext = pageC.waitForResponse(
    response => new URL(response.url()).pathname === '/api/auth/context' && response.status() === 200,
  )
  const pageCReloadQueue = pageC.waitForResponse(
    response => new URL(response.url()).pathname === '/api/his/v1/doctor/queue' && response.status() === 200,
  )
  await pageC.reload()
  await expect(pageC.getByRole('heading', { name: '门诊诊疗', exact: true })).toBeVisible()
  expect((await pageCReloadContext).request().headers()[ROLE_HEADER_LOWER]).toBe(outpatientDoctorRole!.id)
  expect((await pageCReloadQueue).request().headers()[ROLE_HEADER_LOWER]).toBe(outpatientDoctorRole!.id)
  const reloadedUrl = new URL(pageC.url())
  expect(reloadedUrl.searchParams.has('practitionerRoleId')).toBe(false)
  expect(reloadedUrl.searchParams.get('caseId')).toBe('probe-keep')
  expect(reloadedUrl.searchParams.get('encounterId')).toBe('enc-keep')
  expect(reloadedUrl.hash).toBe('#anchor-keep')
  for (const call of recorderC.calls) {
    expect(call.roleHeader, `pageC reload ${call.method} ${call.pathname}`).toBe(outpatientDoctorRole!.id)
  }

  // 已打开的标签页 A 未受 pageC 拉起落地影响，读写与刷新仍稳定使用挂号员岗位
  const recorderA = attachApiRecorder(pageA)
  expect(await pageA.evaluate(() => window.name)).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}${registrarRole!.id}`)

  const probePatientName = `拉起隔离患者${randomUUID().slice(0, 6)}`
  const registrarQueue = pageA.getByRole('region', { name: '患者选择', exact: true })
  await registrarQueue.getByRole('tab', { name: '建档', exact: true }).click()
  await registrarQueue.getByLabel('姓名', { exact: true }).fill(probePatientName)
  await registrarQueue.getByLabel('临时患者标识', { exact: true }).fill(`SYN-LCH-${randomUUID().slice(0, 8)}`)
  await registrarQueue.getByLabel('出生年份', { exact: true }).fill('1994')
  await registrarQueue.getByLabel('出生月份', { exact: true }).fill('08')
  await registrarQueue.getByLabel('出生日', { exact: true }).fill('15')
  await registrarQueue.getByRole('group', { name: '性别', exact: true }).getByRole('button', { name: '男', exact: true }).click()

  const pageAWritePromise = pageA.waitForResponse(
    response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/his/v1/patients',
  )
  await pageA.getByRole('region', { name: '当前操作', exact: true }).getByRole('button', { name: '创建临时患者', exact: true }).click()
  const pageAWriteRes = await pageAWritePromise
  expect(pageAWriteRes.status()).toBe(200)
  expect(pageAWriteRes.request().headers()[ROLE_HEADER_LOWER]).toBe(registrarRole!.id)
  await expect(pageA.getByRole('region', { name: '当前患者', exact: true })).toContainText(probePatientName)

  const pageAReloadContext = pageA.waitForResponse(
    response => new URL(response.url()).pathname === '/api/auth/context' && response.status() === 200,
  )
  const pageAReloadRegistrations = pageA.waitForResponse(
    response => new URL(response.url()).pathname === '/api/his/v1/registrations' && response.status() === 200,
  )
  await pageA.reload()
  await expect(pageA).toHaveURL(`${origin}/registration`)
  await expect(pageA.getByRole('heading', { name: '门诊挂号', exact: true })).toBeVisible()
  expect((await pageAReloadContext).request().headers()[ROLE_HEADER_LOWER]).toBe(registrarRole!.id)
  expect((await pageAReloadRegistrations).request().headers()[ROLE_HEADER_LOWER]).toBe(registrarRole!.id)

  expect(recorderA.calls.length).toBeGreaterThan(0)
  for (const call of recorderA.calls) {
    expect(call.roleHeader, `pageA after pageC launch ${call.method} ${call.pathname}`).toBe(registrarRole!.id)
  }
  await expectCheckedRoleInUserMenu(pageA, '挂号员')
  expect(legacyRoleSwitchCalls).toEqual([])
  expect(pageErrors).toEqual([])
})
