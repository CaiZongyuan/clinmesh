import { doctorCaseDetailSchema, doctorQueueSchema, encounterCompletionPreviewSchema } from '@clinmesh/contracts/his'
import { expect, test } from './fixtures.ts'

function buildSyntheticCases() {
  const base = {
    registrationNumber: 'CM-OP-20261221-001',
    allergies: [],
    consultation: {
      turns: [
        { id: 'turn-1', kind: 'text' as const, messageText: '胸闷持续多久了？', personaRevision: null, recordedAt: '2026-12-21T09:00:00+08:00', reportReference: null, sequence: 1, source: 'doctor-typed' as const, speaker: 'doctor' as const },
        { id: 'turn-2', kind: 'text' as const, messageText: '大约两天。', personaRevision: 1, recordedAt: '2026-12-21T09:00:15+08:00', reportReference: null, sequence: 2, source: 'patient-agent' as const, speaker: 'patient' as const },
      ],
      version: 2,
    },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    priorFacts: [],
    status: 'first-visit' as const,
  }
  const caseA = doctorCaseDetailSchema.parse({
    ...base,
    caseId: 'skew-case-a',
    encounter: { id: 'skew-enc-a', status: 'in-progress', versionId: '1' },
    patient: { id: 'skew-pat-a', identifier: 'SYN-SKEW-A', name: '版本患者甲', gender: 'male', birthDate: '1970-01-01', synthetic: true, versionId: '1' },
    presentation: {
      chiefComplaint: '咳嗽三天',
      summary: '咳嗽三天',
      vitalSigns: { temperatureC: 36.8, pulseBpm: 78, respirationBpm: 18, bloodPressure: { systolicMmHg: 120, diastolicMmHg: 78 }, oxygenSaturationPct: 98 },
    },
    taskId: 'skew-task-a',
    taskVersion: '1',
  })
  const caseB = doctorCaseDetailSchema.parse({
    ...base,
    registrationNumber: 'CM-OP-20261221-002',
    caseId: 'skew-case-b',
    clinicalDocument: {
      draft: {
        allergyHistory: '',
        assessment: '',
        auxiliaryExamination: '',
        chiefComplaint: '胸闷两天',
        disposition: '',
        familyHistory: '',
        followUp: '',
        historyOfPresentIllness: '患者近两日胸闷。',
        menstrualHistory: '',
        obstetricHistory: '',
        physicalExamination: '',
        priorMedicalHistory: '',
        updatedAt: '2026-12-21T09:01:00+08:00',
        version: 1,
      },
      signed: [],
    },
    encounter: { id: 'skew-enc-b', status: 'in-progress', versionId: '1' },
    patient: { id: 'skew-pat-b', identifier: 'SYN-SKEW-B', name: '版本患者乙', gender: 'female', birthDate: '1968-05-12', synthetic: true, versionId: '1' },
    presentation: {
      chiefComplaint: '胸闷两天',
      summary: '胸闷两天',
      vitalSigns: { temperatureC: 36.6, pulseBpm: 80, respirationBpm: 18, bloodPressure: { systolicMmHg: 130, diastolicMmHg: 82 }, oxygenSaturationPct: 98 },
    },
    taskId: 'skew-task-b',
    taskVersion: '1',
  })
  return { caseA, caseB }
}

