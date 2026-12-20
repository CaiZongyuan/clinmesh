import { selectWorkspaceMode } from './inpatient-ui.ts'
import {
  createPatientResponseSchema,
  pharmacyQueueSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
} from '@clinmesh/contracts/his'
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures.ts'
import { currentRoleHeader } from './request-role.ts'
import { startPharmacyCardServer } from './pharmacy-card.fixture.ts'

async function signIn(page: Page, origin: string, role: string, password: string, path: string) {
  await page.goto(`${origin}${path}`)
  await page.getByLabel('账户邮箱').fill(`${role}@demo.clinmesh.local`)
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
}

test('分诊体征在原位说明范围并阻止错误提交，完成后流程转到接诊', async ({ page, browserApp }) => {
  await signIn(page, browserApp.origin, 'registrar', browserApp.password, '/registration')
  await expect(page.getByRole('heading', { name: '门诊挂号', exact: true })).toBeVisible()
  const roleHeader = await currentRoleHeader(page, browserApp.origin)
  const headers = { origin: browserApp.origin, 'idempotency-key': crypto.randomUUID(), ...roleHeader }
  const patientResponse = await page.request.post(`${browserApp.origin}/api/his/v1/patients`, {
    headers,
    data: { expectedVersions: {}, input: {
      birthDate: '1990-01-01', gender: 'female', identifier: 'SYN-CARD-TRIAGE', name: '卡片分诊患者',
    } },
  })
  expect(patientResponse.status()).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientResponse.json()).data.patient
  const catalog = registrationCatalogSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/catalogs/registration`)).json())
  const registration = await page.request.post(`${browserApp.origin}/api/his/v1/registrations/actions/register`, {
    headers: { origin: browserApp.origin, 'idempotency-key': crypto.randomUUID(), ...roleHeader },
    data: { expectedVersions: { [`Patient/${patient.id}`]: patient.versionId }, input: {
      patientId: patient.id, departmentId: catalog.departments[0]!.id, locationId: catalog.locations[0]!.id,
      visitTypeId: catalog.visitTypes[0]!.id, visitDate: catalog.virtualDate,
    } },
  })
  expect(registration.status()).toBe(200)
  registrationResponseSchema.parse(await registration.json())
  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitem', { name: '退出登录', exact: true }).click()
  await signIn(page, browserApp.origin, 'triage', browserApp.password, '/triage')
  await page.getByRole('button', { name: '选择病例 卡片分诊患者', exact: true }).click()
  const currentPatient = page.getByRole('region', { name: '当前患者', exact: true })
  await expect(currentPatient).toContainText('卡片分诊患者')
  const triageQueue = page.getByRole('region', { name: '分诊队列', exact: true })
  const risk = page.getByRole('region', { name: '风险信息', exact: true })
  const [queueBox, patientBox, riskBox] = await Promise.all([triageQueue.boundingBox(), currentPatient.boundingBox(), risk.boundingBox()])
  expect(queueBox).not.toBeNull()
  expect(patientBox).not.toBeNull()
  expect(riskBox).not.toBeNull()
  expect(queueBox!.x + queueBox!.width).toBeLessThanOrEqual(patientBox!.x)
  // 风险事实与患者信息同行，不再占据第二张头部卡。
  expect(riskBox!.y).toBeGreaterThanOrEqual(patientBox!.y)
  expect(riskBox!.y + riskBox!.height).toBeLessThanOrEqual(patientBox!.y + patientBox!.height)
  await expect(currentPatient).not.toContainText('SYN-CARD-TRIAGE')
  for (const width of [1101, 826]) for (const [theme, label] of [['light', '亮色'], ['dark', '暗色']] as const) {
    await page.setViewportSize({ width, height: 900 })
    await page.getByRole('button', { name: '用户菜单' }).click()
    await page.getByRole('menuitemradio', { name: label, exact: true }).click()
    await page.keyboard.press('Escape')
    await expect.poll(() => currentPatient.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
    await page.screenshot({ path: test.info().outputPath(`triage-${width}-${theme}.png`), animations: 'disabled' })
  }
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByRole('button', { name: '收起队列', exact: true }).click()
  await expect(triageQueue).toHaveCount(0)
  expect((await currentPatient.boundingBox())!.width).toBeGreaterThan(patientBox!.width)
  await page.getByRole('button', { name: '展开队列', exact: true }).click()
  await expect(triageQueue).toBeVisible()
  await expect(page.getByText('默认值不是测量结果')).toHaveCount(0)
  const temperature = page.getByLabel('体温（°C）', { exact: true })
  const pulse = page.getByLabel('脉搏（次/分）', { exact: true })
  const respiration = page.getByLabel('呼吸（次/分）', { exact: true })
  const systolic = page.getByLabel('收缩压（mmHg）', { exact: true })
  const diastolic = page.getByLabel('舒张压（mmHg）', { exact: true })
  const oxygen = page.getByLabel('血氧饱和度（%）', { exact: true })
  const weight = page.getByLabel('体重 (kg，选填)', { exact: true })
  const height = page.getByLabel('身高 (cm，选填)', { exact: true })
  const requiredVitals = [temperature, pulse, respiration, systolic, diastolic, oxygen]
  for (const field of [...requiredVitals, weight, height]) {
    await expect(field).toHaveValue('')
  }
  for (const field of requiredVitals) {
    await expect(field).not.toHaveAttribute('aria-invalid', 'true')
  }
  await expect(page.getByText(/请输入\d+–\d+范围内的有效数值/)).toHaveCount(0)
  await temperature.fill('46')
  await expect(temperature).toHaveAttribute('aria-invalid', 'true')
  await expect(temperature).toHaveAccessibleDescription(/请输入30–45范围内的有效数值/)
  const complete = page.getByRole('button', { name: '完成分诊', exact: true })
  await expect(complete).toBeDisabled()
  await temperature.fill('37.2')
  await expect(temperature).not.toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByText('请输入30–45范围内的有效数值', { exact: true })).toHaveCount(0)
  await expect(complete).toBeDisabled()
  await pulse.fill('86')
  await respiration.fill('19')
  await systolic.fill('126')
  await diastolic.fill('82')
  await oxygen.fill('97')
  await expect(page.getByText('还差：主诉、分诊级别', { exact: true })).toBeVisible()
  const acuity = page.getByRole('group', { name: '分诊级别', exact: true })
  await expect(acuity.getByRole('button')).toHaveCount(4)
  await acuity.getByRole('button', { name: '二级 · 危重', exact: true }).click()
  await expect(acuity.getByRole('button', { name: '二级 · 危重', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(acuity.getByRole('button', { name: '三级 · 急症', exact: true })).toHaveAttribute('aria-pressed', 'false')
  await expect(page.getByText('还差：主诉', { exact: true })).toBeVisible()
  await page.getByLabel('主诉', { exact: true }).fill('头晕三天，分诊范围验证。')
  await expect(complete).toBeEnabled()
  const triageRequest = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/actions/record-triage'))
  await complete.click()
  expect((await triageRequest).postDataJSON()).toMatchObject({
    input: {
      acuityCode: 'level-2',
      bloodPressure: { diastolicMmHg: 82, systolicMmHg: 126 },
      oxygenSaturationPct: 97,
      pulseBpm: 86,
      respirationBpm: 19,
      temperatureC: 37.2,
    },
  })
  await expect(page.getByText('分诊完成', { exact: true })).toBeVisible()
  await page.getByRole('tab', { name: '已分诊', exact: true }).click()
  await page.getByRole('button', { name: '选择病例 卡片分诊患者', exact: true }).click()
  await expect(page.getByText('37.2 °C · 86 次/分 · 19 次/分', { exact: true })).toBeVisible()
  await expect(page.getByText('126/82 mmHg · 97%', { exact: true })).toBeVisible()
  const flow = page.getByRole('list', { name: '办理流程', exact: true })
  await expect(flow.getByRole('listitem').filter({ hasText: '接诊' })).toHaveAttribute('aria-current', 'step')
  await expect(flow.getByRole('listitem').filter({ hasText: '分诊' })).not.toHaveAttribute('aria-current', 'step')
})

test('分诊只提供可办理的队列，空队列说明去哪里处理', async ({ page, browserApp }) => {
  await signIn(page, browserApp.origin, 'triage', browserApp.password, '/triage')
  await expect(page.getByRole('tab', { name: '待分诊', exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: '已分诊', exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: '异常', exact: true })).toHaveCount(0)
  await expect(page.getByText('暂无待分诊患者，请先由挂号员办理挂号。', { exact: true })).toBeVisible()
})

test('挂号成功后流程标出分诊，下一位患者仍从挂号办理', async ({ page, browserApp }) => {
  await signIn(page, browserApp.origin, 'registrar', browserApp.password, '/registration')
  const queue = page.getByRole('region', { name: '患者选择', exact: true })
  const action = page.getByRole('region', { name: '当前操作', exact: true })
  const flow = page.getByRole('list', { name: '办理流程', exact: true })
  await queue.getByRole('tab', { name: '建档', exact: true }).click()
  await queue.getByLabel('姓名', { exact: true }).fill('流程挂号合成患者')
  await queue.getByLabel('临时患者标识', { exact: true }).fill('SYN-FLOW-REGISTRATION')
  await queue.getByLabel('出生年份', { exact: true }).fill('1990')
  await queue.getByLabel('出生月份', { exact: true }).fill('01')
  await queue.getByLabel('出生日', { exact: true }).fill('01')
  await queue.getByRole('group', { name: '性别', exact: true }).getByRole('button', { name: '男', exact: true }).click()
  await action.getByRole('button', { name: '创建临时患者', exact: true }).click()
  await expect(page.getByRole('region', { name: '当前患者', exact: true })).toContainText('流程挂号合成患者')
  await expect(flow.getByRole('listitem').filter({ hasText: '挂号' })).toHaveAttribute('aria-current', 'step')
  await action.getByRole('button', { name: '确认挂号', exact: true }).click()
  await expect(action).toContainText('已完成挂号，等待分诊护士接诊')
  await expect(flow.getByRole('listitem').filter({ hasText: '分诊' })).toHaveAttribute('aria-current', 'step')
  await expect(flow.getByRole('listitem').filter({ hasText: '挂号' })).not.toHaveAttribute('aria-current', 'step')
  await queue.getByRole('tab', { name: '建档', exact: true }).click()
  await queue.getByLabel('姓名', { exact: true }).fill('流程下一位合成患者')
  await queue.getByLabel('临时患者标识', { exact: true }).fill('SYN-FLOW-NEXT')
  await queue.getByLabel('出生年份', { exact: true }).fill('1990')
  await queue.getByLabel('出生月份', { exact: true }).fill('01')
  await queue.getByLabel('出生日', { exact: true }).fill('01')
  await queue.getByRole('group', { name: '性别', exact: true }).getByRole('button', { name: '男', exact: true }).click()
  await action.getByRole('button', { name: '创建临时患者', exact: true }).click()
  await expect(page.getByRole('region', { name: '当前患者', exact: true })).toContainText('流程下一位合成患者')
  await expect(flow.getByRole('listitem').filter({ hasText: '挂号' })).toHaveAttribute('aria-current', 'step')
  await expect(flow.getByRole('listitem').filter({ hasText: '分诊' })).not.toHaveAttribute('aria-current', 'step')
})

test('药房流程仅显示实际发药进度，部分发药待办与已发药回查保持一致', async ({ page, webRoot }) => {
  const server = await startPharmacyCardServer(page, webRoot)
  try {
    await page.goto(`${server.origin}/pharmacy`)
    const flow = page.getByRole('list', { name: '办理流程', exact: true })
    const dispensing = flow.getByRole('listitem').filter({ hasText: '发药' })
    const action = page.getByRole('region', { name: '当前操作', exact: true })
    const pending = async () => pharmacyQueueSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/pharmacy/queue?status=pending`)).json())
    await expect(dispensing).toHaveAttribute('aria-current', 'step')
    await expect(flow.getByRole('listitem').filter({ hasText: '接诊' })).toContainText('接诊 · 已完成')
    await page.getByLabel('审核意见', { exact: true }).fill('合成药师已核对剂量和批次')
    await action.getByRole('button', { name: '审核处方', exact: true }).click()
    await action.getByRole('button', { name: '审核通过', exact: true }).click()
    const quantity = page.getByLabel(`本次发放数量 · ${server.item.medications[0]!.nameZh}`, { exact: true })
    // 等审核写入完成、发药操作可用后再填写数量，并确认填写生效。
    await expect(action.getByRole('button', { name: '审阅发药', exact: true })).toBeEnabled()
    await quantity.fill('4')
    await expect(quantity).toHaveValue('4')
    await action.getByRole('button', { name: '审阅发药', exact: true }).click()
    await action.getByRole('button', { name: '确认发药', exact: true }).click()
    await expect.poll(async () => (await pending()).items[0]?.medications[0]?.remainingQuantity).toBe(6)
    await expect(quantity).toHaveValue('6')
    await expect(dispensing).toHaveAttribute('aria-current', 'step')
    await action.getByRole('button', { name: '审阅发药', exact: true }).click()
    await action.getByRole('button', { name: '确认发药', exact: true }).click()
    await expect.poll(async () => (await pending()).items.length).toBe(0)
    await expect(dispensing).not.toHaveAttribute('aria-current', 'step')
    await expect(dispensing).toContainText('发药 · 已完成')
    await page.getByRole('tab', { name: '已发药', exact: true }).click()
    await expect(page.getByRole('heading', { name: server.item.patient.name, exact: true })).toBeVisible()
    await expect(dispensing).toContainText('发药 · 已完成')
    await expect(dispensing).not.toHaveAttribute('aria-current', 'step')
    await expect(flow.getByRole('listitem').filter({ hasText: '接诊' })).toContainText('接诊 · 已完成')
  } finally { await server.close() }
})

