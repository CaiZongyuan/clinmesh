import {
  doctorCaseDetailSchema,
  doctorQueueSchema,
  encounterCompletionPreviewSchema,
} from '@clinmesh/contracts/his'
import { expect, test } from './fixtures.ts'

test('医生卡片工作台在三档容器宽度保留患者、七项清单与分区入口', async ({ page, browserApp }) => {
  // Authenticate against the real server; use controlled clinical responses for layout only.
  const cases = ['布局测试甲', '布局测试乙'].map((name, index) => doctorCaseDetailSchema.parse({
    registrationNumber: null,
    allergies: index === 0 ? [
      { code: 'synthetic-penicillin', display: '青霉素过敏' },
      { code: 'synthetic-sulfonamide', display: '磺胺类过敏' },
      { code: 'synthetic-macrolide', display: '大环内酯类过敏' },
    ] : [],
    caseId: `layout-case-${index}`,
    consultation: { turns: [], version: 1 },
    encounter: { id: `layout-encounter-${index}`, status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    patient: { id: `layout-patient-${index}`, identifier: `SYNTHETIC-LAYOUT-${index}`, name, gender: 'male', synthetic: true, versionId: '1' },
    presentation: {
      chiefComplaint: '发热伴咽痛两天', summary: '发热伴咽痛两天',
      vitalSigns: { temperatureC: 38.2, pulseBpm: 102, respirationBpm: 20, bloodPressure: { systolicMmHg: 118, diastolicMmHg: 76 }, oxygenSaturationPct: 98 },
    },
    priorFacts: [], status: 'first-visit', taskId: `layout-task-${index}`, taskVersion: '1',
  }))
  const items = encounterCompletionPreviewSchema.parse({
    canComplete: false, encounterId: 'layout-encounter-0', encounterVersion: '1',
    items: [
      { code: 'primary-diagnosis-confirmed', status: 'incomplete', statusText: '待确认主诊断', target: 'diagnosis' },
      { code: 'clinical-document-signed', status: 'incomplete', statusText: '待签署门诊病历', target: 'clinical-document' },
      { code: 'required-reports-acknowledged', status: 'complete', statusText: '必需报告已阅', target: 'laboratory' },
      { code: 'medication-conclusion-recorded', status: 'incomplete', statusText: '待记录用药结论', target: 'medication-conclusion' },
      { code: 'no-pending-drafts', status: 'complete', statusText: '无待提交草稿', target: 'clinical-document' },
      { code: 'disposition-complete', status: 'incomplete', statusText: '待填写处置方案', target: 'clinical-document' },
      { code: 'follow-up-complete', status: 'incomplete', statusText: '待填写随访安排与注意事项', target: 'clinical-document' },
    ],
  }).items
  await page.route('**/api/his/v1/doctor/queue?*', route => route.fulfill({ json: doctorQueueSchema.parse({
    items: cases.map(detail => ({ ...detail, encounterId: detail.encounter.id, encounterVersion: '1' })),
    page: 1, pageSize: 20, total: 2, hasNextPage: false,
  }) }))
  await page.route('**/api/his/v1/doctor/cases/layout-case-*', route => {
    const detail = cases.find(candidate => route.request().url().endsWith(candidate.caseId))
    if (detail === undefined) throw new Error('Unknown layout case')
    return route.fulfill({ json: detail })
  })
  await page.route('**/api/his/v1/encounters/layout-encounter-*/completion', route => {
    const second = route.request().url().includes('layout-encounter-1')
    return route.fulfill({ json: {
      canComplete: false, encounterId: `layout-encounter-${second ? 1 : 0}`, encounterVersion: '1',
      items: items.map(item => second && item.code === 'primary-diagnosis-confirmed'
        ? { ...item, status: 'complete', statusText: '主诊断已确认' } : item),
    } })
  })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const banner = page.getByRole('region', { name: '当前患者' })
  const completionSection = banner.getByRole('region', { name: '完诊清单' })

  await expect(page.getByRole('region', { name: '当前操作', exact: true }).getByRole('button', { name: '完诊 2/7', exact: true })).toBeVisible()
  await expect(banner.getByText(/体温 .+℃ · 脉搏 /)).toBeVisible()
  await banner.getByRole('button', { name: '完诊清单 2/7', exact: true }).click()
  for (const label of ['主诊断确认', '门诊病历签署', '必需报告查阅', '用药结论记录', '待提交草稿处理', '处置方案', '随访安排']) {
    await expect(completionSection.getByText(label, { exact: true })).toBeVisible()
  }
  await banner.getByRole('button', { name: '完诊清单 2/7', exact: true }).click()
  await expect(page.getByRole('complementary', { name: '诊疗建议' })).toHaveCount(0)
  const workspace = page.locator('[data-workspace-id="outpatient-doctor"]')
  const queue = page.getByRole('complementary', { name: '候诊队列', exact: true })
  const main = page.locator('[data-doctor-region="detail"]')
  for (const width of [1101, 826, 760]) {
    await workspace.evaluate((element, width) => { element.style.width = `${width}px` }, width)
    await expect.poll(() => workspace.evaluate(element => Math.round(element.getBoundingClientRect().width))).toBe(width)
    await expect.poll(() => workspace.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
    // 低于 800px 时队列收成浮层，主卡占满宽度。
    if (width >= 800) expect((await queue.boundingBox())!.x + (await queue.boundingBox())!.width).toBeLessThanOrEqual((await main.boundingBox())!.x)
    else await expect(queue).toHaveCount(0)
    const diagnosis = page.getByRole('tab', { name: '诊断', exact: true })
    if (!await diagnosis.isVisible()) { await page.getByRole('button', { name: '更多', exact: true }).click(); await page.getByRole('menuitem').filter({ has: page.getByText('诊断', { exact: true }) }).click() }
    await diagnosis.click()
    await expect(diagnosis).toHaveAttribute('aria-selected', 'true')
    const record = page.getByRole('tab', { name: '病历记录', exact: true })
    if (!await record.isVisible()) { await page.getByRole('button', { name: '更多', exact: true }).click(); await page.getByRole('menuitem').filter({ has: page.getByText('病历记录', { exact: true }) }).click() }
    await record.click()
    await expect(record).toHaveAttribute('aria-selected', 'true')
    await expect(banner.getByRole('button', { name: '完诊清单 2/7', exact: true })).toBeVisible()
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await expect.poll(() => page.locator('.clinmesh-web-root').evaluate(element => element.classList.contains('dark'))).toBe(colorScheme === 'dark')
      await workspace.screenshot({ path: `.data/doctor-cards/${width}-${colorScheme}.png`, animations: 'disabled' })
    }
    await page.emulateMedia({ colorScheme: 'light' })
  }
  await workspace.evaluate(element => { element.style.removeProperty('width') })
  await page.getByRole('button', { name: '收起队列', exact: true }).click()
  await expect(queue).toHaveCount(0)
  await expect(banner.getByRole('heading', { name: '布局测试甲', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '展开队列', exact: true }).click()
  await page.getByRole('button', { name: '选择病例 布局测试乙', exact: true }).click()
  await expect(banner.getByRole('heading', { name: '布局测试乙' })).toBeVisible()
  await banner.getByRole('button', { name: '完诊清单 3/7', exact: true }).click()
  await expect(completionSection.getByText('主诊断已确认', { exact: true })).toBeVisible()
  await page.goto(`${browserApp.origin}/settings`)
  await page.getByRole('button', { name: '大', exact: true }).click()
  await expect(page.locator('.clinmesh-web-root')).toHaveAttribute('data-font-size', 'large')
  await page.goto(`${browserApp.origin}/consultation`)
  await page.setViewportSize({ width: 400, height: 700 })
  await expect(banner.getByRole('heading', { name: '布局测试甲' })).toBeVisible()
  await page.getByRole('tab', { name: '病历记录', exact: true }).click()
  const pageHeader = page.locator('.clinmesh-web-root header[data-cm="header"]')
  const headerTop = await pageHeader.evaluate(element => element.getBoundingClientRect().top)
  await page.getByRole('button', { name: '签署病历', exact: true }).scrollIntoViewIfNeeded()
  await expect(page.getByRole('button', { name: '签署病历', exact: true })).toBeInViewport()
  expect(Math.abs(await pageHeader.evaluate(element => element.getBoundingClientRect().top) - headerTop)).toBeLessThanOrEqual(1)
  await expect(pageHeader.getByText('布局测试甲', { exact: true })).toBeVisible()
  await banner.scrollIntoViewIfNeeded()
  await expect(banner.getByRole('heading', { name: '布局测试甲', exact: true })).toBeInViewport()
})

test('doctor workspace applies every font tier without horizontal scroll', async ({ page, browserApp }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('complementary', { name: '候诊队列' })).toBeVisible()
  const root = page.locator('.clinmesh-web-root')
  for (const tier of [
    { label: '标准', attribute: 'standard', font: '14px' },
    { label: '较大', attribute: 'larger', font: '15.75px' },
    { label: '大', attribute: 'large', font: '17.5px' },
  ]) {
    await page.goto(`${browserApp.origin}/settings`)
    await page.getByRole('button', { name: tier.label, exact: true }).click()
    await page.goto(`${browserApp.origin}/consultation`)
    await expect(root).toHaveAttribute('data-font-size', tier.attribute)
    expect(await root.evaluate(element => getComputedStyle(element).fontSize)).toBe(tier.font)
    // 三档字号在宽、中、窄卡片布局下都不产生横向滚动。
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 })
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
        .toBeLessThanOrEqual(1)
    }
  }
})