async function setupDoctorConsultation(
  page: import('@playwright/test').Page,
  origin: string,
  password: string,
  getServerBuild: () => string | null,
) {
  const { caseA, caseB } = buildSyntheticCases()
  const withBuildHeaders = (): Record<string, string> => {
    const build = getServerBuild()
    return build === null ? {} : { 'X-ClinMesh-Web-Build': build }
  }
  await page.route('**/api/**', async route => {
    const build = getServerBuild()
    const url = route.request().url()
    if (build === null || url.includes('/workspace/events')) {
      await route.continue()
      return
    }
    try {
      const response = await route.fetch()
      await route.fulfill({
        response,
        headers: { ...response.headers(), 'x-clinmesh-web-build': build },
      })
    } catch {
      await route.abort().catch(() => undefined)
    }
  })
  await page.route('**/api/his/v1/doctor/queue?*', route => route.fulfill({
    headers: withBuildHeaders(),
    json: doctorQueueSchema.parse({
      items: [caseA, caseB].map(item => ({ ...item, encounterId: item.encounter.id, encounterVersion: item.encounter.versionId })),
      page: 1,
      pageSize: 20,
      total: 2,
      hasNextPage: false,
    }),
  }))
  await page.route('**/api/his/v1/doctor/cases/skew-case-*', route => {
    const target = route.request().url().endsWith('skew-case-b') ? caseB : caseA
    return route.fulfill({ headers: withBuildHeaders(), json: target })
  })
  await page.route('**/api/his/v1/encounters/skew-enc-*/completion', route => {
    const encId = route.request().url().includes('skew-enc-b') ? 'skew-enc-b' : 'skew-enc-a'
    return route.fulfill({
      headers: withBuildHeaders(),
      json: encounterCompletionPreviewSchema.parse({
        canComplete: false,
        encounterId: encId,
        encounterVersion: '1',
        items: [
          { code: 'primary-diagnosis-confirmed', target: 'diagnosis', status: 'incomplete', statusText: '待确认主诊断' },
          { code: 'clinical-document-signed', target: 'clinical-document', status: 'incomplete', statusText: '待签署门诊病历' },
          { code: 'required-reports-acknowledged', target: 'laboratory', status: 'complete', statusText: '必需报告已阅' },
          { code: 'medication-conclusion-recorded', target: 'medication-conclusion', status: 'incomplete', statusText: '待记录用药结论' },
          { code: 'no-pending-drafts', target: 'clinical-document', status: 'complete', statusText: '无待提交草稿' },
          { code: 'disposition-complete', target: 'clinical-document', status: 'incomplete', statusText: '待填写处置方案' },
          { code: 'follow-up-complete', target: 'clinical-document', status: 'incomplete', statusText: '待填写随访安排' },
        ],
      }),
    })
  })

  await page.setViewportSize({ width: 1280, height: 860 })
  await page.goto(`${origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()

  const banner = page.getByRole('region', { name: '当前患者', exact: true })
  await expect(banner.getByRole('heading', { name: '版本患者甲', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '选择病例 版本患者乙' }).click()
  await expect(banner.getByRole('heading', { name: '版本患者乙', exact: true })).toBeVisible()
  return { banner }
}

test('服务端构建标识变化后在安全时机静默重载一次并保留路由与选中病例', async ({ page, browserApp }) => {
  let serverBuild: string | null = null
  const { banner } = await setupDoctorConsultation(page, browserApp.origin, browserApp.password, () => serverBuild)

  let navigations = 0
  page.on('request', request => {
    if (request.isNavigationRequest()) navigations += 1
  })

  serverBuild = 'NewVer01'
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })

  await expect.poll(() => navigations).toBe(1)
  await expect(page).toHaveURL(/\/consultation(?:\?|$)/)
  await expect(banner.getByRole('heading', { name: '版本患者乙', exact: true })).toBeVisible()
  await expect(page.locator('body')).not.toContainText('新版本')
  await expect(page.locator('body')).not.toContainText('请刷新')

  // 即使旧页面仍继续收到同一新构建标识，也不得再次重载。
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
  await page.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 300)))
  expect(navigations).toBe(1)
})

test('医生输入病历或打开对话框、问诊浮窗时不重载，条件解除后再重载并保留病例', async ({ page, browserApp }) => {
  let serverBuild: string | null = null
  const { banner } = await setupDoctorConsultation(page, browserApp.origin, browserApp.password, () => serverBuild)

  let navigations = 0
  page.on('request', request => {
    if (request.isNavigationRequest()) navigations += 1
  })

  // 1. 病历输入框聚焦时收到新构建标识：不得重载；失焦后立即重载一次并保留版本患者乙。
  const hpi = page.getByLabel('现病史', { exact: true })
  await hpi.click()
  serverBuild = 'NewVer02'
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
  await page.waitForResponse(res => res.url().includes('/api/his/v1/doctor/queue'))
  await page.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 250)))
  expect(navigations).toBe(0)

  await hpi.blur()
  await expect.poll(() => navigations).toBe(1)
  await expect(banner.getByRole('heading', { name: '版本患者乙', exact: true })).toBeVisible()

  // 2. 问诊浮窗展开时收到另一个新构建标识：不得重载；收起后重载一次并保留版本患者乙。
  const expandPill = page.getByRole('button', { name: '展开问诊记录', exact: true })
  await expandPill.click()
  const pip = page.locator('[data-consultation-pip]')
  await expect(pip).toBeVisible()

  serverBuild = 'NewVer03'
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
  await page.waitForResponse(res => res.url().includes('/api/his/v1/doctor/queue'))
  await page.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 250)))
  expect(navigations).toBe(1)

  await pip.getByRole('button', { name: '收起问诊悬浮窗', exact: true }).click()
  await expect(pip).toHaveCount(0)
  await expect.poll(() => navigations).toBe(2)
  await expect(banner.getByRole('heading', { name: '版本患者乙', exact: true })).toBeVisible()

  // 3. 对话框打开时收到新构建标识：不得重载；关闭后重载一次并保留版本患者乙。
  await page.getByRole('button', { name: '选择黄金案例', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()

  serverBuild = 'NewVer04'
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
  await page.waitForResponse(res => res.url().includes('/api/his/v1/doctor/queue'))
  await page.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 250)))
  expect(navigations).toBe(2)

  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => navigations).toBe(3)
  await expect(banner.getByRole('heading', { name: '版本患者乙', exact: true })).toBeVisible()
})

test('从编辑框直接按住并点击打开对话框按钮时不会提前重载，关闭对话框后再重载并保留病例', async ({ page, browserApp }) => {
  let serverBuild: string | null = null
  const { banner } = await setupDoctorConsultation(page, browserApp.origin, browserApp.password, () => serverBuild)

  let navigations = 0
  page.on('request', request => {
    if (request.isNavigationRequest()) navigations += 1
  })

  const hpi = page.getByLabel('现病史', { exact: true })
  await hpi.click()
  serverBuild = 'NewVer05'
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
  await page.waitForResponse(res => res.url().includes('/api/his/v1/doctor/queue'))

  const goldenBtn = page.getByRole('button', { name: '选择黄金案例', exact: true })
  const box = (await goldenBtn.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 120)))
  expect(navigations).toBe(0)

  await page.mouse.up()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await page.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 250)))
  expect(navigations).toBe(0)

  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => navigations).toBe(1)
  await expect(banner.getByRole('heading', { name: '版本患者乙', exact: true })).toBeVisible()
})