test('挂号员在队列内切换门诊与住院，保留同一住院登记表单', async ({ page, browserApp }) => {
  await signIn(page, browserApp.origin, 'registrar', browserApp.password, '/registration')
  const queue = page.getByRole('region', { name: '患者选择', exact: true })
  await selectWorkspaceMode(page, '住院')
  await expect(page.getByRole('region', { name: '住院工作台', exact: true })).toBeVisible()
  await expect(page.getByRole('group', { name: '入院途径', exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: '住院登记', exact: true })).toHaveCount(0)
  await selectWorkspaceMode(page, '门诊')
  await expect(queue).toBeVisible()
  await expect(queue.getByRole('tab', { name: '待挂号', exact: true })).toBeVisible()
})

test('分诊队列读取失败有明确名称和重试，恢复后显示真实空队列', async ({ page, browserApp }) => {
  let attempts = 0
  await page.route(/\/api\/his\/v1\/triage\/queue\?/, route => {
    attempts += 1
    return attempts === 1
      ? route.fulfill({ status: 503, json: { error: { code: 'SERVICE_UNAVAILABLE', message: 'Synthetic queue failure' } } })
      : route.continue()
  })
  await signIn(page, browserApp.origin, 'triage', browserApp.password, '/triage')
  const queue = page.getByRole('region', { name: '分诊队列', exact: true })
  await expect(queue.getByText('分诊队列读取失败', { exact: true })).toBeVisible()
  await queue.getByRole('button', { name: '重试分诊队列', exact: true }).click()
  await expect(queue.getByText('暂无待分诊患者，请先由挂号员办理挂号。', { exact: true })).toBeVisible()
  expect(attempts).toBe(2)
})