test('queue tabs retain complete English labels within the queue card', async ({ page, browserApp }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('complementary', { name: '候诊队列' })).toBeVisible()
  await page.goto(`${browserApp.origin}/settings`)
  await page.getByRole('button', { name: 'English', exact: true }).click({ timeout: 20_000 })
  await expect(page.locator('.clinmesh-web-root')).toHaveAttribute('lang', 'en-US')
  await page.goto(`${browserApp.origin}/consultation`)
  const aside = page.getByRole('complementary', { name: 'Waiting queue' })
  await expect(aside.getByRole('tab', { name: 'In care', exact: true })).toBeVisible()
  // 队列 tab 行必须完整落在卡片内：任一触发器越界（左截断或压住计数徽章）都算失败。
  // 换行适应后 tab 列表纵向自适应高度，触发器不得画出 tab 列表盒子压入下方队列内容。
  const geo = await aside.getByRole('tablist').evaluate(listElement => {
    const asideElement = listElement.closest('aside')
    const asideBounds = asideElement?.getBoundingClientRect()
    const listBounds = listElement.getBoundingClientRect()
    const triggers = Array.from(listElement.querySelectorAll('[role="tab"]'))
      .map(tab => tab.getBoundingClientRect())
    return {
      asideLeft: asideBounds?.left ?? Number.NEGATIVE_INFINITY,
      asideRight: asideBounds?.right ?? Number.POSITIVE_INFINITY,
      asideScrolls: asideElement === null || asideElement.scrollWidth > asideElement.clientWidth + 1,
      minTriggerLeft: triggers.length === 0 ? Number.NEGATIVE_INFINITY : Math.min(...triggers.map(b => b.left)),
      maxTriggerRight: triggers.length === 0 ? Number.POSITIVE_INFINITY : Math.max(...triggers.map(b => b.right)),
      maxTriggerBottom: triggers.length === 0 ? Number.POSITIVE_INFINITY : Math.max(...triggers.map(b => b.bottom)),
      listBottom: listBounds.bottom,
    }
  })
  expect(geo.asideScrolls).toBe(false)
  expect(geo.minTriggerLeft).toBeGreaterThanOrEqual(geo.asideLeft - 0.5)
  expect(geo.maxTriggerRight).toBeLessThanOrEqual(geo.asideRight + 0.5)
  expect(geo.maxTriggerBottom).toBeLessThanOrEqual(geo.listBottom + 0.5)
  for (const label of ['In care', 'Waiting', 'Completed']) {
    const tab = aside.getByRole('tab', { name: label, exact: true })
    await expect(tab).toContainText(/\d/)
    await expect(tab).toHaveAccessibleDescription(/\d+ cases?/)
  }
})

test('门诊医生四项主业务页签悬浮显示未完成项明细且点击切签自动收起', async ({ page, browserApp }) => {
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: 'CM-OP-20261215-088',
    allergies: [],
    caseId: 'tab-hover-case-1',
    consultation: { turns: [], version: 1 },
    encounter: { id: 'tab-hover-enc-1', status: 'in-progress', versionId: '1' },
    laboratoryRequests: {
      draftVersion: 0,
      reportingSupported: true,
      requests: [
        {
          catalogItemId: 'lab-cbc',
          id: 'hover-lab-req-1',
          indicationCode: 'clinical-evaluation',
          previousReports: [],
          report: {
            conclusion: '白细胞轻度升高',
            diagnosticReportId: 'hover-dr-1',
            diagnosticReportVersion: '1',
            issuedAt: '2026-12-15T10:10:00+08:00',
            results: [
              {
                code: 'WBC',
                display: '白细胞计数',
                interpretation: 'high',
                observationId: 'hover-obs-1',
                referenceRange: { high: 9.5, low: 3.5, text: '3.5-9.5' },
                unit: { code: '10*9/L', display: '10^9/L', system: 'http://unitsofmeasure.org' },
                value: 11.2,
              },
            ],
            revisionNumber: 1,
            specimenId: 'hover-spec-1',
            status: 'final',
          },
          serviceRequestId: 'hover-sr-1',
          serviceRequestVersion: '1',
          status: 'reported',
          taskId: 'hover-t-1',
          taskVersion: '1',
          version: 1,
        },
      ],
    },
    patient: {
      id: 'tab-hover-patient-1',
      identifier: 'SYNTHETIC-HOVER-1',
      name: '页签提示测试患者',
      gender: 'female',
      synthetic: true,
      versionId: '1',
    },
    presentation: {
      chiefComplaint: '咳嗽伴低热两天',
      summary: '咳嗽伴低热两天',
      vitalSigns: {
        temperatureC: 37.8,
        pulseBpm: 92,
        respirationBpm: 19,
        bloodPressure: { systolicMmHg: 116, diastolicMmHg: 74 },
        oxygenSaturationPct: 98,
      },
    },
    priorFacts: [],
    status: 'first-visit',
    taskId: 'tab-hover-task-1',
    taskVersion: '1',
  })
  const completion = encounterCompletionPreviewSchema.parse({
    canComplete: false,
    encounterId: detail.encounter.id,
    encounterVersion: '1',
    items: [
      { code: 'primary-diagnosis-confirmed', status: 'incomplete', statusText: '待确认主诊断', target: 'diagnosis' },
      { code: 'clinical-document-signed', status: 'incomplete', statusText: '待签署结构化病历', target: 'clinical-document' },
      { code: 'required-reports-acknowledged', status: 'incomplete', statusText: '待确认必要报告已阅', target: 'laboratory' },
      { code: 'medication-conclusion-recorded', status: 'incomplete', statusText: '待记录用药结论', target: 'medication-conclusion' },
      { code: 'no-pending-drafts', status: 'complete', statusText: '无未处理临床草稿', target: 'clinical-document' },
      { code: 'disposition-complete', status: 'incomplete', statusText: '待完善处置', target: 'clinical-document' },
      { code: 'follow-up-complete', status: 'incomplete', statusText: '待完善随访安排', target: 'clinical-document' },
    ],
  })

  await page.route('**/api/his/v1/doctor/queue?*', route => route.fulfill({
    json: doctorQueueSchema.parse({
      items: [{ ...detail, encounterId: detail.encounter.id, encounterVersion: '1' }],
      page: 1,
      pageSize: 20,
      total: 1,
      hasNextPage: false,
    }),
  }))
  await page.route('**/api/his/v1/doctor/cases/tab-hover-case-1', route => route.fulfill({ json: detail }))
  await page.route('**/api/his/v1/encounters/tab-hover-enc-1/completion', route => route.fulfill({ json: completion }))

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()

  const recordTab = page.getByRole('tab', { name: '病历记录', exact: true })
  const diagnosisTab = page.getByRole('tab', { name: '诊断', exact: true })
  const laboratoryTab = page.getByRole('tab', { name: '检验检查', exact: true })
  const prescriptionTab = page.getByRole('tab', { name: '处方', exact: true })

  await expect(recordTab).toBeVisible()
  await expect(recordTab).toContainText('3')
  await expect(diagnosisTab).toContainText('1')
  await expect(laboratoryTab).toContainText('1')
  await expect(prescriptionTab).toContainText('1')

  // 1. 悬浮「病历记录」页签：显示全部 3 项病历未完成原因
  await recordTab.hover()
  const recordTooltip = page.getByTestId('doctor-case-section-record-pending-tooltip')
  await expect(recordTooltip).toBeVisible()
  await expect(recordTooltip).toContainText('病历记录 · 待完成')
  await expect(recordTooltip).toContainText('3 项')
  await expect(recordTooltip).toContainText('门诊病历签署')
  await expect(recordTooltip).toContainText('处置方案')
  await expect(recordTooltip).toContainText('随访安排')
  await page.screenshot({ path: '.data/tab-pending-tooltip/record-light.png', animations: 'disabled' })

  // 2. 切换深色模式复核卡片表面对比度与箭头贴合
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect.poll(() => page.locator('.clinmesh-web-root').evaluate(el => el.classList.contains('dark'))).toBe(true)
  await recordTab.hover()
  await expect(recordTooltip).toBeVisible()
  await page.screenshot({ path: '.data/tab-pending-tooltip/record-dark.png', animations: 'disabled' })
  await page.emulateMedia({ colorScheme: 'light' })
  await expect.poll(() => page.locator('.clinmesh-web-root').evaluate(el => !el.classList.contains('dark'))).toBe(true)

  // 3. 悬浮「检验检查」页签：显示具体已出待阅报告分类摘要
  await laboratoryTab.hover()
  const labTooltip = page.getByTestId('doctor-case-section-laboratory-pending-tooltip')
  await expect(labTooltip).toBeVisible()
  await expect(labTooltip).toContainText('必需报告查阅')
  await expect(labTooltip).toContainText('1 份报告已出待查阅（检验）')

  // 4. 悬浮「处方」页签：明确说明尚未开具处方也未确认无需用药
  await prescriptionTab.hover()
  const rxTooltip = page.getByTestId('doctor-case-section-prescription-pending-tooltip')
  await expect(rxTooltip).toBeVisible()
  await expect(rxTooltip).toContainText('用药结论记录')
  await expect(rxTooltip).toContainText('尚未开具正式处方，也未确认「无需用药」')

  // 5. 悬浮并点击「诊断」页签：悬浮可见主诊断待确认，点击后切签且提示自动关闭
  await diagnosisTab.hover()
  const dxTooltip = page.getByTestId('doctor-case-section-diagnosis-pending-tooltip')
  await expect(dxTooltip).toBeVisible()
  await expect(dxTooltip).toContainText('主诊断确诊')
  await diagnosisTab.click()
  await expect(diagnosisTab).toHaveAttribute('aria-selected', 'true')
  await expect(dxTooltip).toBeHidden()
})
